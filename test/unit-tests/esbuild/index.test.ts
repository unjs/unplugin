import type { Plugin } from 'esbuild'
import fs from 'node:fs'
import { resolve } from 'node:path'
import { build, context } from 'esbuild'
import { and, code, id, include } from 'unplugin/utils/filter'
import { describe, expect, it, vi } from 'vitest'
import { createUnplugin } from '../../../src/index'

const fixtureDir = resolve(__dirname, 'fixtures/browser-false-stub')

function buildFixture(esbuildPlugin: Plugin) {
  return build({
    absWorkingDir: fixtureDir,
    entryPoints: ['./entry.js'],
    bundle: true,
    platform: 'browser',
    write: false,
    plugins: [esbuildPlugin],
  })
}

describe('esbuild getContents with browser:false stubbed module', () => {
  it('does not throw ENOENT when transform.getContents() is called for a file switched off via package.json/browser', async () => {
    const plugin = createUnplugin(() => ({
      name: 'passthru',
      transform: {
        filter: { id: /terminal-highlight|\.[cm]?js$/ },
        async handler(code) {
          return { code }
        },
      },
    }))

    await expect(buildFixture(plugin.esbuild())).resolves.toBeDefined()
  })

  it('caches the empty contents from an ENOENT stub so a second transform does not re-read the file', async () => {
    const readFileSpy = vi.spyOn(fs.promises, 'readFile')

    try {
      // Two transform hooks on the same plugin instance both call getContents()
      // for the same onLoad args, exercising the shared fsContentsCache.
      const plugin = createUnplugin(() => [
        {
          name: 'passthru-1',
          transform: {
            filter: { id: /terminal-highlight|\.[cm]?js$/ },
            async handler(code) {
              return { code }
            },
          },
        },
        {
          name: 'passthru-2',
          transform: {
            filter: { id: /terminal-highlight|\.[cm]?js$/ },
            async handler(code) {
              return { code }
            },
          },
        },
      ])

      await expect(buildFixture(plugin.esbuild())).resolves.toBeDefined()

      const stubReads = readFileSpy.mock.calls.filter(([path]) => String(path).includes('terminal-highlight'))
      expect(stubReads).toHaveLength(1)
    }
    finally {
      readFileSpy.mockRestore()
    }
  })
})

