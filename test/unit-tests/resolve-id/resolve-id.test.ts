import type { UnpluginBuildContext, UnpluginContext, UnpluginOptions, VitePlugin } from 'unplugin'
import type { Mock } from 'vitest'
import * as path from 'node:path'
import { createUnplugin } from 'unplugin'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onlyBun } from '../../utils'
import { build, runRspack, runWebpack, toArray } from '../utils'

function createUnpluginWithCallback(resolveIdCallback: UnpluginOptions['resolveId']) {
  return createUnplugin(() => ({
    name: 'test-plugin',
    resolveId: resolveIdCallback,
  }))
}

// We extract this check because all bundlers should behave the same
// `getWatchFiles` is intentionally omitted: Vite 8 uses Rolldown whose plugin context lacks it.
const propsToTest: (keyof (UnpluginContext & UnpluginBuildContext))[] = [
  'addWatchFile',
  'emitFile',
  'parse',
  'error',
  'warn',
]

function createResolveIdHook(): Mock {
  const mockResolveIdHook = vi.fn(function (this: UnpluginContext & UnpluginBuildContext) {
    for (const prop of propsToTest) {
      expect(this).toHaveProperty(prop)
      expect(this[prop]).toBeInstanceOf(Function)
    }
  })
  return mockResolveIdHook
}

function checkResolveIdHook(resolveIdCallback: Mock): void {
  expect.assertions(4 * (1 + propsToTest.length * 2))

  expect(resolveIdCallback).toHaveBeenCalledWith(
    expect.stringMatching(/(?:\/|\\)entry\.js$/),
    undefined,
    expect.objectContaining({ isEntry: true }),
  )

  expect(resolveIdCallback).toHaveBeenCalledWith(
    './proxy-export',
    expect.stringMatching(/(?:\/|\\)entry\.js$/),
    expect.objectContaining({ isEntry: false }),
  )

  expect(resolveIdCallback).toHaveBeenCalledWith(
    './default-export',
    expect.stringMatching(/(?:\/|\\)proxy-export\.js$/),
    expect.objectContaining({ isEntry: false }),
  )

  expect(resolveIdCallback).toHaveBeenCalledWith(
    './named-export',
    expect.stringMatching(/(?:\/|\\)proxy-export\.js$/),
    expect.objectContaining({ isEntry: false }),
  )
}

describe('resolveId hook', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('vite', async () => {
    const mockResolveIdHook = createResolveIdHook()
    const plugin = createUnpluginWithCallback(mockResolveIdHook).vite
    // we need to define `enforce` here for the plugin to be run
    const plugins = toArray(plugin()).map((plugin): VitePlugin => ({ ...plugin, enforce: 'pre' }))

    await build.vite({
      clearScreen: false,
      plugins: [plugins],
      build: {
        lib: {
          entry: path.resolve(__dirname, 'test-src/entry.js'),
          name: 'TestLib',
          formats: ['es'],
        },
        write: false, // don't output anything
      },
    })

    checkResolveIdHook(mockResolveIdHook)
  })

  it('rollup', async () => {
    const mockResolveIdHook = createResolveIdHook()
    const plugin = createUnpluginWithCallback(mockResolveIdHook).rollup

    await build.rollup({
      input: path.resolve(__dirname, 'test-src/entry.js'),
      plugins: [
        plugin(),
      ],
    })

    checkResolveIdHook(mockResolveIdHook)
  })

  it('webpack', async () => {
    const mockResolveIdHook = createResolveIdHook()
    const plugin = createUnpluginWithCallback(mockResolveIdHook).webpack

    await runWebpack({
      entry: path.resolve(__dirname, 'test-src/entry.js'),
      plugins: [
        plugin(),
      ],
    })

    checkResolveIdHook(mockResolveIdHook)
  })

  it('rspack', async () => {
    const mockResolveIdHook = createResolveIdHook()
    const plugin = createUnpluginWithCallback(mockResolveIdHook).rspack

    await runRspack({
      entry: path.resolve(__dirname, 'test-src/entry.js'),
      plugins: [
        plugin(),
      ],
    })

    checkResolveIdHook(mockResolveIdHook)
  })

  it('esbuild', async () => {
    const mockResolveIdHook = createResolveIdHook()
    const plugin = createUnpluginWithCallback(mockResolveIdHook).esbuild

    await build.esbuild({
      entryPoints: [
        path.resolve(__dirname, 'test-src/entry.js'),
      ],
      plugins: [
        plugin(),
      ],
      bundle: true, // actually traverse imports
      write: false, // don't pollute console
    })

    checkResolveIdHook(mockResolveIdHook)
  })

  onlyBun('bun', async () => {
    const mockResolveIdHook = createResolveIdHook()
    const plugin = createUnpluginWithCallback(mockResolveIdHook).bun

    await build.bun({
      entrypoints: [
        path.resolve(__dirname, 'test-src/entry.js'),
      ],
      plugins: [
        plugin(),
      ],
      outdir: path.resolve(__dirname, 'test-out/bun'), // Bun requires outdir
    })

    checkResolveIdHook(mockResolveIdHook)
  })

  describe('a throwing resolveId fails the build', () => {
    function createThrowingPlugin() {
      return createUnpluginWithCallback(() => {
        throw new Error('resolveId exploded')
      })
    }

    it('webpack', async () => {
      await expect(runWebpack({
        entry: path.resolve(__dirname, 'test-src/entry.js'),
        plugins: [
          createThrowingPlugin().webpack(),
        ],
      })).rejects.toThrow(/resolveId exploded/)
    }, 10_000)

    it('rspack', async () => {
      await expect(runRspack({
        entry: path.resolve(__dirname, 'test-src/entry.js'),
        plugins: [
          createThrowingPlugin().rspack(),
        ],
      })).rejects.toThrow(/resolveId exploded/)
    }, 10_000)
  })

  describe('warn and error log the text of a message object', () => {
    function createMessagePlugin() {
      return createUnpluginWithCallback(function (this: UnpluginContext) {
        this.warn({ message: 'resolveId warning' })
        this.error({ message: 'first resolveId error' })
        this.error({ message: 'second resolveId error' })
      })
    }

    it('webpack', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(runWebpack({
        entry: path.resolve(__dirname, 'test-src/entry.js'),
        plugins: [
          createMessagePlugin().webpack(),
        ],
      })).rejects.toThrow(/first resolveId error/)

      expect(warn).toHaveBeenCalledWith('unplugin/webpack: warning from resolveId hook: resolveId warning')
      expect(error).toHaveBeenCalledWith('unplugin/webpack: multiple errors returned from resolveId hook: second resolveId error')
    }, 10_000)

    it('rspack', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(runRspack({
        entry: path.resolve(__dirname, 'test-src/entry.js'),
        plugins: [
          createMessagePlugin().rspack(),
        ],
      })).rejects.toThrow(/first resolveId error/)

      expect(warn).toHaveBeenCalledWith('unplugin/rspack: warning from resolveId hook: resolveId warning')
      expect(error).toHaveBeenCalledWith('unplugin/rspack: multiple errors returned from resolveId hook: second resolveId error')
    }, 10_000)
  })
})
