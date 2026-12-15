import type { UnpluginOptions } from '../../../src/types'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createCompiler, resolveConfig } from '@farmfe/core'
import { createUnplugin } from 'unplugin'
import { describe, expect, it, vi } from 'vitest'
import { getFarmPlugin, toFarmPlugin } from '../../../src/farm/index'

describe('getFarmPlugin', () => {
  it('should return a single plugin when factory returns one plugin', () => {
    const mockFactory = vi.fn(() => ({
      name: 'test-plugin',
    }))

    const plugin = getFarmPlugin(mockFactory as any)

    expect(plugin).toBeDefined()
  })

  it('should return an array of plugins when factory returns multiple plugins', () => {
    const mockFactory = vi.fn().mockReturnValue([
      { name: 'test-plugin-1', farm: true },
      { name: 'test-plugin-2', farm: true },
    ])

    const func = getFarmPlugin(mockFactory as any)
    const plugins: any = func({})

    expect(plugins).toBeDefined()
    expect(plugins).toHaveLength(2)
    expect(plugins[0]).toHaveProperty('name', 'test-plugin-1')
    expect(plugins[1]).toHaveProperty('name', 'test-plugin-2')
  })
})

describe('toFarmPlugin', () => {
  it('should convert a basic plugin to a Farm plugin', () => {
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
    }

    const farmPlugin = toFarmPlugin(plugin)

    expect(farmPlugin).toBeDefined()
    expect(farmPlugin).toHaveProperty('name', 'test-plugin')
  })

  it('should handle buildStart hook', async () => {
    const buildStartMock = vi.fn()
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      buildStart: buildStartMock,
    }

    const farmPlugin = toFarmPlugin(plugin)

    expect(farmPlugin.buildStart).toBeDefined()
    await farmPlugin.buildStart?.executor({}, {} as any)

    expect(buildStartMock).toHaveBeenCalled()
  })

  it('should handle resolveId hook', async () => {
    const resolveIdMock = vi.fn(() => 'resolved-id')
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      resolveId: resolveIdMock,
    }

    const farmPlugin = toFarmPlugin(plugin)

    expect(farmPlugin.resolve).toBeDefined()
    const result = await farmPlugin.resolve?.executor(
      { source: 'test-source', importer: 'test-importer' } as any,
      {} as any,
    )

    expect(resolveIdMock).toHaveBeenCalled()
    expect(result).toHaveProperty('resolvedPath', 'resolved-id')
  })

  it('should handle load hook', async () => {
    const loadMock = vi.fn(() => ({ code: 'test-content' }))
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      load: loadMock,
    }

    const farmPlugin = toFarmPlugin(plugin)

    expect(farmPlugin.load).toBeDefined()
    const result = await farmPlugin.load?.executor(
      {
        resolvedPath: 'test-path',
        query: [
          ['', ''],
        ],
      } as any,
      {} as any,
    )

    expect(loadMock).toHaveBeenCalled()
    expect(result).toHaveProperty('content', 'test-content')
  })

  it('should handle transform hook', async () => {
    const transformMock = vi.fn(() => ({ code: 'transformed-content' }))
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      transform: transformMock,
    }

    const farmPlugin = toFarmPlugin(plugin)

    expect(farmPlugin.transform).toBeDefined()
    const result = await farmPlugin.transform?.executor(
      {
        resolvedPath: 'test-path',
        content: 'original-content',
        query: [
          ['', ''],
        ],
      } as any,
      {} as any,
    )

    expect(transformMock).toHaveBeenCalled()
    expect(result).toHaveProperty('content', 'transformed-content')
  })

  it('should handle watchChange hook', async () => {
    const watchChangeMock = vi.fn()
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      watchChange: watchChangeMock,
    }

    const farmPlugin = toFarmPlugin(plugin)

    expect(farmPlugin.updateModules).toBeDefined()
    await farmPlugin.updateModules?.executor(
      {
        paths: [
          ['test-path', 'Added' as any],
        ],
      },
      {} as any,
    )

    expect(watchChangeMock).toHaveBeenCalledTimes(1)
    expect(watchChangeMock).toHaveBeenCalledWith('test-path', { event: 'create' })
  })

  it('should invoke watchChange for every entry in updateModules param.paths', async () => {
    const watchChangeMock = vi.fn()
    const farmPlugin = toFarmPlugin({
      name: 'test-plugin',
      watchChange: watchChangeMock,
    })

    await farmPlugin.updateModules?.executor(
      {
        paths: [
          ['a.js', 'Added' as any],
          ['b.js', 'Updated' as any],
          ['c.js', 'Removed' as any],
        ],
      },
      {} as any,
    )

    expect(watchChangeMock).toHaveBeenCalledTimes(3)
    expect(watchChangeMock).toHaveBeenNthCalledWith(1, 'a.js', { event: 'create' })
    expect(watchChangeMock).toHaveBeenNthCalledWith(2, 'b.js', { event: 'update' })
    expect(watchChangeMock).toHaveBeenNthCalledWith(3, 'c.js', { event: 'delete' })
  })

  it('should safely no-op when updateModules param.paths is empty', async () => {
    const watchChangeMock = vi.fn()
    const farmPlugin = toFarmPlugin({
      name: 'test-plugin',
      watchChange: watchChangeMock,
    })

    await expect(farmPlugin.updateModules?.executor({ paths: [] }, {} as any)).resolves.toBeUndefined()
    expect(watchChangeMock).not.toHaveBeenCalled()
  })

  it('should handle buildEnd hook', async () => {
    const buildEndMock = vi.fn()
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      buildEnd: buildEndMock,
    }

    const farmPlugin = toFarmPlugin(plugin)

    expect(farmPlugin.buildEnd).toBeDefined()
    await farmPlugin.buildEnd?.executor({}, {} as any)

    expect(buildEndMock).toHaveBeenCalled()
  })

  it('should handle farm-specific properties in plugins', () => {
    const plugin = {
      name: 'test-plugin',
      farm: {
        customProperty: 'custom-value',
      },
    }

    const farmPlugin = toFarmPlugin(plugin as any)

    expect(farmPlugin).toHaveProperty('customProperty', 'custom-value')
  })

  it('should handle filters in resolveId hook', async () => {
    const resolveIdMock = vi.fn(() => 'resolved-id')
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      resolveId: resolveIdMock,
    }

    const farmPlugin = toFarmPlugin(plugin, {
      filters: ['custom-filter'],
    })

    expect(farmPlugin.resolve).toBeDefined()
    expect(farmPlugin.resolve?.filters.sources).toContain('custom-filter')
  })

  it('should handle isEntry in resolveId hook', async () => {
    const resolveIdMock = vi.fn(() => 'resolved-id')
    const plugin: UnpluginOptions = {
      name: 'test-plugin',
      resolveId: resolveIdMock,
    }

    const farmPlugin = toFarmPlugin(plugin)

    const result = await farmPlugin.resolve?.executor(
      {
        source: 'test-source',
        importer: 'test-importer',
        kind: { entry: 'index' },
      } as any,
      {} as any,
    )

    expect(resolveIdMock).toHaveBeenCalledWith(
      'test-source',
      expect.anything(),
      expect.objectContaining({ isEntry: true }),
    )
    expect(result).toHaveProperty('resolvedPath', 'resolved-id')
  })

  it('load returning null or undefined skips the module', async () => {
    for (const value of [null, undefined]) {
      const farmPlugin = toFarmPlugin({
        name: 'test-plugin',
        load: vi.fn(() => value),
      })
      const result = await farmPlugin.load?.executor(
        { resolvedPath: 'test-path', query: [] } as any,
        {} as any,
      )
      expect(result).toBeNull()
    }
  })

  it('transform returning a string replaces the content', async () => {
    const farmPlugin = toFarmPlugin({
      name: 'test-plugin',
      transform: vi.fn(() => 'transformed-content'),
    })
    const result = await farmPlugin.transform?.executor(
      { resolvedPath: 'test-path.js', content: 'original-content', query: [] } as any,
      {} as any,
    )
    expect(result).toEqual({ content: 'transformed-content', moduleType: 'js', sourceMap: undefined })
  })

  it('transform returning null keeps the original content', async () => {
    const farmPlugin = toFarmPlugin({
      name: 'test-plugin',
      transform: vi.fn(() => null),
    })
    const result = await farmPlugin.transform?.executor(
      { resolvedPath: 'test-path.js', content: 'original-content', query: [] } as any,
      {} as any,
    )
    expect(result).toBeNull()
  })

  it('resolveId receives undefined importer and isEntry for entries', async () => {
    const resolveIdMock = vi.fn(() => null)
    const farmPlugin = toFarmPlugin({ name: 'test-plugin', resolveId: resolveIdMock })
    await farmPlugin.resolve?.executor(
      {
        source: '/abs/entry.js',
        importer: null,
        kind: { entry: 'main' },
      },
      {} as any,
    )
    expect(resolveIdMock).toHaveBeenCalledWith('/abs/entry.js', undefined, { isEntry: true })
  })

  it('resolveId receives the importer for imports', async () => {
    const resolveIdMock = vi.fn(() => null)
    const farmPlugin = toFarmPlugin({ name: 'test-plugin', resolveId: resolveIdMock })
    const importer = path.resolve('/abs/importer.js')
    await farmPlugin.resolve?.executor(
      { source: './dep', importer, kind: 'import' },
      {} as any,
    )
    expect(resolveIdMock).toHaveBeenCalledWith('./dep', importer, { isEntry: false })
  })

  it('resolveId keeps sideEffects for string and object results alike', async () => {
    for (const value of [
      'resolved-id',
      { id: 'resolved-id' },
    ]) {
      const farmPlugin = toFarmPlugin({
        name: 'test-plugin',
        resolveId: vi.fn(() => value),
      })
      const result = await farmPlugin.resolve?.executor(
        { source: 'dep', importer: '/abs/importer.js', kind: 'import' },
        {} as any,
      )
      expect(result).toMatchObject({ resolvedPath: 'resolved-id', sideEffects: true })
    }
  })

  it('resolveId resolves relative importer against Farm root and preserves custom configResolved', async () => {
    const resolveIdMock = vi.fn(() => null)
    const userConfigResolved = vi.fn()
    const farmRoot = path.resolve('/custom/farm/root')

    const plugin = getFarmPlugin(() => ({
      name: 'test-plugin',
      resolveId: resolveIdMock,
      farm: {
        configResolved: userConfigResolved,
      },
    }))({})

    const resolvedConfig = { root: farmRoot } as any
    await plugin.configResolved?.(resolvedConfig)
    expect(userConfigResolved).toHaveBeenCalledTimes(1)
    expect(userConfigResolved).toHaveBeenCalledWith(resolvedConfig)
    expect(userConfigResolved.mock.contexts[0]).toBe(plugin)

    await plugin.resolve?.executor(
      { source: './sibling.js', importer: 'src/nested/entry.js', kind: 'import' },
      {} as any,
    )

    expect(resolveIdMock).toHaveBeenCalledWith(
      './sibling.js',
      path.resolve(farmRoot, 'src/nested/entry.js'),
      { isEntry: false },
    )
  })

  it('resolveId resolves relative config.root before resolving importer', async () => {
    const resolveIdMock = vi.fn(() => null)
    const farmPlugin = toFarmPlugin({
      name: 'test-plugin',
      resolveId: resolveIdMock,
    })

    await farmPlugin.configResolved?.({ root: 'app' } as any)
    await farmPlugin.resolve?.executor(
      { source: './sibling.js', importer: 'src/entry.js', kind: 'import' },
      {} as any,
    )

    expect(resolveIdMock).toHaveBeenCalledWith(
      './sibling.js',
      path.resolve('app', 'src/entry.js'),
      { isEntry: false },
    )
  })

  it('resolveId falls back to compilation.root when config.root is unset', async () => {
    const resolveIdMock = vi.fn(() => null)
    const farmRoot = path.resolve('/custom/compilation/root')
    const farmPlugin = toFarmPlugin({
      name: 'test-plugin',
      resolveId: resolveIdMock,
    })

    await farmPlugin.configResolved?.({
      compilation: { root: farmRoot },
    } as any)
    await farmPlugin.resolve?.executor(
      { source: './sibling.js', importer: 'src/entry.js', kind: 'import' },
      {} as any,
    )

    expect(resolveIdMock).toHaveBeenCalledWith(
      './sibling.js',
      path.resolve(farmRoot, 'src/entry.js'),
      { isEntry: false },
    )
  })

  it('resolves importer relative to Farm root during a real Farm build when root differs from cwd', async () => {
    const tempBase = realpathSync(mkdtempSync(path.join(tmpdir(), 'unplugin-farm-root-')))
    const appRoot = path.join(tempBase, 'app')
    const nestedDir = path.join(appRoot, 'src', 'nested')
    const entry = path.join(nestedDir, 'entry.js')
    const sibling = path.join(nestedDir, 'sibling.js')

    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(entry, `export { msg } from 'rel:./sibling.js'\n`)
    writeFileSync(sibling, `export const msg = 'ok'\n`)

    try {
      const seenImporters: Array<string | undefined> = []
      const plugin = createUnplugin(() => ({
        name: 'importer-relative',
        enforce: 'pre',
        resolveId(id, importer) {
          if (!id.startsWith('rel:'))
            return null
          seenImporters.push(importer)
          return path.resolve(path.dirname(importer!), id.slice(4))
        },
      }))

      const config = await resolveConfig({
        root: appRoot,
        plugins: [
          plugin.farm(),
        ],
        compilation: {
          input: { index: entry },
          output: {
            path: path.join(appRoot, 'dist'),
          },
          persistentCache: false,
        },
      }, 'build', 'production')
      const compiler = createCompiler(config)
      await expect(compiler.compile()).resolves.toBeUndefined()
      expect(seenImporters).toEqual([entry])
    }
    finally {
      rmSync(tempBase, { recursive: true, force: true })
    }
  })
})