describe('esbuild hook results and filters', () => {
  const dir = resolve(__dirname, 'fixtures/empty-result')

  function buildWith(plugins: Plugin | Plugin[], entry = 'entry.js') {
    return build({
      entryPoints: [
        resolve(dir, entry),
      ],
      bundle: true,
      write: false,
      format: 'esm',
      plugins: Array.isArray(plugins)
        ? plugins
        : [plugins],
    })
  }

  it('keeps an empty-string transform result', async () => {
    const plugin = createUnplugin(() => ({
      name: 'empty-transform',
      transform: {
        filter: { id: /dep\.js$/ },
        handler() {
          return ''
        },
      },
    }))

    const result = await buildWith(plugin.esbuild())
    expect(result.outputFiles[0].text).not.toContain('ORIGINAL_DEP')
  })

  it.each([undefined, null])('lets a later esbuild loader run when transform returns %s', async (transformResult) => {
    const inspect = vi.fn()
    const plugin = createUnplugin(() => ({
      name: 'inspect-dep',
      transform: {
        filter: { id: /dep\.js$/ },
        handler(code) {
          inspect(code)
          this.warn('Inspected dependency')
          return transformResult
        },
      },
    }))
    const downstreamLoader: Plugin = {
      name: 'replace-dep',
      setup(build) {
        build.onLoad({ filter: /dep\.js$/ }, () => ({
          contents: 'export const dep = "DOWNSTREAM_DEP"',
        }))
      },
    }

    const result = await buildWith([
      plugin.esbuild(),
      downstreamLoader,
    ])

    expect(inspect).toHaveBeenCalledWith(expect.stringContaining('ORIGINAL_DEP'))
    expect(result.outputFiles[0].text).toContain('DOWNSTREAM_DEP')
    expect(result.warnings.map(warning => warning.text)).toEqual(['Inspected dependency'])
  })

  it('preserves errors and warnings from an inspection-only transform', async () => {
    const plugin = createUnplugin(() => ({
      name: 'inspect-error',
      transform: {
        filter: { id: /dep\.js$/ },
        handler() {
          this.warn('Inspect warning')
          this.error('Inspect error')
        },
      },
    }))

    await expect(build({
      entryPoints: [
        resolve(dir, 'entry.js'),
      ],
      bundle: true,
      write: false,
      format: 'esm',
      logLevel: 'silent',
      plugins: [
        plugin.esbuild(),
      ],
    })).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ text: 'Inspect error' }),
      ],
      warnings: [
        expect.objectContaining({ text: 'Inspect warning' }),
      ],
    })
  })

  it('merges warnings across load and inspection-only transform without dropping loaded contents', async () => {
    const plugin = createUnplugin(() => [
      {
        name: 'custom-loader',
        load: {
          filter: { id: /dep\.js$/ },
          handler() {
            this.warn('From load')
            return 'export const dep = "LOADED_DEP"'
          },
        },
      },
      {
        name: 'inspect-loaded',
        transform: {
          filter: { id: /dep\.js$/ },
          handler() {
            this.warn('From transform')
          },
        },
      },
    ])

    const result = await buildWith(plugin.esbuild())
    expect(result.outputFiles[0].text).toContain('LOADED_DEP')
    expect(result.warnings.map(warning => warning.text).sort()).toEqual(['From load', 'From transform'])
  })

  it('drains deferred warnings between esbuild context rebuilds', async () => {
    let count = 0
    const plugin = createUnplugin(() => ({
      name: 'rebuild-warn',
      transform: {
        filter: { id: /dep\.js$/ },
        handler() {
          this.warn(`Warning ${++count}`)
        },
      },
    }))

    const ctx = await context({
      entryPoints: [
        resolve(dir, 'entry.js'),
      ],
      bundle: true,
      write: false,
      format: 'esm',
      logLevel: 'silent',
      plugins: [
        plugin.esbuild(),
      ],
    })
    try {
      const first = await ctx.rebuild()
      const second = await ctx.rebuild()
      expect(first.warnings.map(warning => warning.text)).toEqual(['Warning 1'])
      expect(second.warnings.map(warning => warning.text)).toEqual(['Warning 2'])
    }
    finally {
      await ctx.dispose()
    }
  })

  it.each([undefined, null])('loads original source for a resolved file in a plugin namespace when transform returns %s', async (transformResult) => {
    const inspect = vi.fn()
    const plugin = createUnplugin(() => ({
      name: 'resolve-and-inspect',
      resolveId(id) {
        if (id === './dep.js')
          return resolve(dir, 'dep.js')
      },
      transform: {
        filter: { id: /dep\.js$/ },
        handler(code) {
          inspect(code)
          this.warn('Inspected resolved file')
          return transformResult
        },
      },
    }))

    const result = await buildWith(plugin.esbuild())

    expect(inspect).toHaveBeenCalledWith(expect.stringContaining('ORIGINAL_DEP'))
    expect(result.outputFiles[0].text).toContain('ORIGINAL_DEP')
    expect(result.warnings.map(warning => warning.text)).toEqual(['Inspected resolved file'])
  })

  it('still yields for virtual modules owned by a downstream esbuild plugin', async () => {
    const plugin = createUnplugin(() => ({
      name: 'inspect-virtual',
      transform: {
        filter: { id: /virtual:empty/ },
        handler() {},
      },
    }))
    const downstreamVirtual: Plugin = {
      name: 'downstream-virtual',
      setup(build) {
        build.onResolve({ filter: /^virtual:empty$/ }, args => ({
          path: args.path,
          namespace: 'downstream-virtual',
        }))
        build.onLoad({ filter: /.*/, namespace: 'downstream-virtual' }, () => ({
          contents: 'console.log("FROM_DOWNSTREAM_VIRTUAL")',
        }))
      },
    }

    const result = await buildWith([
      plugin.esbuild(),
      downstreamVirtual,
    ], 'virtual-entry.js')

    expect(result.outputFiles[0].text).toContain('FROM_DOWNSTREAM_VIRTUAL')
  })

  it('yields when transform returns an object without code', async () => {
    const customLoader = vi.fn(() => 'js' as const)
    const plugin = createUnplugin(() => ({
      name: 'empty-object-transform',
      esbuild: {
        loader: customLoader,
      },
      transform: {
        filter: { id: /dep\.js$/ },
        handler() {
          return {} as any
        },
      },
    }))

    const result = await buildWith(plugin.esbuild())
    expect(customLoader).not.toHaveBeenCalled()
    expect(result.outputFiles[0].text).toContain('ORIGINAL_DEP')
  })

  it('keeps an empty-string load result for a virtual module', async () => {
    const plugin = createUnplugin(() => ({
      name: 'empty-virtual',
      resolveId(id) {
        if (id === 'virtual:empty')
          return id
      },
      load(id) {
        if (id === 'virtual:empty')
          return ''
      },
    }))

    const result = await buildWith(plugin.esbuild(), 'virtual-entry.js')
    expect(result.outputFiles[0].text).toContain('ORIGINAL_DEP')
  })

  it('does not read a module whose id the transform filter rejects', async () => {
    const readFileSpy = vi.spyOn(fs.promises, 'readFile')
    try {
      const plugin = createUnplugin(() => ({
        name: 'never-matches',
        transform: {
          filter: { id: /\.never$/ },
          handler: vi.fn(),
        },
      }))

      await buildWith(plugin.esbuild())

      const reads = readFileSpy.mock.calls.filter(([path]) => String(path).startsWith(dir))
      expect(reads).toHaveLength(0)
    }
    finally {
      readFileSpy.mockRestore()
    }
  })

  it('scopes watch files to the hook call that added them', async () => {
    const watchFiles: string[][] = []
    const plugin = createUnplugin(() => ({
      name: 'watch-files',
      transform: {
        filter: { id: /\.js$/ },
        handler(code, id) {
          this.addWatchFile(`${id}.dep`)
          watchFiles.push(this.getWatchFiles())
          return code
        },
      },
    }))

    await buildWith(plugin.esbuild())

    expect(watchFiles.length).toBeGreaterThan(1)
    for (const files of watchFiles)
      expect(files).toHaveLength(1)
  })

  it('does not read a module rejected by a composable id+code filter', async () => {
    const readFileSpy = vi.spyOn(fs.promises, 'readFile')
    try {
      const plugin = createUnplugin(() => ({
        name: 'composable-never-matches',
        transform: {
          filter: [
            include(and(id(/\.never$/), code('ORIGINAL_DEP'))),
          ],
          handler: vi.fn(),
        },
      }))

      await buildWith(plugin.esbuild())

      const reads = readFileSpy.mock.calls.filter(([path]) => String(path).startsWith(dir))
      expect(reads).toHaveLength(0)
    }
    finally {
      readFileSpy.mockRestore()
    }
  })

  it('combines finite onLoadFilter regexes across nested plugins', async () => {
    const plugin = createUnplugin(() => [
      {
        name: 'nested-1',
        esbuild: { onLoadFilter: /dep\.js$/ },
        transform(code) {
          return `${code}\n/* n1 */`
        },
      },
      {
        name: 'nested-2',
        esbuild: { onLoadFilter: /entry\.js$/ },
        transform(code) {
          return `${code}\n/* n2 */`
        },
      },
    ])

    let registeredFilter: RegExp | undefined
    const esbuildPlugin = plugin.esbuild()
    await esbuildPlugin.setup({
      initialOptions: {},
      onStart: vi.fn(),
      onEnd: vi.fn(),
      onResolve: vi.fn(),
      onLoad(opts: { filter: RegExp }) {
        registeredFilter = opts.filter
      },
    } as any)

    expect(registeredFilter).toBeDefined()
    expect(registeredFilter!.source).not.toBe('.*')
    expect(registeredFilter!.test('/a/dep.js')).toBe(true)
    expect(registeredFilter!.test('/a/entry.js')).toBe(true)
    expect(registeredFilter!.test('/a/other.js')).toBe(false)

    const result = await buildWith(esbuildPlugin)
    expect(result.outputFiles[0].text).toContain('ORIGINAL_DEP')
  })

  it('falls back to /.*/ when nested plugins include JS-only lookahead filters', async () => {
    const transformed: string[] = []
    const plugin = createUnplugin(() => [
      {
        name: 'nested-lookahead',
        esbuild: { onLoadFilter: /(?=dep\.js$)dep\.js$/ },
        transform(code, id) {
          transformed.push(`lookahead:${id}`)
          return `${code}\n/* lookahead */`
        },
      },
      {
        name: 'nested-entry',
        esbuild: { onLoadFilter: /entry\.js$/ },
        transform(code, id) {
          transformed.push(`entry:${id}`)
          return `${code}\n/* entry */`
        },
      },
    ])

    const result = await buildWith(plugin.esbuild())
    expect(result.outputFiles[0].text).toContain('ORIGINAL_DEP')
    expect(transformed).toContain(`lookahead:${resolve(dir, 'dep.js')}`)
    expect(transformed).toContain(`entry:${resolve(dir, 'entry.js')}`)
  })

  it('handles nested plugins sharing a named capture group across engines', async () => {
    const transformed: string[] = []
    const plugin = createUnplugin(() => [
      {
        name: 'nested-named-1',
        esbuild: { onLoadFilter: /(?<part>dep)\.js$/ },
        transform(code, id) {
          transformed.push(`n1:${id}`)
          return `${code}\n/* n1 */`
        },
      },
      {
        name: 'nested-named-2',
        esbuild: { onLoadFilter: /(?<part>entry)\.js$/ },
        transform(code, id) {
          transformed.push(`n2:${id}`)
          return `${code}\n/* n2 */`
        },
      },
    ])

    const result = await buildWith(plugin.esbuild())
    expect(result.outputFiles[0].text).toContain('ORIGINAL_DEP')
    expect(transformed).toContain(`n1:${resolve(dir, 'dep.js')}`)
    expect(transformed).toContain(`n2:${resolve(dir, 'entry.js')}`)
  })

  it('skips sourcemap encoding when esbuild sourcemap option is disabled', async () => {
    const toStringSpy = vi.fn(() => JSON.stringify({
      version: 3,
      names: [],
      sources: ['dep.js'],
      sourcesContent: [''],
      mappings: 'AAAA',
    }))
    const plugin = createUnplugin(() => ({
      name: 'map-skip',
      transform: {
        filter: { id: /dep\.js$/ },
        handler(src) {
          return {
            code: src,
            map: {
              version: 3,
              names: [],
              sources: ['dep.js'],
              sourcesContent: [src],
              mappings: 'AAAA',
              toString: toStringSpy,
            } as any,
          }
        },
      },
    }))

    await buildWith(plugin.esbuild())
    expect(toStringSpy).not.toHaveBeenCalled()

    await build({
      entryPoints: [
        resolve(dir, 'entry.js'),
      ],
      bundle: true,
      write: false,
      format: 'esm',
      sourcemap: true,
      plugins: [
        plugin.esbuild(),
      ],
    })
    expect(toStringSpy).toHaveBeenCalledTimes(1)
  })
})
