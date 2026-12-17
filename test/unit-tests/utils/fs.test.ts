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
    await expect(fs.lstat('/virtual/entry.js')).resolves.toBe(stats)
  })

  it('loads the Node filesystem when there is no bundler input filesystem', async () => {
    const fs = createBuildFileSystem()
    const path = join(import.meta.dirname, 'fs.test.ts')
    await expect(fs.readFile(path, 'utf8')).resolves.toMatch(/^import /)
    expect((await fs.stat(path)).isFile()).toBe(true)
    expect((await fs.lstat(path)).isSymbolicLink()).toBe(false)
  })

  it('preserves native filesystems and supplies a fallback to the unloader context', async () => {
    const seen: UnpluginBuildContext['fs'][] = []
    const plugin: UnpluginOptions = {
      name: 'read-source',
      buildStart() {
        seen.push(this.fs)
      },
    }
    toRollupPlugin(plugin, 'unloader', {
      framework: 'unloader',
      versions: { unplugin: 'test' },
    })

    const nativeFs = createBuildFileSystem()
    await plugin.buildStart?.call({ fs: nativeFs } as UnpluginBuildContext)
    const withoutNativeFs = Object.freeze({}) as UnpluginBuildContext
    await plugin.buildStart?.call(withoutNativeFs)

    expect(seen[0]).toBe(nativeFs)
    expect(withoutNativeFs.fs).toBeUndefined()
    expect(seen[1]).toBeDefined()
    await expect(seen[1].readFile(join(import.meta.dirname, 'fs.test.ts'), 'utf8')).resolves.toContain('read-source')
  })
})
