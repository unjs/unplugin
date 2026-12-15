import type { StringFilter } from '../../../src/types'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { and, code, exclude, id, include, not, or, query } from 'unplugin/utils/filter'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { normalizeObjectHook } from '../../../src/utils/filter'

function idFilter(id: StringFilter) {
  return normalizeObjectHook('load', {
    handler: () => {},
    filter: { id },
  }).filter
}

describe('id filters', () => {
  // Glob metacharacters in the project path must not change what a relative pattern matches
  const originalCwd = process.cwd()
  let cwd: string

  beforeAll(() => {
    // realpath, because on macOS the tmpdir is a symlink and process.cwd() reports the target
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'unplugin (1) [id] {x}-')))
    process.chdir(cwd)
  })

  afterAll(() => {
    process.chdir(originalCwd)
    rmSync(cwd, { recursive: true, force: true })
  })

  it('resolves relative globs against a cwd with metacharacters', () => {
    const filter = idFilter('src/*.js')
    expect(filter(join(cwd, 'src/mod.js'))).toBe(true)
    expect(filter(join(cwd, 'src/nested/mod.js'))).toBe(false)
    expect(filter(join(cwd, 'other/mod.js'))).toBe(false)
  })

  it('resolves ./ relative globs the same way', () => {
    expect(idFilter('./src/*.js')(join(cwd, 'src/mod.js'))).toBe(true)
  })

  it('matches ** globs anywhere', () => {
    const filter = idFilter('**/mod.js')
    expect(filter(join(cwd, 'deep/er/mod.js'))).toBe(true)
    expect(filter('/elsewhere/mod.js')).toBe(true)
  })

  it('uses absolute globs as is', () => {
    const filter = idFilter('/elsewhere/src/*.js')
    expect(filter('/elsewhere/src/mod.js')).toBe(true)
    expect(filter(join(cwd, 'src/mod.js'))).toBe(false)
  })

  it('matches a global RegExp repeatedly', () => {
    const filter = idFilter(/\.js$/g)
    expect(filter('/a/mod.js')).toBe(true)
    expect(filter('/a/mod.js')).toBe(true)
  })

  it('lets exclude win over include and matches everything with an empty include', () => {
    const filter = normalizeObjectHook('load', {
      handler: () => {},
      filter: {
        id: {
          include: [/\.js$/],
          exclude: ['**/skip.js'],
        },
      },
    }).filter
    expect(filter('/a/mod.js')).toBe(true)
    expect(filter('/a/skip.js')).toBe(false)
    expect(filter('/a/mod.ts')).toBe(false)

    expect(idFilter({ include: [] })('/anything')).toBe(true)
  })

  it('normalizes backslashes once for Windows-style paths', () => {
    const filter = idFilter({
      include: [/\/src\/.*\.js$/],
      exclude: [/\/skip\.js$/],
    })
    expect(filter('C:\\repo\\src\\mod.js')).toBe(true)
    expect(filter('C:\\repo\\src\\skip.js')).toBe(false)
  })
})

describe('transform filter partial evaluation and codeFilter', () => {
  const noop = () => {}

  it('returns separate codeFilter for object transform filters', () => {
    const withCode = normalizeObjectHook('transform', {
      handler: noop,
      filter: { id: /\.js$/, code: 'MAGIC' },
    })
    expect(withCode.idFilter('/a/mod.js')).toBe(true)
    expect(withCode.idFilter('/a/mod.ts')).toBe(false)
    expect(withCode.codeFilter?.('const x = "MAGIC"')).toBe(true)
    expect(withCode.codeFilter?.('const x = 1')).toBe(false)

    const idOnly = normalizeObjectHook('transform', {
      handler: noop,
      filter: { id: /\.js$/ },
    })
    expect(idOnly.codeFilter).toBeUndefined()
    expect(idOnly.filter).toBe(idOnly.idFilter)
  })

  it('partially evaluates composable idFilter with 3-valued logic when code is present', () => {
    const andIdCode = normalizeObjectHook('transform', {
      handler: noop,
      filter: [
        include(and(id(/\.vue$/), code('MAGIC'))),
      ],
    })
    expect(andIdCode.idFilter('/a/app.js')).toBe(false)
    expect(andIdCode.idFilter('/a/app.vue')).toBe(true)

    const andCodeId = normalizeObjectHook('transform', {
      handler: noop,
      filter: [
        include(and(code('MAGIC'), id(/\.vue$/))),
      ],
    })
    expect(andCodeId.idFilter('/a/app.js')).toBe(false)
    expect(andCodeId.idFilter('/a/app.vue')).toBe(true)

    const excludeThenCode = normalizeObjectHook('transform', {
      handler: noop,
      filter: [
        exclude(id(/node_modules/)),
        include(code('MAGIC')),
      ],
    })
    expect(excludeThenCode.idFilter('/repo/node_modules/pkg/index.js')).toBe(false)
    expect(excludeThenCode.idFilter('/repo/src/index.js')).toBe(true)

    const excludeCodeThenId = normalizeObjectHook('transform', {
      handler: noop,
      filter: [
        exclude(code('SKIP')),
        include(id(/\.vue$/)),
      ],
    })
    expect(excludeCodeThenId.idFilter('/a/app.js')).toBe(false)
    expect(excludeCodeThenId.idFilter('/a/app.vue')).toBe(true)

    // Soundness: an unknown include before a definite exclude can still match when code matches
    const codeIncludeBeforeIdExclude = normalizeObjectHook('transform', {
      handler: noop,
      filter: [
        include(code('FORCE')),
        exclude(id(/\.js$/)),
      ],
    })
    expect(codeIncludeBeforeIdExclude.idFilter('/a/app.js')).toBe(true)

    // Soundness: `or(id, code)` can still match via `code` even when `id` is false
    const orIdCode = normalizeObjectHook('transform', {
      handler: noop,
      filter: [
        include(or(id(/\.vue$/), code('MAGIC'))),
      ],
    })
    expect(orIdCode.idFilter('/a/app.js')).toBe(true)

    // `and(id, not(code))` can still rule out non-matching ids
    const andIdNotCode = normalizeObjectHook('transform', {
      handler: noop,
      filter: [
        include(and(id(/\.vue$/), not(code('SKIP')))),
      ],
    })
    expect(andIdNotCode.idFilter('/a/app.js')).toBe(false)
    expect(andIdNotCode.idFilter('/a/app.vue')).toBe(true)
  })

  it('handles query expressions with and without a query string', () => {
    const hasRaw = normalizeObjectHook('load', {
      handler: noop,
      filter: [
        include(query('raw', true)),
      ],
    }).filter
    const noRaw = normalizeObjectHook('load', {
      handler: noop,
      filter: [
        include(query('raw', false)),
      ],
    }).filter
    const exactVal = normalizeObjectHook('load', {
      handler: noop,
      filter: [
        include(query('x', '1')),
      ],
    }).filter
    const emptyRegex = normalizeObjectHook('load', {
      handler: noop,
      filter: [
        include(query('x', /^$/)),
      ],
    }).filter

    expect(hasRaw('/a/mod.js')).toBe(false)
    expect(hasRaw('/a/mod.js?raw#hash')).toBe(true)
    expect(noRaw('/a/mod.js')).toBe(true)
    expect(noRaw('/a/mod.js?raw')).toBe(false)
    expect(exactVal('/a/mod.js')).toBe(false)
    expect(exactVal('/a/mod.js?x=1#frag')).toBe(true)
    expect(emptyRegex('/a/mod.js')).toBe(true)
    expect(emptyRegex('/a/mod.js?x=1')).toBe(false)
  })
})
