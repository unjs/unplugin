import type { UnpluginOptions, VitePlugin } from 'unplugin'
import type { Configuration } from 'webpack'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { createUnplugin } from 'unplugin'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onlyBun } from '../../utils'
import { build, runRspack, runWebpack, toArray } from '../utils'

vi.hoisted(async () => {
  const { createRequire } = await import('node:module')
  createRequire(import.meta.url)('./test-src/unrelated-compiler.cjs')
  createRequire(import.meta.url)('./test-src/unrelated-compiler-getter.cjs')
})

const entryFilePath = path.resolve(__dirname, './test-src/entry.js')
const externals = ['node:path']

describe('load hook should not be called when resolveId hook returned `external: true`', () => {
  const mockResolveIdHook = vi.fn((id: string) => {
    if (id === 'external-module') {
      return {
        id,
        external: true,
      }
    }
    else {
      return null
    }
  })
  const mockLoadHook = vi.fn(() => undefined)

  function createMockedUnplugin() {
    return createUnplugin(() => ({
      name: 'test-plugin',
      resolveId: mockResolveIdHook,
      load: mockLoadHook,
    }))
  }
  // We extract this check because all bundlers should behave the same
  function checkHookCalls(): void {
    expect(mockResolveIdHook).toHaveBeenCalledTimes(3)
    expect(mockResolveIdHook).toHaveBeenCalledWith(entryFilePath, undefined, expect.anything())
    expect(mockResolveIdHook).toHaveBeenCalledWith('./internal-module.js', expect.anything(), expect.anything())
    expect(mockResolveIdHook).toHaveBeenCalledWith('external-module', expect.anything(), expect.anything())

    const testName = expect.getState().currentTestName
    const hasExtraOptions = testName?.includes('vite') || testName?.includes('rollup')
    expect(mockLoadHook).toHaveBeenCalledTimes(2)
    expect(mockLoadHook).toHaveBeenCalledWith(
      expect.stringMatching(/(?:\/|\\)entry\.js$/),
      ...(hasExtraOptions
        ? [
            expect.anything(),
          ]
        : []),
    )
    expect(mockLoadHook).toHaveBeenCalledWith(
      expect.stringMatching(/(?:\/|\\)internal-module\.js$/),
      ...(hasExtraOptions
        ? [
            expect.anything(),
          ]
        : []),
    )
  }

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('vite', async () => {
    const plugin = createMockedUnplugin().vite

    // we need to define `enforce` here for the plugin to be run
    const plugins = toArray(plugin()).map((plugin): VitePlugin => ({ ...plugin, enforce: 'pre' }))
    await build.vite({
      clearScreen: false,
      plugins: [plugins],
      build: {
        lib: {
          entry: entryFilePath,
          name: 'TestLib',
          formats: ['es'],
        },
        rollupOptions: {
          external: externals,
        },
        write: false, // don't output anything
      },
    })

    checkHookCalls()
  })

  it('rollup', async () => {
    const plugin = createMockedUnplugin().rollup

    await build.rollup({
      input: entryFilePath,
      plugins: [
        plugin(),
      ],
      external: externals,
    })

    checkHookCalls()
  })

  it('webpack', async () => {
    const plugin = createMockedUnplugin().webpack

    await runWebpack({
      entry: entryFilePath,
      plugins: [
        plugin(),
      ],
      externals,
      mode: 'production',
      target: 'node', // needed for webpack 4 so it doesn't try to "browserify" any node externals and load addtional modules
    })

    checkHookCalls()
  })

  it('rspack', async () => {
    const plugin = createMockedUnplugin().rspack

    await runRspack({
      entry: entryFilePath,
      plugins: [
        plugin(),
      ],
      externals,
      mode: 'production',
      target: 'node',
    })

    checkHookCalls()
  })

  it('esbuild', async () => {
    const plugin = createMockedUnplugin().esbuild

    await build.esbuild({
      entryPoints: [entryFilePath],
      plugins: [
        plugin(),
      ],
      bundle: true, // actually traverse imports
      write: false, // don't pollute console
      external: externals,
    })

    checkHookCalls()
  })

  onlyBun('bun', async () => {
    const plugin = createMockedUnplugin().bun

    await build.bun({
      entrypoints: [entryFilePath],
      plugins: [
        plugin(),
      ],
      external: externals,
      outdir: path.resolve(__dirname, 'test-out/bun'),
    })

    checkHookCalls()
  })
})

