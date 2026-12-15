import nodeModule, { createRequire } from 'node:module'
import path from 'node:path'
import { register } from 'unloader'
import { describe, expect, it } from 'vitest'
import { createUnplugin } from '../../../src/define'
import { onlyBun } from '../../utils'
import { build, runRspack, runWebpack, toArray } from '../utils'

const require = createRequire(import.meta.url)
const rollupVersion: string = require('rollup/package.json').version
const viteVersion: string = require('vite/package.json').version
const rolldownVersion: string = require('rolldown/package.json').version
const unloaderVersion: string = require('unloader/package.json').version
const esbuildVersion: string = require('esbuild/package.json').version
const webpackVersion: string = require('webpack/package.json').version
const rspackVersion: string = require('@rspack/core/package.json').version
const rsbuildVersion: string = require('@rsbuild/core/package.json').version

const rsbuildPath = path.dirname(require.resolve('@rsbuild/core/package.json'))
const rsbuildRspackVersion: string = require(require.resolve('@rspack/core/package.json', {
  paths: [rsbuildPath],
})).version

const entry = path.resolve(__dirname, '../filter/test-src/entry.js')
const runWithRegisterHooks = typeof (nodeModule as any).registerHooks === 'function'
  ? it
  : it.skip

describe('framework versions', () => {
  it('rollup sets versions.rollup', async () => {
    let hostVersion: string | undefined
    let versionsRollup: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin((_options, meta) => ({
      name: 'framework-versions-rollup',
      buildStart() {
        hostVersion = (this as any).meta?.rollupVersion
        versionsRollup = meta.versions.rollup
        allVersions = meta.versions
      },
    }))

    await build.rollup({
      input: entry,
      plugins: [
        plugin.rollup(),
      ],
    })

    expect(hostVersion).toBe(rollupVersion)
    expect(versionsRollup).toBe(rollupVersion)
    expect(allVersions).toMatchObject({
      rollup: rollupVersion,
      unplugin: expect.any(String),
    })
  })

  it('vite sets versions.vite and underlying bundler version', async () => {
    let hostVersion: string | undefined
    let versionsVite: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin((_options, meta) => ({
      name: 'framework-versions-vite',
      buildStart() {
        hostVersion = (this as any).meta?.viteVersion
        versionsVite = meta.versions.vite
        allVersions = meta.versions
      },
    }))

    await build.vite({
      clearScreen: false,
      plugins: [
        plugin.vite(),
      ],
      build: {
        lib: {
          entry,
          name: 'TestLib',
        },
        write: false,
      },
    })

    expect(hostVersion).toBe(viteVersion)
    expect(versionsVite).toBe(viteVersion)
    // Vite uses either Rollup or Rolldown as underlying bundler
    expect(allVersions?.vite).toBe(viteVersion)
    expect(allVersions?.rollup || allVersions?.rolldown).toBeDefined()
    expect(allVersions?.unplugin).toBeDefined()
  })

  it('rolldown sets versions.rolldown', async () => {
    let hostVersion: string | undefined
    let versionsRolldown: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin((_options, meta) => ({
      name: 'framework-versions-rolldown',
      buildStart() {
        hostVersion = (this as any).meta?.rolldownVersion
        versionsRolldown = meta.versions.rolldown
        allVersions = meta.versions
      },
    }))

    await build.rolldown({
      input: entry,
      plugins: [
        plugin.rolldown(),
      ],
    })

    expect(hostVersion).toBe(rolldownVersion)
    expect(versionsRolldown).toBe(rolldownVersion)
    expect(allVersions).toMatchObject({
      rolldown: rolldownVersion,
      unplugin: expect.any(String),
    })
  })

  runWithRegisterHooks('unloader sets versions.unloader', () => {
    let hostVersion: string | undefined
    let versionsUnloader: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin<undefined, false>((_options, meta) => ({
      name: 'framework-versions-unloader',
      buildStart() {
        hostVersion = (this as any).meta?.unloaderVersion
        versionsUnloader = meta.versions.unloader
        allVersions = meta.versions
      },
    }))

    const deactivate = register({
      plugins: [
        plugin.unloader(),
      ],
    })
    deactivate()

    expect(hostVersion).toBe(unloaderVersion)
    expect(versionsUnloader).toBe(unloaderVersion)
    expect(allVersions).toMatchObject({
      unloader: unloaderVersion,
      unplugin: expect.any(String),
    })
  })

  it('esbuild sets versions.esbuild', async () => {
    let versionsEsbuild: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin((_options, meta) => ({
      name: 'framework-versions-esbuild',
      buildStart() {
        versionsEsbuild = meta.versions.esbuild
        allVersions = meta.versions
      },
    }))

    await build.esbuild({
      entryPoints: [entry],
      bundle: true,
      write: false,
      plugins: [
        plugin.esbuild(),
      ],
    })

    expect(versionsEsbuild).toBe(esbuildVersion)
    expect(allVersions).toMatchObject({
      esbuild: esbuildVersion,
      unplugin: expect.any(String),
    })
  })

  it('webpack sets versions.webpack', async () => {
    let hostVersion: string | undefined
    let versionsWebpack: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin((_options, meta) => ({
      name: 'framework-versions-webpack',
      buildStart() {
        hostVersion = (this.getNativeBuildContext?.() as any)?.compiler?.webpack?.version
        versionsWebpack = meta.versions.webpack
        allVersions = meta.versions
      },
    }))

    await runWebpack({
      entry,
      plugins: [
        plugin.webpack(),
      ],
    })

    expect(hostVersion).toBe(webpackVersion)
    expect(versionsWebpack).toBe(webpackVersion)
    expect(allVersions).toMatchObject({
      webpack: webpackVersion,
      unplugin: expect.any(String),
    })
  }, 20_000)

  it('rspack sets versions.rspack', async () => {
    let hostVersion: string | undefined
    let versionsRspack: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin((_options, meta) => ({
      name: 'framework-versions-rspack',
      buildStart() {
        hostVersion = (this.getNativeBuildContext?.() as any)?.compiler?.rspack?.rspackVersion
        versionsRspack = meta.versions.rspack
        allVersions = meta.versions
      },
    }))

    await runRspack({
      entry,
      plugins: [
        plugin.rspack(),
      ],
    })

    expect(hostVersion).toBe(rspackVersion)
    expect(versionsRspack).toBe(rspackVersion)
    expect(allVersions).toMatchObject({
      rspack: rspackVersion,
      unplugin: expect.any(String),
    })
  }, 20_000)

  it('rsbuild sets versions.rsbuild and versions.rspack', async () => {
    let framework: string | undefined
    let versionsRsbuild: string | undefined
    let versionsRspack: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    let rsbuildSetupCalled = false
    const plugin = createUnplugin((_options, meta) => {
      framework = meta.framework
      return {
        name: 'framework-versions-rsbuild',
        buildStart() {
          versionsRsbuild = meta.versions.rsbuild
          versionsRspack = meta.versions.rspack
          allVersions = meta.versions
        },
        rsbuild: {
          setup() {
            rsbuildSetupCalled = true
          },
        },
      }
    })

    await build.rsbuild({
      config: {
        source: {
          entry: {
            main: entry,
          },
        },
        output: {
          distPath: {
            root: path.resolve(__dirname, '../../../temp/rsbuild-framework-version'),
            js: '',
          },
          filename: {
            js: '[name].js',
          },
          filenameHash: false,
        },
        plugins: [
          plugin.rsbuild(),
        ],
        tools: {
          htmlPlugin: false,
        },
      },
    })

    expect(framework).toBe('rsbuild')
    expect(rsbuildSetupCalled).toBe(true)
    expect(versionsRsbuild).toBe(rsbuildVersion)
    expect(versionsRspack).toBe(rsbuildRspackVersion)
    expect(allVersions).toMatchObject({
      rsbuild: rsbuildVersion,
      rspack: rsbuildRspackVersion,
      unplugin: expect.any(String),
    })
  }, 20_000)

  it('rsbuild does not call the rspack-specific hook', async () => {
    let buildStartCalled = false
    let rspackCalled = false
    const plugin = createUnplugin(() => ({
      name: 'rsbuild-with-rspack-hook',
      buildStart() {
        buildStartCalled = true
      },
      rspack() {
        rspackCalled = true
      },
    }))

    await build.rsbuild({
      config: {
        source: {
          entry: {
            main: entry,
          },
        },
        output: {
          distPath: {
            root: path.resolve(__dirname, '../../../temp/rsbuild-rspack-hook'),
            js: '',
          },
          filename: {
            js: '[name].js',
          },
          filenameHash: false,
        },
        plugins: [
          plugin.rsbuild(),
        ],
        tools: {
          htmlPlugin: false,
        },
      },
    })

    expect(buildStartCalled).toBe(true)
    expect(rspackCalled).toBe(false)
  }, 20_000)

  it('rsbuild respects apply for nested plugins', async () => {
    const setupCalls: string[] = []
    const buildStartCalls: string[] = []
    const plugin = createUnplugin<undefined, true>(() => [
      {
        name: 'rsbuild-nested-build',
        buildStart() {
          buildStartCalls.push('build')
        },
        rsbuild: {
          apply: 'build',
          setup() {
            setupCalls.push('build')
          },
        },
      },
      {
        name: 'rsbuild-nested-serve',
        buildStart() {
          buildStartCalls.push('serve')
        },
        rsbuild: {
          apply: 'serve',
          setup() {
            setupCalls.push('serve')
          },
        },
      },
    ])

    await build.rsbuild({
      config: {
        source: {
          entry: {
            main: entry,
          },
        },
        output: {
          distPath: {
            root: path.resolve(__dirname, '../../../temp/rsbuild-nested-apply'),
            js: '',
          },
          filename: {
            js: '[name].js',
          },
          filenameHash: false,
        },
        plugins: plugin.rsbuild(),
        tools: {
          htmlPlugin: false,
        },
      },
    })

    expect(setupCalls).toEqual(['build'])
    expect(buildStartCalls).toEqual(['build'])
  }, 20_000)

  it('rsbuild runs a single nested plugin', async () => {
    const buildStartCalls: string[] = []
    const plugin = createUnplugin<undefined, true>(() => [
      {
        name: 'rsbuild-single-nested',
        buildStart() {
          buildStartCalls.push('build')
        },
      },
    ])

    const rsbuildPlugin = plugin.rsbuild()
    expect(Array.isArray(rsbuildPlugin)).toBe(false)

    await build.rsbuild({
      config: {
        source: {
          entry: {
            main: entry,
          },
        },
        output: {
          distPath: {
            root: path.resolve(__dirname, '../../../temp/rsbuild-single-nested'),
            js: '',
          },
          filename: {
            js: '[name].js',
          },
          filenameHash: false,
        },
        plugins: toArray(rsbuildPlugin),
        tools: {
          htmlPlugin: false,
        },
      },
    })

    expect(buildStartCalls).toEqual(['build'])
  }, 20_000)

  onlyBun('bun sets versions.bun', async () => {
    let hostVersion: string | undefined
    let versionsBun: string | undefined
    let allVersions: Partial<Record<string, string>> | undefined
    const plugin = createUnplugin<undefined, false>((_options, meta) => ({
      name: 'framework-versions-bun',
      buildStart() {
        hostVersion = Bun.version
        versionsBun = meta.versions.bun
        allVersions = meta.versions
      },
    }))

    await build.bun({
      entrypoints: [entry],
      outdir: path.resolve(__dirname, '../filter/test-out/bun-framework-version'),
      plugins: [
        plugin.bun(),
      ],
    })

    expect(hostVersion).toBe(Bun.version)
    expect(versionsBun).toBe(Bun.version)
    expect(allVersions).toMatchObject({
      bun: Bun.version,
      unplugin: expect.any(String),
    })
  })
})
