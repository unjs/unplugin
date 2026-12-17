import type { UnpluginBuildContext, UnpluginOptions } from '../../../src/types'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { toRollupPlugin } from '../../../src/rollup'
import { createBuildFileSystem } from '../../../src/utils/fs'

describe('build filesystem', () => {
  it('reads and stats virtual input without losing the filesystem receiver', async () => {
    const contents = new Uint8Array([101, 110, 116, 114, 121])
    const stats = {
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    }
    const input = {
      contents,
      readFile(path: string, done: (error: Error | null, data?: Uint8Array) => void) {
        if (path !== '/virtual/entry.js') {
          done(new Error('File not found'))
          return
        }
        done(null, this.contents)
      },
      stat(path: string, done: (error: Error | null, result?: typeof stats) => void) {
        expect(this).toBe(input)
        expect(path).toBe('/virtual/entry.js')
        done(null, stats)
      },
    }

    const fs = createBuildFileSystem(input)
    await expect(fs.readFile('/virtual/entry.js')).resolves.toEqual(contents)
    await expect(fs.readFile('/virtual/entry.js', 'utf8')).resolves.toBe('entry')
    await expect(fs.readFile('/missing.js')).rejects.toThrow('File not found')
    await expect(fs.stat('/virtual/entry.js')).resolves.toBe(stats)
    await expect(fs.lstat('/virtual/entry.js')).rejects.toThrow('does not support lstat')

    const linkStats = {
      ...stats,
      isSymbolicLink: () => true,
    }
    const withLinks = {
      ...input,
      lstat(path: string, done: (error: Error | null, result?: typeof linkStats) => void) {
        expect(this).toBe(withLinks)
        expect(path).toBe('/virtual/link.js')
        done(null, linkStats)
      },
    }
    await expect(createBuildFileSystem(withLinks).lstat('/virtual/link.js')).resolves.toBe(linkStats)
  })

  it('loads the Node filesystem when there is no bundler input filesystem', async () => {
    const fs = createBuildFileSystem()
    const path = join(import.meta.dirname, 'fs.test.ts')
    await expect(fs.readFile(path, 'utf8')).resolves.toMatch(/^import /)
    expect((await fs.stat(path)).isFile()).toBe(true)
    expect((await fs.lstat(path)).isSymbolicLink()).toBe(false)
  })

  it('adapts text reads to the native filesystem while preserving byte reads and method receivers', async () => {
    const path = '/virtual/entry.js'
    const contents = new Uint8Array([101, 110, 116, 114, 121])
    const stats = {
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    }
    const nativeFs = {
      async readFile(file: string, options?: { encoding: 'utf8' }) {
        expect(this).toBe(nativeFs)
        expect(file).toBe(path)
        return options?.encoding === 'utf8'
          ? 'entry'
          : contents
      },
      async stat(file: string) {
        expect(this).toBe(nativeFs)
        expect(file).toBe(path)
        return stats
      },
    }
    const plugin: UnpluginOptions = {
      name: 'read-source',
      async buildStart() {
        await expect(this.fs.readFile(path, 'utf8')).resolves.toBe('entry')
        await expect(this.fs.readFile(path)).resolves.toBe(contents)
        await expect(this.fs.stat(path)).resolves.toBe(stats)
      },
    }
    toRollupPlugin(plugin, 'rollup', {
      framework: 'rollup',
      versions: {},
    })
    await plugin.buildStart?.call({ fs: nativeFs } as unknown as UnpluginBuildContext)
  })

  it('keeps native hook state on the bundler context when supplying the fallback filesystem', async () => {
    const path = join(import.meta.dirname, 'fs.test.ts')
    const nativeContext = {
      watched: [] as string[],
      addWatchFile(file: string) {
        this.watched = [...this.watched, file]
      },
    }
    const plugin: UnpluginOptions = {
      name: 'read-source',
      async buildStart() {
        await expect(this.fs.readFile(path, 'utf8')).resolves.toContain('read-source')
        this.addWatchFile(path)
      },
    }
    toRollupPlugin(plugin, 'unloader', {
      framework: 'unloader',
      versions: {},
    })
    await plugin.buildStart?.call(nativeContext as unknown as UnpluginBuildContext)

    expect(nativeContext.watched).toEqual([path])
    expect(nativeContext).not.toHaveProperty('fs')
  })
})
