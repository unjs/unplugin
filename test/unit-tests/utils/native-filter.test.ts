import type { TopLevelFilterExpression } from '@rolldown/pluginutils'
import type { RuleSetCondition } from '@rspack/core'
import type { TransformHookFilter } from '../../../src/types'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createCompiler, resolveConfig } from '@farmfe/core'
import { build as esbuildBuild } from 'esbuild'
import { createUnplugin } from 'unplugin'
import { and, code, exclude, id, importerId, include, makeIdFiltersToMatchWithQuery, not, or, query } from 'unplugin/utils/filter'
import { describe, expect, it, vi } from 'vitest'
import { toFarmPlugin } from '../../../src/farm'
import { getRspackPlugin } from '../../../src/rspack'
import { normalizeObjectHook } from '../../../src/utils/filter'
import {
  combineNativeRegexes,
  compileHookNativeRegex,
  compileHookNativeRustPatterns,
  compileWebpackRuleFilter,
  hasStaticFilter,
  isLinearRegex,
} from '../../../src/utils/native-filter'
import { getWebpackPlugin } from '../../../src/webpack'
import { onlyBun } from '../../utils'
import { build, runRspack, runWebpack } from '../utils'

const noop = () => null
const dynamicRegex = (source: string) => new RegExp(source)

function evalRuleCondition(cond: RuleSetCondition | undefined, value: string): boolean {
  if (cond === undefined)
    return true
  if (typeof cond === 'string')
    return value.startsWith(cond)
  if (cond instanceof RegExp) {
    const res = cond.test(value)
    cond.lastIndex = 0
    return res
  }
  if (typeof cond === 'function')
    return cond(value)
  if (Array.isArray(cond))
    return cond.some(c => evalRuleCondition(c, value))
  if (cond.and && !cond.and.every(c => evalRuleCondition(c, value)))
    return false
  if (cond.or && !cond.or.some(c => evalRuleCondition(c, value)))
    return false
  if (cond.not && evalRuleCondition(cond.not, value))
    return false
  return true
}

function splitResource(fullId: string): { resourcePath: string, resourceQuery: string, resourceFragment: string } {
  const qIdx = fullId.indexOf('?')
  const hIdx = fullId.indexOf('#')
  if (qIdx === -1 && hIdx === -1)
    return { resourcePath: fullId, resourceQuery: '', resourceFragment: '' }
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
    return {
      resourcePath: fullId.slice(0, qIdx),
      resourceQuery: hIdx === -1
        ? fullId.slice(qIdx)
        : fullId.slice(qIdx, hIdx),
      resourceFragment: hIdx === -1
        ? ''
        : fullId.slice(hIdx),
    }
  }
  return {
    resourcePath: fullId.slice(0, hIdx),
    resourceQuery: '',
    resourceFragment: fullId.slice(hIdx),
  }
}

