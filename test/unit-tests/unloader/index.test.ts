import type { UnloaderPlugin } from '../../../src/types'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import nodeModule, { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { register } from 'unloader'
import { id as idFilter, include } from 'unplugin/utils/filter'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUnplugin } from '../../../src/define'
import { getUnloaderPlugin } from '../../../src/unloader/index'
import { setParseImpl } from '../../../src/utils/parse'

const runWithRegisterHooks = typeof (nodeModule as any).registerHooks === 'function'
  ? it
  : it.skip

describe('getUnloaderPlugin', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should return a function', () => {
    const factory = vi.fn()
    const plugin = getUnloaderPlugin(factory)
    expect(typeof plugin).toBe('function')
  })

  it('should call the factory function with the correct arguments', () => {
    const factory = vi.fn()
    const plugin = getUnloaderPlugin(factory)
    plugin({ foo: 'bar' })
    expect(factory).toHaveBeenCalledWith({ foo: 'bar' }, expect.objectContaining({
      framework: 'unloader',
      versions: expect.objectContaining({
        unplugin: expect.any(String),
      }),
    }))
  })

  it('should return an array of plugins if multiple plugins are returned', () => {
    const factory = vi.fn(() => [
      () => {},
      () => {},
    ])
    const plugin = getUnloaderPlugin(factory)
    const result = plugin({}) as UnloaderPlugin[]
    expect(Array.isArray(result)).toBe(true)
    expect(result.length).toBe(2)
  })

  it('should return a single plugin if only one is returned', () => {
    const factory = vi.fn(() => () => {})
    const plugin = getUnloaderPlugin(factory)
    const result = plugin({})
    expect(typeof result).toBe('function')
  })

  it('provides this.warn and this.parse synchronously on wrapped hooks', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const parsed: any[] = []
    setParseImpl((code: string) => ({ type: 'Program', code }))

    const plugin = createUnplugin<undefined, false>(() => ({
      name: 'unloader-context-test',
      buildStart() {
        parsed.push(this.parse('const a = 1'))
      },
      resolveId(id) {
        this.warn('resolve warning')
        return id
      },
      load() {
        this.warn(new Error('load warning'))
        return 'export default 1'
      },
      transform(code) {
        this.warn({ message: 'transform warning', id: 'mod.js' })
        parsed.push(this.parse(code))
        return code
      },
    })).unloader()

    const ctx = {
      log: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
      meta: { unloaderVersion: '0.10.1' },
    } as any

    const buildStartResult = (plugin.buildStart as any).call(ctx)
    const resolveResult = (plugin.resolveId as any).call(ctx, 'entry.js', undefined, { conditions: [], attributes: {} })
    const loadResult = (plugin.load as any).call(ctx, 'entry.js', { format: 'module', conditions: [], attributes: {} })
    const transformResult = (plugin.transform as any).call(ctx, 'export default 1', 'entry.js', { format: 'module', conditions: [], attributes: {} })

    // Ensure hooks remain strictly synchronous (never return a Promise)
    expect(buildStartResult).toBeUndefined()
    expect(resolveResult).toBe('entry.js')
    expect(loadResult).toBe('export default 1')
    expect(transformResult).toBe('export default 1')

    expect(warnSpy.mock.calls).toEqual([
      ['resolve warning'],
      ['load warning'],
      ['transform warning'],
    ])
    expect(parsed).toEqual([
      { type: 'Program', code: 'const a = 1' },
      { type: 'Program', code: 'export default 1' },
    ])
  })

  it('preserves native warn and parse when already provided on context', () => {
    const nativeWarn = vi.fn()
    const nativeParse = vi.fn(() => ({ type: 'Native' }))
    let parseResult: any

    const plugin = createUnplugin<undefined, false>(() => ({
      name: 'unloader-native-context',
      transform(code) {
        this.warn('native warning')
        parseResult = this.parse(code)
        return code
      },
    })).unloader()

    ;(plugin.transform as any).call(
      {
        warn: nativeWarn,
        parse: nativeParse,
        meta: { unloaderVersion: '0.10.1' },
      },
      'export default 1',
      'entry.js',
    )

    expect(nativeWarn).toHaveBeenCalledWith('native warning')
    expect(nativeParse).toHaveBeenCalledWith('export default 1')
    expect(parseResult).toEqual({ type: 'Native' })
  })

  it('supplies isEntry in resolveId when missing and preserves explicit isEntry', () => {
    const seen: Array<{ id: string, importer: string | undefined, options: any }> = []
    const plugin = createUnplugin<undefined, false>(() => ({
      name: 'unloader-is-entry',
      resolveId(id, importer, options) {
        seen.push({ id, importer, options })
        return null
      },
    })).unloader()

    const ctx = {
      meta: { unloaderVersion: '0.10.1' },
    } as any
    ;(plugin.resolveId as any).call(ctx, '/entry.js', undefined, {
      conditions: ['import'],
      attributes: {},
    })
    ;(plugin.resolveId as any).call(ctx, './dep.js', '/entry.js', {
      conditions: ['import'],
      attributes: {},
    })
    ;(plugin.resolveId as any).call(ctx, './custom.js', undefined, {
      conditions: ['import'],
      attributes: {},
      isEntry: false,
    })

    expect(seen).toEqual([
      {
        id: '/entry.js',
        importer: undefined,
        options: {
          conditions: ['import'],
          attributes: {},
          isEntry: true,
        },
      },
      {
        id: './dep.js',
        importer: '/entry.js',
        options: {
          conditions: ['import'],
          attributes: {},
          isEntry: false,
        },
      },
      {
        id: './custom.js',
        importer: undefined,
        options: {
          conditions: ['import'],
          attributes: {},
          isEntry: false,
        },
      },
    ])
  })

  it('avoids double-running object filters when unloaderVersion is present, while still evaluating composable filters', () => {
    const objectHandler = vi.fn((code: string) => code)
    const composableHandler = vi.fn((code: string) => code)

    const objectPlugin = createUnplugin<undefined, false>(() => ({
      name: 'unloader-object-filter',
      transform: {
        filter: { id: /\.match\.js$/ },
        handler: objectHandler,
      },
    })).unloader()

    const composablePlugin = createUnplugin<undefined, false>(() => ({
      name: 'unloader-composable-filter',
      transform: {
        filter: [
          include(idFilter(/\.match\.js$/)),
        ],
        handler: composableHandler,
      },
    })).unloader()

    const unloaderCtx = {
      meta: { unloaderVersion: '0.10.1' },
    } as any

    // With unloaderVersion, object filter is treated as natively handled by unloader (not re-run)
    ;(objectPlugin.transform as any).handler.call(unloaderCtx, 'code', 'unmatched.js')
    expect(objectHandler).toHaveBeenCalledTimes(1)

    // Without unloaderVersion, unplugin evaluates the object filter as fallback
    ;(objectPlugin.transform as any).handler.call({}, 'code', 'unmatched.js')
    expect(objectHandler).toHaveBeenCalledTimes(1)
    ;(objectPlugin.transform as any).handler.call({}, 'code', 'foo.match.js')
    expect(objectHandler).toHaveBeenCalledTimes(2)

    // Composable filters are NOT natively supported by unloader, so unplugin always evaluates them
    ;(composablePlugin.transform as any).handler.call(unloaderCtx, 'code', 'unmatched.js')
    expect(composableHandler).toHaveBeenCalledTimes(0)
    ;(composablePlugin.transform as any).handler.call(unloaderCtx, 'code', 'foo.match.js')
    expect(composableHandler).toHaveBeenCalledTimes(1)
  })

  runWithRegisterHooks('works end-to-end with unloader register() for isEntry, warn, parse, and filters', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setParseImpl((code: string) => ({ parsedLength: code.length }))

    const root = mkdtempSync(path.join(tmpdir(), 'unplugin-unloader-'))
    const targetFile = path.join(root, 'target.cjs')
    const ignoredFile = path.join(root, 'ignored.cjs')
    writeFileSync(targetFile, 'module.exports = 21\n')
    writeFileSync(ignoredFile, 'module.exports = 99\n')

    const seenResolve: Array<{ id: string, isEntry: boolean }> = []
    const seenLoad: string[] = []
    const seenTransform: string[] = []
    let parsedMeta: any

    const plugin = createUnplugin<undefined, false>(() => ({
      name: 'unloader-e2e',
      resolveId: {
        filter: { id: /target\.cjs$/ },
        handler(id, _importer, options) {
          seenResolve.push({ id, isEntry: options.isEntry })
          this.warn('resolved target')
          return null
        },
      },
      load: {
        filter: { id: /target\.cjs$/ },
        handler(id) {
          seenLoad.push(id)
          return null
        },
      },
      transform: {
        filter: [
          include(idFilter(/target\.cjs$/)),
        ],
        handler(code, id) {
          seenTransform.push(id)
          parsedMeta = this.parse(code)
          return code.replace('21', '42')
        },
      },
    }))

    const deactivate = register({
      plugins: [
        plugin.unloader(),
      ],
    })

    try {
      const req = createRequire(import.meta.url)
      expect(req(targetFile)).toBe(42)
      expect(req(ignoredFile)).toBe(99)

      expect(seenResolve).toEqual([
        { id: targetFile, isEntry: false },
      ])
      expect(seenLoad).toEqual([targetFile])
      expect(seenTransform).toEqual([targetFile])
      expect(parsedMeta).toEqual({ parsedLength: 'module.exports = 21\n'.length })
      expect(warnSpy).toHaveBeenCalledWith('resolved target')
    }
    finally {
      deactivate()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