describe('webpack runtime externals', () => {
  const contexts: string[] = []
  const require = createRequire(import.meta.url)

  afterEach(() => {
    for (const context of contexts)
      rmSync(context, { recursive: true, force: true })
    contexts.length = 0
  })

  function createContext(source: string) {
    const context = realpathSync(mkdtempSync(path.join(tmpdir(), 'unplugin-runtime-external-')))
    contexts.push(context)
    writeFileSync(path.join(context, 'entry.js'), source)
    return context
  }

  function writeRuntimePackage(context: string, name: string) {
    const runtimePackage = path.join(context, 'node_modules', name)
    mkdirSync(runtimePackage, { recursive: true })
    writeFileSync(path.join(runtimePackage, 'index.js'), 'module.exports = { value: 42 }\n')
  }

  function compile(context: string, options: UnpluginOptions, config: Configuration = {}) {
    return runWebpack({
      context,
      entry: './entry.js',
      mode: 'development',
      target: 'node',
      externalsType: 'commonjs',
      output: {
        path: path.join(context, 'dist'),
        filename: 'main.cjs',
        library: { type: 'commonjs2' },
      },
      plugins: [
        createUnplugin(() => options).webpack(),
      ],
      ...config,
    })
  }

  it.each([false, true])('loads a runtime-only package when redirected: %s', async (redirect) => {
    const context = createContext('module.exports = require("external-module")\n')
    const target = redirect ? 'runtime-package' : 'external-module'
    const load = vi.fn((_id: string) => undefined)
    const transform = vi.fn((_code: string, _id: string) => undefined)
    const resolveId = vi.fn((id: string) => id === 'external-module'
      ? { id: target, external: true }
      : null)
    await compile(context, {
      name: 'runtime-external',
      resolveId,
      load,
      transform,
    })
    writeRuntimePackage(context, target)
    expect(require(path.join(context, 'dist/main.cjs'))).toEqual({ value: 42 })
    expect(resolveId.mock.calls.map(call => call[0]).filter(id => id === 'external-module')).toHaveLength(1)
    expect(load.mock.calls.map(call => call[0])).not.toContain(target)
    expect(transform.mock.calls.map(call => call[1])).not.toContain(target)
  })

  it('supports compilers without a webpack namespace', async () => {
    const context = createContext('module.exports = require("external-module")\n')
    const options: UnpluginOptions = {
      name: 'legacy-compiler-external',
      resolveId: id => id === 'external-module'
        ? { id, external: true }
        : null,
    }
    await compile(context, options, {
      plugins: [
        {
          apply(compiler) {
            Reflect.deleteProperty(compiler, 'webpack')
          },
        },
        createUnplugin(() => options).webpack(),
      ],
    })
    writeRuntimePackage(context, 'external-module')
    expect(require(path.join(context, 'dist/main.cjs'))).toEqual({ value: 42 })
  })

  it('does not bundle an external file that exists during the build', async () => {
    const context = createContext('module.exports = require("external-module")\n')
    const target = path.join(context, 'runtime.cjs')
    writeFileSync(target, 'module.exports = "build-time"\n')
    await compile(context, {
      name: 'existing-runtime-external',
      resolveId: id => id === 'external-module'
        ? { id: target, external: true }
        : null,
    })
    writeFileSync(target, 'module.exports = "runtime"\n')
    expect(require(path.join(context, 'dist/main.cjs'))).toBe('runtime')
  })

  it.each([false, true])('preserves runtime ESM imports when dynamic: %s', async (dynamic) => {
    const context = createContext(dynamic
      ? 'export const load = () => import("external-module")\n'
      : 'import value from "external-module"; export default value\n')
    await compile(context, {
      name: 'esm-runtime-external',
      resolveId: id => id === 'external-module'
        ? { id: 'external-module', external: true }
        : null,
    }, {
      experiments: { outputModule: true },
      externalsType: 'module-import',
      output: {
        path: path.join(context, 'dist'),
        filename: 'main.mjs',
        library: { type: 'module' },
        module: true,
      },
    })
    const url = pathToFileURL(path.join(context, 'dist/main.mjs')).href
    if (dynamic) {
      const result = await import(url)
      writeRuntimePackage(context, 'external-module')
      expect((await result.load()).default).toEqual({ value: 42 })
    }
    else {
      writeRuntimePackage(context, 'external-module')
      expect((await import(url)).default).toEqual({ value: 42 })
    }
  })

  it('preserves import attributes for a runtime JSON module', async () => {
    const context = createContext('import value from "external-module" with { type: "json" }; export default value\n')
    const target = path.join(context, 'runtime.json')
    await compile(context, {
      name: 'json-runtime-external',
      resolveId: id => id === 'external-module'
        ? { id: pathToFileURL(target).href, external: true }
        : null,
    }, {
      experiments: { outputModule: true },
      externalsType: 'module-import',
      output: {
        path: path.join(context, 'dist'),
        filename: 'main.mjs',
        library: { type: 'module' },
        module: true,
      },
    })
    writeFileSync(target, '{ "value": 42 }\n')
    expect((await import(pathToFileURL(path.join(context, 'dist/main.mjs')).href)).default).toEqual({ value: 42 })
  })

  it('uses the configured global external type', async () => {
    const context = createContext('module.exports = require("external-module")\n')
    await compile(context, {
      name: 'global-runtime-external',
      resolveId: id => id === 'external-module'
        ? { id: 'RuntimeDependency', external: true }
        : null,
    }, { target: 'web', externalsType: 'var' })
    const module = { exports: {} }
    runInNewContext(readFileSync(path.join(context, 'dist/main.cjs'), 'utf8'), {
      module,
      RuntimeDependency: { value: 42 },
    })
    expect(module.exports).toEqual({ value: 42 })
  })

  it('can load a virtual module with an id externalized by another importer', async () => {
    const context = createContext('module.exports = [require("external-module"), require("./local.js")]\n')
    writeFileSync(path.join(context, 'local.js'), 'module.exports = require("external-module")\n')
    await compile(context, {
      name: 'importer-specific-external',
      resolveId(id, importer) {
        if (id === 'external-module')
          return { id, external: !importer?.endsWith('local.js') }
      },
      load: id => id === 'external-module'
        ? 'module.exports = "virtual"'
        : null,
    }, {
      resolve: { cacheWithContext: true },
    })
    writeRuntimePackage(context, 'external-module')
    expect(require(path.join(context, 'dist/main.cjs'))).toEqual([
      { value: 42 },
      'virtual',
    ])
  })
})