describe('isLinearRegex', () => {
  it('accepts standard linear regexes and flags i, m, s', () => {
    expect(isLinearRegex(/\.js$/)).toBe(true)
    expect(isLinearRegex(/\.tsx?$/i)).toBe(true)
    expect(isLinearRegex(/^virtual:/m)).toBe(true)
    expect(isLinearRegex(/foo.*bar/s)).toBe(true)
    expect(isLinearRegex(/\.vue$/im)).toBe(true)
    expect(isLinearRegex(/[/\\]src[/\\].*\.[cm]?[jt]sx?$/)).toBe(true)
    expect(isLinearRegex(/\bmod\.js$/)).toBe(true)
    expect(isLinearRegex(/(?:foo|bar)\x2Ejs$/)).toBe(true)
    expect(isLinearRegex(/a{1,100}/)).toBe(true)
  })

  it('rejects lookarounds, backreferences, named groups, and incompatible flags', () => {
    // Lookarounds
    expect(isLinearRegex(/(?=foo)foo\.js$/)).toBe(false)
    expect(isLinearRegex(/^(?!.*entry).*\.js$/)).toBe(false)
    expect(isLinearRegex(/(?<=src\/).*\.js$/)).toBe(false)
    expect(isLinearRegex(/(?<!node_modules\/).*\.js$/)).toBe(false)

    // Backreferences and named groups
    expect(isLinearRegex(/(a)\1\.js$/)).toBe(false)
    expect(isLinearRegex(/(?<ext>js|ts)$/)).toBe(false)
    expect(isLinearRegex(/(?<x>a)\k<x>/)).toBe(false)

    // Incompatible flags
    expect(isLinearRegex(/\.js$/g)).toBe(false)
    expect(isLinearRegex(/\.js$/y)).toBe(false)
    expect(isLinearRegex(/\.js$/d)).toBe(false)
    expect(isLinearRegex(/\.js$/v)).toBe(false)
    expect(isLinearRegex(/\.js$/u)).toBe(false)

    // JS-specific escapes, empty classes, Rust set ops, huge repeat counts
    expect(isLinearRegex(dynamicRegex('\\u0041\\.js$'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('\\cA\\.js$'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('\\0virtual:'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('[\\b]'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('[]'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('[^]'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('[!--~]'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('[a&&b]'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('[a~~b]'))).toBe(false)
    expect(isLinearRegex(dynamicRegex('[a[b]]'))).toBe(false)
    expect(isLinearRegex(/a{1001}/)).toBe(false)
  })
})

describe('hasStaticFilter & combineNativeRegexes', () => {
  it('skips getter filters without invoking the getter', () => {
    let reads = 0
    const hook = {
      get filter() {
        reads++
        return { id: /\.js$/ }
      },
      handler: noop,
    }
    expect(hasStaticFilter(hook)).toBe(false)
    expect(compileHookNativeRegex('transform', hook, { dialect: 're2', pathOnly: true })).toBeUndefined()
    expect(compileWebpackRuleFilter('transform', hook)).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('combines compatible regexes and returns undefined on unfiltered or mismatched flags', () => {
    const combined = combineNativeRegexes([/\.js$/, /\.ts$/])
    expect(combined).toBeDefined()
    expect(combined!.test('/a/b.js')).toBe(true)
    expect(combined!.test('/a/b.ts')).toBe(true)
    expect(combined!.test('/a/b.css')).toBe(false)

    expect(combineNativeRegexes([/\.js$/, undefined])).toBeUndefined()
    expect(combineNativeRegexes([/\.js$/, /.*/])).toBeUndefined()
    expect(combineNativeRegexes([/\.js$/, /\.ts$/i])).toBeUndefined()
    expect(combineNativeRegexes([])).toBeUndefined()
  })
})

describe('soundness matrix (zero false negatives)', () => {
  const corpus = [
    '/repo/src/mod.js',
    '/repo/src/entry.js',
    '/repo/src/nested/deep.ts',
    '/repo/src/nested/deep.tsx',
    '/repo/src/App.vue',
    '/repo/src/App.VUE',
    '/repo/src/.hidden.js',
    '/repo/src/[id].js',
    '/repo/src/msg#hash.js',
    '/repo/src/Copy (1)/file.js',
    '/repo/src/skip.js',
    '/repo/src/keep.js',
    '/repo/node_modules/pkg/index.js',
    'C:\\repo\\src\\mod.js',
    'C:\\repo\\src\\nested\\deep.ts',
    'C:\\repo\\src\\App.vue',
    'C:\\repo\\src\\.hidden.js',
    'C:\\repo\\node_modules\\pkg\\index.js',
    '/repo/src/mod.js?raw',
    '/repo/src/mod.js?x=1&raw#frag',
    '/repo/src/App.vue?vue&type=script',
    '/repo/src/data.txt?ext=.js',
    'C:\\repo\\src\\App.vue?vue&type=template',
    '/repo/src/mod.js#section',
    'virtual:foo',
    '\0virtual:bar',
    '/__virtual/1',
  ]

  const pathOnlySafeCorpus = corpus.filter(s => !s.includes('?') && !s.includes('#'))

  const filterMatrix: Array<[string, TransformHookFilter | TopLevelFilterExpression[]]> = [
    [
      'regex extension',
      { id: /\.js$/ },
    ],
    [
      'regex case-insensitive',
      { id: /\.vue$/i },
    ],
    [
      'regex multiline',
      { id: /^\/repo\/src\//m },
    ],
    [
      'regex dotAll',
      { id: /src\/.*vue$/s },
    ],
    [
      'regex global flag',
      { id: /\.js$/g },
    ],
    [
      'regex sticky flag',
      { id: /\.js$/y },
    ],
    [
      'regex with path separators',
      { id: /\/src\/.*\.js$/ },
    ],
    [
      'regex with lookahead',
      { id: /^(?!.*entry).*\.js$/ },
    ],
    [
      'regex with backreference',
      { id: /(src)\/.*\1.*\.js$/ },
    ],
    [
      'regex requiring query',
      { id: /\?raw$/ },
    ],
    [
      'regex makeIdFiltersToMatchWithQuery',
      {
        id: makeIdFiltersToMatchWithQuery(/\.ts$/),
      },
    ],
    [
      'regex with NUL escape',
      { id: /^\0virtual:/ },
    ],
    [
      'regex with hex NUL',
      {
        id: dynamicRegex('^\\x00virtual:'),
      },
    ],
    [
      'globstar extension',
      { id: '**/*.js' },
    ],
    [
      'globstar exact file',
      { id: '**/mod.js' },
    ],
    [
      'globstar braces',
      { id: '**/*.{ts,tsx}' },
    ],
    [
      'absolute glob',
      { id: '/repo/src/*.js' },
    ],
    [
      'glob with brackets',
      { id: '**/[id].js' },
    ],
    [
      'glob with negated extglob',
      { id: '**/!(skip).js' },
    ],
    [
      'glob makeIdFiltersToMatchWithQuery',
      {
        id: makeIdFiltersToMatchWithQuery('**/*.js'),
      },
    ],
    [
      'glob requiring suffix char',
      { id: '**/*.vue?*' },
    ],
    [
      'cwd-relative glob',
      { id: 'src/*.js' },
    ],
    [
      'negated glob',
      { id: '!**/mod.js' },
    ],
    [
      'object include + exclude',
      {
        id: {
          include: [/\.js$/, '**/*.ts'],
          exclude: [/node_modules/, '**/entry.js'],
        },
      },
    ],
    [
      'object exclude-only',
      {
        id: {
          exclude: [/node_modules/, '**/skip.js'],
        },
      },
    ],
    [
      'object empty include',
      {
        id: { include: [] },
      },
    ],
    [
      'object id + code',
      { id: /\.js$/, code: '42' },
    ],
    [
      'object code-only',
      { code: '42' },
    ],
    [
      'composable include id',
      [
        include(id(/\.js$/)),
      ],
    ],
    [
      'composable include id cleanUrl',
      [
        include(id(/\.vue$/, { cleanUrl: true })),
      ],
    ],
    [
      'composable glob cleanUrl',
      [
        include(id('**/*.vue', { cleanUrl: true })),
      ],
    ],
    [
      'composable exclude-only',
      [
        exclude(id(/node_modules/)),
      ],
    ],
    [
      'composable exclude then include and(id, code)',
      [
        exclude(id(/entry\.js$/)),
        include(and(id(/\.js$/), code('42'))),
      ],
    ],
    [
      'composable include or(id, id)',
      [
        include(or(id(/\.vue$/), id('**/*.ts'))),
      ],
    ],
    [
      'composable and(id, not(id))',
      [
        include(and(id(/\.js$/), not(id(/skip/)))),
      ],
    ],
    [
      'composable and(id cleanUrl, query)',
      [
        include(and(id(/\.vue$/, { cleanUrl: true }), query('type', 'script'))),
      ],
    ],
    [
      'composable query presence',
      [
        include(query('raw', true)),
      ],
    ],
    [
      'composable query absence',
      [
        include(query('raw', false)),
      ],
    ],
    [
      'composable first match wins',
      [
        include(id(/mod/)),
        exclude(id(/mod/)),
      ],
    ],
    [
      'composable include code before exclude id',
      [
        include(code('42')),
        exclude(id(/mod/)),
      ],
    ],
    [
      'composable or(id, code)',
      [
        include(or(id(/\.vue$/), code('42'))),
      ],
    ],
    [
      'composable mixed query and id includes',
      [
        include(query('raw', true)),
        include(id(/\.ts$/)),
      ],
    ],
  ]

  it.each(filterMatrix)('bun (js dialect): zero false negatives for %s', (_label, filter) => {
    const hook = { filter, handler: noop }
    const { idFilter } = normalizeObjectHook('transform', hook)
    const nativeRe = compileHookNativeRegex('transform', hook, { dialect: 'js', pathOnly: false })

    if (!nativeRe)
      return

    for (const candidate of corpus) {
      if (idFilter(candidate))
        expect(nativeRe.test(candidate), `false negative on ${JSON.stringify(candidate)} with ${nativeRe}`).toBe(true)
    }
  })

  it.each(filterMatrix)('esbuild (re2 dialect, pathOnly): valid linear regex & zero false negatives for %s', (_label, filter) => {
    const hook = { filter, handler: noop }
    const { idFilter } = normalizeObjectHook('transform', hook)
    const nativeRe = compileHookNativeRegex('transform', hook, { dialect: 're2', pathOnly: true })

    if (!nativeRe)
      return

    expect(isLinearRegex(nativeRe), `${nativeRe} must be linear for RE2`).toBe(true)

    for (const candidate of pathOnlySafeCorpus) {
      if (idFilter(candidate))
        expect(nativeRe.test(candidate), `false negative on ${JSON.stringify(candidate)} with ${nativeRe}`).toBe(true)
    }
  })

  it('esbuild/Farm pathOnly rejects patterns that require ?query or #hash', () => {
    for (const filter of [
      { id: /\?raw$/ },
      { id: /\.vue\?type=script/ },
      { id: '**/*.vue?*' },
      [
        include(query('raw', true)),
      ],
    ] as const) {
      const hook = { filter: filter as any, handler: noop }
      expect(compileHookNativeRegex('load', hook, { dialect: 're2', pathOnly: true })).toBeUndefined()
      expect(compileHookNativeRustPatterns('load', hook, { pathOnly: true })).toBeUndefined()
    }
  })

  it('farm (rust dialect): rejects NUL patterns and preserves zero false negatives', () => {
    expect(compileHookNativeRustPatterns('load', {
      filter: { id: /^\0virtual:/ },
      handler: noop,
    }, { pathOnly: true })).toBeUndefined()
    expect(compileHookNativeRustPatterns('load', {
      filter: {
        id: dynamicRegex('^\\x00virtual:'),
      },
      handler: noop,
    }, { pathOnly: true })).toBeUndefined()

    for (const [label, filter] of filterMatrix) {
      const hook = { filter, handler: noop }
      const { idFilter } = normalizeObjectHook('transform', hook)
      const patterns = compileHookNativeRustPatterns('transform', hook, { pathOnly: true })
      if (!patterns)
        continue

      const jsEquivalents = patterns.map((p) => {
        const m = /^\(\?([ims]+)\)(.*)$/.exec(p)
        const re = m
          ? new RegExp(m[2], m[1])
          : new RegExp(p)
        expect(isLinearRegex(re), `Farm pattern ${p} (${label}) must be linear`).toBe(true)
        return re
      })

      for (const candidate of pathOnlySafeCorpus) {
        if (idFilter(candidate)) {
          const matched = jsEquivalents.some(re => re.test(candidate))
          expect(matched, `Farm false negative on ${JSON.stringify(candidate)} for ${label}`).toBe(true)
        }
      }
    }
  })

  it.each(filterMatrix)('rspack / Webpack RuleSetCondition: zero false negatives across all paths, queries & fragments for %s', (_label, filter) => {
    const hook = { filter, handler: noop }
    const { idFilter } = normalizeObjectHook('transform', hook)
    const compiled = compileWebpackRuleFilter('transform', hook)

    if (!compiled)
      return

    for (const candidate of corpus) {
      const { resourcePath, resourceQuery, resourceFragment } = splitResource(candidate)
      const expected = idFilter(candidate)

      let nativeMatches: boolean
      if (compiled.cleanUrlOnly) {
        nativeMatches = evalRuleCondition(compiled.include, resourcePath)
          && (compiled.exclude
            ? !evalRuleCondition(compiled.exclude, resourcePath)
            : true)
          && evalRuleCondition(compiled.resourceQuery, resourceQuery)
      }
      else if (resourceQuery === '' && resourceFragment === '') {
        nativeMatches = evalRuleCondition(compiled.include, resourcePath)
          && (compiled.exclude
            ? !evalRuleCondition(compiled.exclude, resourcePath)
            : true)
      }
      else {
        // Non-empty query or fragment falls through to the `oneOf` JS fallback branch
        nativeMatches = expected
      }

      if (expected)
        expect(nativeMatches, `Rspack/Webpack false negative on ${JSON.stringify(candidate)}`).toBe(true)
      if (compiled.exact && (compiled.cleanUrlOnly || (resourceQuery === '' && resourceFragment === '')))
        expect(nativeMatches, `exact mismatch on ${JSON.stringify(candidate)}`).toBe(expected)
    }
  })

  it('compiles resolveId filters with importerId and query safely', () => {
    const hook = {
      filter: [
        include(and(id(/\.js$/), not(id(/not-expect/)), importerId(/entry\.js$/))),
      ],
      handler: noop,
    }
    const esbuildRe = compileHookNativeRegex('resolveId', hook, { dialect: 're2', pathOnly: false })
    expect(esbuildRe).toBeDefined()
    expect(esbuildRe!.test('./mod.js')).toBe(true)
    expect(esbuildRe!.test('./mod.css')).toBe(false)

    const farmPatterns = compileHookNativeRustPatterns('resolveId', hook, { pathOnly: false })
    expect(farmPatterns).toEqual(['\\.js$'])
  })

  it('does not compile cwd-relative globs natively', () => {
    const hook = {
      filter: { id: 'src/*.js' },
      handler: noop,
    }
    expect(compileHookNativeRegex('load', hook, { dialect: 're2', pathOnly: true })).toBeUndefined()
    expect(compileHookNativeRegex('load', hook, { dialect: 'js', pathOnly: false })).toBeUndefined()
    expect(compileHookNativeRustPatterns('load', hook, { pathOnly: true })).toBeUndefined()
    expect(compileWebpackRuleFilter('load', hook)).toBeUndefined()
  })
})

describe('bundler native filter wiring', () => {
  it('esbuild derives native onResolve and onLoad filters from hook filters and combines load + transform', async () => {
    const plugin = createUnplugin(() => ({
      name: 'esbuild-native',
      resolveId: {
        filter: { id: /^virtual:/ },
        handler: noop,
      },
      load: {
        filter: { id: '**/*.vue' },
        handler: noop,
      },
      transform: {
        filter: { id: /\.ts$/ },
        handler: noop,
      },
    }))

    let resolveFilter: RegExp | undefined
    let loadFilter: RegExp | undefined
    await plugin.esbuild().setup({
      initialOptions: {},
      onStart: vi.fn(),
      onEnd: vi.fn(),
      onResolve(opts: { filter: RegExp }) {
        resolveFilter = opts.filter
      },
      onLoad(opts: { filter: RegExp }) {
        loadFilter = opts.filter
      },
    } as any)

    expect(resolveFilter?.source).toBe('^virtual:')
    expect(loadFilter).toBeDefined()
    expect(loadFilter!.source).not.toBe('.*')
    expect(loadFilter!.test('/a/App.vue')).toBe(true)
    expect(loadFilter!.test('/a/mod.ts')).toBe(true)
    expect(loadFilter!.test('/a/mod.css')).toBe(false)
  })

  it('esbuild skips non-matching modules natively during a real build', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'unplugin-esbuild-native-')))
    try {
      writeFileSync(path.join(dir, 'entry.js'), 'import a from "./a.js"; import b from "./b.ts"; console.log(a, b)\n')
      writeFileSync(path.join(dir, 'a.js'), 'export default 1\n')
      writeFileSync(path.join(dir, 'b.ts'), 'export default 2\n')

      const transformed: string[] = []
      const plugin = createUnplugin(() => ({
        name: 'ts-only',
        transform: {
          filter: { id: '**/*.ts' },
          handler(src, fileId) {
            transformed.push(path.basename(fileId))
            return src.replace('2', '200')
          },
        },
      }))

      const result = await esbuildBuild({
        entryPoints: [
          path.join(dir, 'entry.js'),
        ],
        bundle: true,
        write: false,
        plugins: [
          plugin.esbuild(),
        ],
      })

      expect(transformed).toEqual(['b.ts'])
      expect(result.outputFiles[0].text).toContain('200')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  onlyBun('bun derives native onResolve and onLoad filters from hook filters', async () => {
    const plugin = createUnplugin(() => ({
      name: 'bun-native',
      resolveId: {
        filter: { id: /^virtual:/ },
        handler: noop,
      },
      transform: {
        filter: { id: /\.ts$/ },
        handler: noop,
      },
    }))

    let resolveFilter: RegExp | undefined
    let loadFilter: RegExp | undefined
    await plugin.bun().setup({
      config: {},
      onStart: vi.fn(),
      onEnd: vi.fn(),
      onResolve(opts: { filter: RegExp }) {
        resolveFilter = opts.filter
      },
      onLoad(opts: { filter: RegExp }) {
        loadFilter = opts.filter
      },
    } as any)

    expect(resolveFilter?.source).toBe('^virtual:')
    expect(loadFilter?.source).toBe('\\.ts$')
  })

  onlyBun('bun runs narrowed transform filter in a real build', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'unplugin-bun-native-')))
    try {
      writeFileSync(path.join(dir, 'entry.js'), 'import a from "./a.js"; import b from "./b.ts"; console.log(a, b)\n')
      writeFileSync(path.join(dir, 'a.js'), 'export default 1\n')
      writeFileSync(path.join(dir, 'b.ts'), 'export default 2\n')

      const seen: string[] = []
      const plugin = createUnplugin(() => ({
        name: 'bun-ts-only',
        transform: {
          filter: { id: '**/*.ts' },
          handler(src, fileId) {
            seen.push(path.basename(fileId))
            return src.replace('2', '200')
          },
        },
      }))

      await build.bun({
        entrypoints: [
          path.join(dir, 'entry.js'),
        ],
        outdir: path.join(dir, 'dist'),
        plugins: [
          plugin.bun(),
        ],
      })

      expect(seen).toEqual(['b.ts'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('farm compiles resolveId, load, and transform filters into Rust regex strings', async () => {
    const farmPlugin = toFarmPlugin({
      name: 'farm-native',
      resolveId: {
        filter: { id: /^virtual:/ },
        handler: noop,
      },
      load: {
        filter: { id: '**/*.vue' },
        handler: noop,
      },
      transform: {
        filter: {
          id: [/\.ts$/, /\.tsx$/i],
        },
        handler: noop,
      },
    })

    expect(farmPlugin.resolve?.filters.sources).toEqual(['^virtual:'])
    expect(farmPlugin.load?.filters.resolvedPaths).not.toEqual(['.*'])
    expect(farmPlugin.transform?.filters.resolvedPaths).toEqual(['\\.ts$', '(?i)\\.tsx$'])

    // Real Farm compilation with narrowed transform filter
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'unplugin-farm-native-')))
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'entry.js'), 'import a from "./a.js"; import b from "./b.ts"; console.log(a, b)\n')
      writeFileSync(path.join(dir, 'a.js'), 'export default 1\n')
      writeFileSync(path.join(dir, 'b.ts'), 'export default 2\n')

      const seen: string[] = []
      const plugin = createUnplugin(() => ({
        name: 'farm-ts-only',
        transform: {
          filter: { id: /\.ts$/ },
          handler(src, fileId) {
            seen.push(path.basename(fileId))
            return src.replace('2', '200')
          },
        },
      }))

      const config = await resolveConfig({
        root: dir,
        compilation: {
          input: {
            index: path.join(dir, 'entry.js'),
          },
          output: {
            path: path.join(dir, 'dist'),
          },
          persistentCache: false,
          progress: false,
        },
        plugins: [
          plugin.farm(),
        ],
      }, 'build', 'production')
      const compiler = await createCompiler(config)
      await compiler.compile()

      expect(seen).toEqual(['b.ts'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rspack & webpack emit static native rules (with Rspack 2 codeFilter) and handle queries accurately', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'unplugin-webpack-native-')))
    try {
      // Verify rule structure via mock compiler
      const rspackCompiler = {
        options: {
          context: dir,
          module: { rules: [] as any[] },
        },
        rspack: { rspackVersion: '2.3.7', experiments: {} },
        hooks: {},
      }
      getRspackPlugin(() => ({
        name: 'rspack-static',
        transform: {
          filter: {
            id: {
              include: [/\.js$/],
              exclude: [/skip/],
            },
            code: 'MAGIC',
          },
          handler: code => code,
        },
      }))({}).apply(rspackCompiler as any)

      const rspackRule = rspackCompiler.options.module.rules[0]
      expect(Array.isArray(rspackRule.oneOf)).toBe(true)
      expect(rspackRule.oneOf[0].test).toBeInstanceOf(RegExp)
      expect(rspackRule.oneOf[0].exclude).toBeInstanceOf(RegExp)
      expect(Array.isArray(rspackRule.oneOf[0].use)).toBe(true)
      expect(rspackRule.oneOf[0].use[0].codeFilter).toBe('MAGIC')

      const webpackCompiler = {
        options: {
          context: dir,
          module: { rules: [] as any[] },
        },
        webpack: { version: '5.100.0' },
        hooks: {},
      }
      getWebpackPlugin(() => ({
        name: 'webpack-static',
        transform: {
          filter: {
            id: {
              include: [/\.js$/],
              exclude: [/skip/],
            },
            code: 'MAGIC',
          },
          handler: code => code,
        },
      }))({}).apply(webpackCompiler as any)

      const webpackRule = webpackCompiler.options.module.rules[0]
      expect(Array.isArray(webpackRule.oneOf)).toBe(true)
      expect(webpackRule.oneOf[0].use[0].codeFilter).toBeUndefined()

      // Real build: verify `?ext=.js` on a `.txt` file and `?raw` on a `.js` file both behave 100% accurately
      writeFileSync(path.join(dir, 'entry.js'), [
        'import a from "./a.js"',
        'import b from "./a.js?raw"',
        'import c from "./data.txt?ext=.js"',
        'console.log(a, b, c)',
      ].join('\n'))
      writeFileSync(path.join(dir, 'a.js'), 'export default "MAGIC_A"\n')
      writeFileSync(path.join(dir, 'data.txt'), 'export default "MAGIC_TXT"\n')

      for (const name of ['rspack', 'webpack'] as const) {
        const seen: string[] = []
        const plugin = createUnplugin(() => ({
          name: `${name}-query-parity`,
          transform: {
            filter: { id: /\.js$/, code: 'MAGIC' },
            handler(src, fileId) {
              seen.push(path.basename(fileId))
              return src
            },
          },
        }))

        const shared = {
          mode: 'development' as const,
          context: dir,
          entry: path.join(dir, 'entry.js'),
          output: {
            path: path.join(dir, `dist-${name}`),
          },
        }
        if (name === 'rspack') {
          await runRspack({
            ...shared,
            plugins: [
              plugin.rspack(),
            ],
          })
        }
        else {
          await runWebpack({
            ...shared,
            plugins: [
              plugin.webpack(),
            ],
          })
        }

        // `a.js` matches `/\.js$/`, `data.txt?ext=.js` ends with `.js`, and `a.js?raw` does NOT end with `.js`
        expect(seen.sort()).toEqual(['a.js', 'data.txt?ext=.js'])
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
