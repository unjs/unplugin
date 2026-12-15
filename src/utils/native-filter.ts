import type { FilterExpression, TopLevelFilterExpression } from '@rolldown/pluginutils'
import type { RuleSetCondition } from '@rspack/core'
import type {
  Hook,
  LoadHookFilter,
  ResolveIdHookFilter,
  StringFilter,
  StringOrRegExp,
  TransformHookFilter,
} from '../types'
import picomatch from 'picomatch'
import { toArray } from './general'

export type NativeRegexDialect = 're2' | 'rust' | 'js'

const LINEAR_FLAGS_RE = /^[ims]*$/
const JS_SAFE_FLAGS_RE = /^[imsuv]*$/
const LINEAR_ALPHA_ESCAPES = 'dDwWsSbBtnrfv'
const LINEAR_CLASS_ALPHA_ESCAPES = 'dDwWsStnrfv'
const ABSOLUTE_PATH_REGEX = /^(?:\/|(?:[A-Z]:)?[/\\|])/i
const REGEXP_SPECIAL_CHARS = /[\\^$*+?.()|[\]{}/]/g
const HEX_PAIR_REGEX = /^[0-9a-f]{2}/i
const OPTIONAL_QUERY_SUFFIX_REGEX = /\(\?:\\\?[^()[\]]*\)\?\$$/
const MATCH_ALL_SOURCES = new Set([
  '',
  '(?:)',
  '.*',
  '.*?',
  '^.*$',
  '^.*?$',
  '^',
  '$',
  '[\\s\\S]*',
  '[\\s\\S]*?',
])

export function escapeRegExp(str: string): string {
  return str.replace(REGEXP_SPECIAL_CHARS, '\\$&')
}

interface RegexAnalysis {
  linear: boolean
  hasLookaround: boolean
  hasNull: boolean
  hasHexSlash: boolean
  hasLiteralBackslash: boolean
  hasQueryOrHash: boolean
}

function isLookaroundAt(source: string, i: number): boolean {
  if (source[i] !== '(' || source[i + 1] !== '?')
    return false
  const c = source[i + 2]
  return c === '=' || c === '!' || (c === '<' && (source[i + 3] === '=' || source[i + 3] === '!'))
}

/**
 * Single-pass regex syntax analyzer for RE2 / Rust `regex` compatibility
 * and soundness metadata (lookarounds, NUL bytes, path separators, query/hash tokens).
 */
function analyzeRegexSource(source: string, flags: string): RegexAnalysis {
  let linear = LINEAR_FLAGS_RE.test(flags)
  let hasLookaround = false
  let hasNull = false
  let hasHexSlash = false
  let hasLiteralBackslash = false
  let hasQueryOrHash = false

  // Ignore a trailing optional query suffix such as `(?:\?.*)?$` (from
  // `makeIdFiltersToMatchWithQuery`) when checking for required `?`/`#`.
  const optSuffix = OPTIONAL_QUERY_SUFFIX_REGEX.exec(source)
  const queryCheckEnd = optSuffix
    ? source.length - optSuffix[0].length
    : source.length

  let inClass = false
  let classStart = -1
  let classNegated = false
  let i = 0

  while (i < source.length) {
    const ch = source[i]
    if (ch === '\0')
      hasNull = true

    if (ch === '\\') {
      const next = source[i + 1]
      if (next === undefined) {
        linear = false
        break
      }
      if (next === '0') {
        linear = false
        hasNull = true
      }
      else if (next === '\\') {
        hasLiteralBackslash = true
      }
      else if (next === 'x') {
        const hex = HEX_PAIR_REGEX.exec(source.slice(i + 2))
        if (!hex) {
          linear = false
        }
        else {
          const code = Number.parseInt(hex[0], 16)
          if (code === 0)
            hasNull = true
          else if (code === 47)
            hasHexSlash = true
          else if ((code === 63 || code === 35) && !(inClass && classNegated) && i < queryCheckEnd)
            hasQueryOrHash = true
          i += 4
          continue
        }
      }
      else if (next === 'u') {
        linear = false
        const u4 = source.slice(i + 2, i + 6).toLowerCase()
        if (u4 === '002f')
          hasHexSlash = true
        else if (u4 === '0000')
          hasNull = true
      }
      else if (next === '?' || next === '#') {
        if (!(inClass && classNegated) && i < queryCheckEnd)
          hasQueryOrHash = true
      }
      else {
        const code = next.charCodeAt(0)
        const isDigit = code >= 48 && code <= 57
        const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
        const allowed = inClass
          ? LINEAR_CLASS_ALPHA_ESCAPES
          : LINEAR_ALPHA_ESCAPES
        if (isDigit || (isLetter && !allowed.includes(next)))
          linear = false
      }
      i += 2
      continue
    }

    if (inClass) {
      if (ch === ']') {
        // Empty `[]` or `[^]` is invalid in RE2 and Rust `regex`
        if (i === classStart || (classNegated && i === classStart + 1))
          linear = false
        inClass = false
      }
      else {
        // Rust `regex` treats unescaped `[`, `--`, `&&`, `~~` inside `[...]` as set syntax
        if (ch === '[' || (source[i + 1] === ch && (ch === '-' || ch === '&' || ch === '~')))
          linear = false
        if (!classNegated && (ch === '?' || ch === '#') && i < queryCheckEnd)
          hasQueryOrHash = true
        if (source[i + 1] === '-' && i + 2 < source.length && source[i + 2] !== ']' && ch.charCodeAt(0) === 0)
          hasNull = true
      }
      i++
      continue
    }

    if (ch === '[') {
      inClass = true
      classStart = i + 1
      classNegated = source[i + 1] === '^'
      i += classNegated ? 2 : 1
      continue
    }

    if (ch === '(' && source[i + 1] === '?') {
      if (isLookaroundAt(source, i))
        hasLookaround = true
      // Only non-capturing `(?:...)` is universally supported by JS, Go RE2, and Rust `regex`
      if (source[i + 2] !== ':')
        linear = false
    }
    else if (ch === '#' && i < queryCheckEnd) {
      hasQueryOrHash = true
    }
    else if (ch === '{') {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(i))
      if (match) {
        const min = Number.parseInt(match[1], 10)
        const max = match[2]
          ? Number.parseInt(match[2], 10)
          : min
        // Go RE2 rejects repeat counts > 1000
        if (min > 1000 || max > 1000)
          linear = false
        i += match[0].length
        continue
      }
    }

    i++
  }

  return {
    linear,
    hasLookaround,
    hasNull,
    hasHexSlash,
    hasLiteralBackslash,
    hasQueryOrHash,
  }
}

/**
 * Returns `true` if `re` can be safely executed by linear-time regex engines
 * (Go RE2 in esbuild and Rust `regex` in Farm): rejects backreferences,
 * lookarounds, named capture groups, incompatible flags (`y`, `d`, `v`, `g`, `u`),
 * and unsupported JS-specific escapes or character-class constructs.
 */
export function isLinearRegex(re: RegExp): boolean {
  return analyzeRegexSource(re.source, re.flags).linear
}

/**
 * Rewrites path separator `/` (serialized as `\/` in `RegExp.source`) to match
 * both `/` and `\` so native OS paths on Windows match filters written against
 * forward-slash normalized paths (matching `normalize()` in `src/utils/filter.ts`).
 */
function rewritePathSeparators(source: string, cleanUrlEndAnchor = false): string {
  let out = ''
  let inClass = false
  let classHasSlash = false
  let classHasBackslash = false
  let i = 0

  while (i < source.length) {
    const ch = source[i]

    if (inClass) {
      if (ch === ']') {
        if (classHasSlash && !classHasBackslash)
          out += '\\\\'
        out += ']'
        inClass = false
        i++
        continue
      }

      if (ch === '\\') {
        const next = source[i + 1]
        if (next === undefined) {
          out += ch
          break
        }
        if (next === '/') {
          classHasSlash = true
          out += '/'
        }
        else {
          if (next === '\\')
            classHasBackslash = true
          out += ch + next
        }
        i += 2
        continue
      }

      if (ch === '/')
        classHasSlash = true

      // Detect character range spanning ASCII 47 (`/`) such as `.-0`
      if (source[i + 1] === '-' && i + 2 < source.length && source[i + 2] !== ']') {
        const endChar = source[i + 2] === '\\'
          ? source[i + 3]
          : source[i + 2]
        if (endChar && ch.charCodeAt(0) <= 47 && endChar.charCodeAt(0) >= 47)
          classHasSlash = true
      }

      out += ch
      i++
      continue
    }

    if (ch === '\\') {
      const next = source[i + 1]
      if (next === undefined) {
        out += ch
        break
      }
      out += next === '/'
        ? '[/\\\\]'
        : ch + next
      i += 2
      continue
    }

    if (ch === '/') {
      out += '[/\\\\]'
      i++
      continue
    }

    if (ch === '$' && cleanUrlEndAnchor) {
      out += '(?:[?#]|$)'
      i++
      continue
    }

    if (ch === '[') {
      inClass = true
      classHasSlash = false
      classHasBackslash = false
      out += '['
      if (source[i + 1] === '^') {
        out += '^'
        i += 2
      }
      else {
        i++
      }
      continue
    }

    out += ch
    i++
  }

  return out
}

/**
 * Removes zero-width lookarounds (`(?=...)`, `(?!...)`, `(?<=...)`, `(?<!...)`)
 * from a positive regex, producing a mathematically sound superset `L' ⊇ L`.
 * MUST ONLY be used in positive (include) contexts and only when no backreferences exist.
 */
function stripZeroWidthLookarounds(source: string): string {
  let out = ''
  let inClass = false
  let i = 0

  while (i < source.length) {
    const ch = source[i]

    if (inClass) {
      if (ch === '\\' && i + 1 < source.length) {
        out += ch + source[i + 1]
        i += 2
        continue
      }
      if (ch === ']')
        inClass = false
      out += ch
      i++
      continue
    }

    if (ch === '\\' && i + 1 < source.length) {
      out += ch + source[i + 1]
      i += 2
      continue
    }

    if (ch === '[') {
      inClass = true
      out += ch
      i++
      continue
    }

    if (isLookaroundAt(source, i)) {
      // Skip until matching `)`
      let depth = 1
      let j = i + 2
      let subInClass = false
      while (j < source.length && depth > 0) {
        const c = source[j]
        if (subInClass) {
          if (c === '\\') {
            j += 2
            continue
          }
          if (c === ']')
            subInClass = false
          j++
          continue
        }
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === '[') {
          subInClass = true
        }
        else if (c === '(') {
          depth++
        }
        else if (c === ')') {
          depth--
        }
        j++
      }

      // Skip any quantifier attached directly to the zero-width assertion
      if (j < source.length) {
        const q = source[j]
        if (q === '?' || q === '*' || q === '+') {
          j++
          if (source[j] === '?')
            j++
        }
        else if (q === '{') {
          const m = /^\{\d+(?:,\d*)?\}\??/.exec(source.slice(j))
          if (m)
            j += m[0].length
        }
      }

      i = j
      continue
    }

    out += ch
    i++
  }

  // Simplify picomatch's `(?:(?:.)*?)` leftover from stripping dot-segment lookaheads
  return out.replace(/\(\?:(?:\(\?:\.\)|\.)\*\?\)/g, '.*?')
}

function isMatchAllSource(source: string): boolean {
  let s = source
  // Unwrap trivial outer non-capturing groups like `^(?:.*)$`
  while (s.startsWith('^(?:') && s.endsWith(')$'))
    s = `^${s.slice(4, -2)}$`
  return MATCH_ALL_SOURCES.has(s)
}

interface CompiledPattern {
  regex: RegExp
  exact: boolean
}

function compileRegexPattern(
  re: RegExp,
  options: { dialect: NativeRegexDialect, pathOnly: boolean, cleanUrl: boolean },
): CompiledPattern | undefined {
  // Sticky `y` anchors to index 0 and changes semantics under alternation
  if (re.flags.includes('y'))
    return undefined

  // `filter.ts` resets `lastIndex = 0` on every `.test()`, so `g` (and `d`) have no effect on matching
  const normalizedFlags = re.flags.replace(/[gd]/g, '')
  const flagsValid = options.dialect === 'js'
    ? JS_SAFE_FLAGS_RE.test(normalizedFlags)
    : LINEAR_FLAGS_RE.test(normalizedFlags)
  if (!flagsValid)
    return undefined

  const analysis = analyzeRegexSource(re.source, normalizedFlags)

  // Farm encodes `\0` -> `\\0` before Rust regex evaluation
  if (options.dialect === 'rust' && analysis.hasNull)
    return undefined

  // Hex/unicode slash escapes could fail to match `\` on Windows
  if (analysis.hasHexSlash)
    return undefined

  // In pathOnly engines (esbuild onLoad, Farm load/transform), native filters only see
  // the path without `?query` or `#fragment`, unless `cleanUrl` already stripped them.
  if (options.pathOnly && !options.cleanUrl && analysis.hasQueryOrHash)
    return undefined

  if (options.dialect !== 'js' && !analysis.linear)
    return undefined

  // For `cleanUrl: true` on a full-id engine (`pathOnly: false`), lookarounds could inspect
  // the `?query`/`#hash` suffix that `cleanUrl` strips; bail out conservatively.
  const needsCleanUrlAnchor = options.cleanUrl && !options.pathOnly
  if (needsCleanUrlAnchor && analysis.hasLookaround)
    return undefined

  const rewritten = rewritePathSeparators(re.source, needsCleanUrlAnchor)
  if (isMatchAllSource(rewritten))
    return undefined

  try {
    return {
      regex: new RegExp(rewritten, normalizedFlags),
      exact: !analysis.hasLiteralBackslash && !needsCleanUrlAnchor,
    }
  }
  catch {
    return undefined
  }
}

function compileGlobPattern(
  glob: string,
  options: { dialect: NativeRegexDialect, pathOnly: boolean, cleanUrl: boolean, allowSuperset: boolean },
): CompiledPattern | undefined {
  // Only compile absolute or `**`-prefixed globs natively; cwd-relative globs
  // depend on dynamic `process.cwd()` and fall back to the JS filter.
  if (!glob || (!glob.startsWith('**') && !ABSOLUTE_PATH_REGEX.test(glob)))
    return undefined

  const normalized = glob.includes('\\')
    ? glob.replace(/\\/g, '/')
    : glob

  // In pathOnly mode without cleanUrl, reject globs that may require `?query` or `#hash`
  // (e.g. `**/*.vue?*` or `**/*.js#frag`), while still allowing `makeIdFiltersToMatchWithQuery`'s `{?*,}`.
  if (options.pathOnly && !options.cleanUrl) {
    const withoutOptionalQueryBrace = normalized.replace(/\{\?\*,\}$/, '')
    if (withoutOptionalQueryBrace.includes('?') || withoutOptionalQueryBrace.includes('#'))
      return undefined
  }

  let re: RegExp
  try {
    re = picomatch.makeRe(normalized, { dot: true })
  }
  catch {
    return undefined
  }

  const needsLinear = options.dialect === 're2' || options.dialect === 'rust'
  let source = re.source
  let exact = true

  if (needsLinear) {
    if (!options.allowSuperset)
      return undefined
    source = stripZeroWidthLookarounds(source)
    exact = false
  }
  else if (options.allowSuperset) {
    // Prefer linear regexes for Rspack's fast Rust DFA `regex` engine when
    // stripping picomatch's dot-segment lookaheads produces a valid linear superset.
    const stripped = stripZeroWidthLookarounds(source)
    if (!isMatchAllSource(stripped) && analyzeRegexSource(stripped, re.flags).linear) {
      source = stripped
      exact = false
    }
  }

  const needsCleanUrlAnchor = options.cleanUrl && !options.pathOnly
  if (needsCleanUrlAnchor) {
    if (analyzeRegexSource(source, re.flags).hasLookaround)
      return undefined
    exact = false
  }

  const rewritten = rewritePathSeparators(source, needsCleanUrlAnchor)
  if (isMatchAllSource(rewritten))
    return undefined

  const analysis = analyzeRegexSource(rewritten, re.flags)
  if (needsLinear && !analysis.linear)
    return undefined
  if (options.dialect === 'rust' && analysis.hasNull)
    return undefined

  try {
    return {
      regex: new RegExp(rewritten, re.flags),
      exact,
    }
  }
  catch {
    return undefined
  }
}

function compileIdPattern(
  pattern: StringOrRegExp,
  options: { dialect: NativeRegexDialect, pathOnly: boolean, cleanUrl: boolean, allowSuperset: boolean },
): CompiledPattern | undefined {
  if (pattern instanceof RegExp)
    return compileRegexPattern(pattern, options)
  return compileGlobPattern(pattern, options)
}

/**
 * Returns `true` if `hook` is an object hook with a static (non-getter) `filter` property.
 * Getters are skipped so lazy filters (e.g. populated in `buildStart`) are never read eagerly.
 */
export function hasStaticFilter(hook: unknown): hook is { filter: NonNullable<unknown>, handler: (...args: any[]) => any } {
  if (typeof hook !== 'object' || hook === null)
    return false
  const desc = Object.getOwnPropertyDescriptor(hook, 'filter')
  if (!desc || desc.get !== undefined)
    return false
  return desc.value != null
}

/**
 * Combines multiple native `RegExp` filters via alternation (`|`).
 * Returns `undefined` if the list is empty, any entry is `undefined` (unfiltered),
 * or entries have incompatible flags.
 */
export function combineNativeRegexes(regexes: Array<RegExp | undefined>): RegExp | undefined {
  if (regexes.length === 0)
    return undefined

  let flags: string | undefined
  const sources = new Set<string>()

  for (const re of regexes) {
    if (!re || isMatchAllSource(re.source))
      return undefined
    if (re.flags.includes('g') || re.flags.includes('y'))
      return undefined
    if (flags === undefined)
      flags = re.flags
    else if (re.flags !== flags)
      return undefined
    sources.add(re.source)
  }

  if (sources.size === 1)
    return regexes[0]

  const combined = Array.from(sources, s => `(?:${s})`).join('|')
  try {
    return new RegExp(combined, flags)
  }
  catch {
    return undefined
  }
}

function queryRequiresQuestionMark(pattern: StringOrRegExp | boolean): boolean {
  if (typeof pattern === 'boolean')
    return pattern
  if (typeof pattern === 'string')
    return true
  const matchedEmpty = pattern.test('')
  pattern.lastIndex = 0
  return !matchedEmpty
}

/**
 * Extracts a list of sound `id`-superset regexes (implicitly OR'd) from a single
 * composable `FilterExpression`. Returns `undefined` when unconstrained (`TOP`).
 */
function extractComposableIdSuperset(
  expr: FilterExpression,
  hook: 'resolveId' | 'load' | 'transform',
  options: { dialect: NativeRegexDialect, pathOnly: boolean },
): RegExp[] | undefined {
  switch (expr.kind) {
    case 'id': {
      if (hook === 'resolveId' && typeof expr.pattern === 'string')
        return undefined
      const compiled = compileIdPattern(expr.pattern, {
        dialect: options.dialect,
        pathOnly: options.pathOnly,
        cleanUrl: Boolean(expr.params?.cleanUrl),
        allowSuperset: true,
      })
      return compiled
        ? [compiled.regex]
        : undefined
    }
    case 'query': {
      if (!options.pathOnly && queryRequiresQuestionMark(expr.pattern))
        return [/\?/]
      return undefined
    }
    case 'and': {
      // Any constrained conjunct is a sound superset of the conjunction.
      // Prefer an `id`-derived regex over a generic `/\?/` query guard.
      let best: RegExp[] | undefined
      for (const arg of expr.args) {
        const sub = extractComposableIdSuperset(arg, hook, options)
        if (!sub)
          continue
        if (!best || (best.length === 1 && best[0].source === '\\?'))
          best = sub
      }
      return best
    }
    case 'or': {
      if (expr.args.length === 0)
        return undefined
      const union: RegExp[] = []
      for (const arg of expr.args) {
        const sub = extractComposableIdSuperset(arg, hook, options)
        if (!sub)
          return undefined
        union.push(...sub)
      }
      return union
    }
    case 'not':
    case 'code':
    case 'importerId':
    case 'moduleType':
      return undefined
  }
}

function extractStringFilterParts(filter: StringFilter): {
  include?: StringOrRegExp[]
  exclude?: StringOrRegExp[]
} {
  if (typeof filter === 'string' || filter instanceof RegExp) {
    return {
      include: [filter],
    }
  }
  if (Array.isArray(filter))
    return { include: filter }
  return {
    include: filter.include
      ? toArray(filter.include)
      : undefined,
    exclude: filter.exclude
      ? toArray(filter.exclude)
      : undefined,
  }
}

function extractHookIdSupersetList(
  name: 'resolveId' | 'load' | 'transform',
  hook: Hook<any, ResolveIdHookFilter | LoadHookFilter | TransformHookFilter | TopLevelFilterExpression[]>,
  options: { dialect: NativeRegexDialect, pathOnly: boolean },
): RegExp[] | undefined {
  if (!hasStaticFilter(hook))
    return undefined

  const hookFilter = hook.filter as ResolveIdHookFilter | LoadHookFilter | TransformHookFilter | TopLevelFilterExpression[]

  if (Array.isArray(hookFilter)) {
    const includes = hookFilter.filter(expr => expr.kind === 'include')
    // Exclude-only or empty composable filters default to `true`, so cannot narrow a positive regex
    if (includes.length === 0)
      return undefined

    const union: RegExp[] = []
    for (const inc of includes) {
      const sub = extractComposableIdSuperset(inc.expr, name, options)
      if (!sub)
        return undefined
      union.push(...sub)
    }
    return union.length > 0
      ? union
      : undefined
  }

  const idFilter = hookFilter.id as StringFilter | undefined
  if (!idFilter)
    return undefined

  const { include: includes } = extractStringFilterParts(idFilter)
  if (!includes || includes.length === 0)
    return undefined

  const compiledList: RegExp[] = []
  for (const pattern of includes) {
    if (name === 'resolveId' && typeof pattern === 'string')
      return undefined
    const compiled = compileIdPattern(pattern, {
      dialect: options.dialect,
      pathOnly: options.pathOnly,
      cleanUrl: false,
      allowSuperset: true,
    })
    if (!compiled)
      return undefined
    compiledList.push(compiled.regex)
  }

  return compiledList
}

/**
 * Compiles a hook's static filter into a single sound native `RegExp` superset
 * for esbuild (`re2`) or Bun (`js`). Returns `undefined` when no sound narrowing
 * is possible (caller falls back to a match-all regex).
 */
export function compileHookNativeRegex(
  name: 'resolveId' | 'load' | 'transform',
  hook: Hook<any, any>,
  options: { dialect: 're2' | 'js', pathOnly: boolean },
): RegExp | undefined {
  const list = extractHookIdSupersetList(name, hook, options)
  return list
    ? combineNativeRegexes(list)
    : undefined
}

/**
 * Compiles a hook's static filter into Rust `regex` pattern strings (OR'd natively
 * by Farm). Returns `undefined` when no sound narrowing is possible (caller falls
 * back to `['.*']`).
 */
export function compileHookNativeRustPatterns(
  name: 'resolveId' | 'load' | 'transform',
  hook: Hook<any, any>,
  options: { pathOnly: boolean },
): string[] | undefined {
  const list = extractHookIdSupersetList(name, hook, {
    dialect: 'rust',
    pathOnly: options.pathOnly,
  })
  if (!list || list.length === 0)
    return undefined
  return Array.from(new Set(list.map(re => (re.flags
    ? `(?${re.flags})${re.source}`
    : re.source))))
}

// ---------------------------------------------------------------------------
// Rspack / Webpack RuleSetCondition compilation
// ---------------------------------------------------------------------------

export interface CompiledWebpackRuleFilter {
  /** Native RuleSetCondition matched against `resourcePath` */
  include?: RuleSetCondition
  /** Native RuleSetCondition excluded against `resourcePath` */
  exclude?: RuleSetCondition
  /** Native RuleSetCondition matched against `resourceQuery` */
  resourceQuery?: RuleSetCondition
  /**
   * True when every compiled path condition came from `cleanUrl: true` (or only
   * `resourceQuery` is constrained), so query/fragment cannot alter path matching.
   */
  cleanUrlOnly: boolean
  /**
   * True when the native condition is semantically identical to `idFilter`
   * (modulo query/fragment when `cleanUrlOnly` is false).
   */
  exact: boolean
  /** Optional sound `codeFilter` superset (`string | RegExp`) for Rspack 2+ */
  codeFilter?: string | RegExp
}

interface CompiledConditionNode {
  condition?: RuleSetCondition
  resourceQuery?: RuleSetCondition
  exact: boolean
  cleanUrlOnly: boolean
}

function combineConditionsOr(conditions: RuleSetCondition[]): RuleSetCondition {
  return conditions.length === 1
    ? conditions[0]
    : { or: conditions }
}

function combineConditionsAnd(conditions: RuleSetCondition[]): RuleSetCondition {
  return conditions.length === 1
    ? conditions[0]
    : { and: conditions }
}

function compileComposableWebpackExpr(
  expr: FilterExpression,
  requireExact: boolean,
): CompiledConditionNode | undefined {
  switch (expr.kind) {
    case 'id': {
      const cleanUrl = Boolean(expr.params?.cleanUrl)
      // In exact/negative contexts, preserve lookaheads (never over-approximate);
      // in positive contexts, prefer linear regexes for Rspack's fast Rust DFA engine.
      const compiled = compileIdPattern(expr.pattern, {
        dialect: 'js',
        pathOnly: cleanUrl,
        cleanUrl,
        allowSuperset: !requireExact,
      })
      if (!compiled)
        return undefined
      if (requireExact && !compiled.exact)
        return undefined
      return {
        condition: compiled.regex,
        exact: compiled.exact,
        cleanUrlOnly: cleanUrl,
      }
    }
    case 'query': {
      if (requireExact)
        return undefined
      if (queryRequiresQuestionMark(expr.pattern)) {
        return {
          resourceQuery: /./,
          exact: false,
          cleanUrlOnly: true,
        }
      }
      return undefined
    }
    case 'and': {
      const pathConds: RuleSetCondition[] = []
      const queryConds: RuleSetCondition[] = []
      let exact = true
      let cleanUrlOnly = true

      for (const arg of expr.args) {
        if (arg.kind === 'code') {
          if (requireExact)
            return undefined
          // `idFilter` partially evaluates `code` as unknown, so native id condition is a superset
          exact = false
          continue
        }
        const sub = compileComposableWebpackExpr(arg, requireExact)
        if (!sub) {
          if (requireExact)
            return undefined
          exact = false
          continue
        }
        if (sub.condition)
          pathConds.push(sub.condition)
        if (sub.resourceQuery)
          queryConds.push(sub.resourceQuery)
        if (!sub.exact)
          exact = false
        if (!sub.cleanUrlOnly)
          cleanUrlOnly = false
      }

      if (pathConds.length === 0 && queryConds.length === 0)
        return undefined

      return {
        condition: pathConds.length > 0
          ? combineConditionsAnd(pathConds)
          : undefined,
        resourceQuery: queryConds.length > 0
          ? combineConditionsAnd(queryConds)
          : undefined,
        exact,
        cleanUrlOnly,
      }
    }
    case 'or': {
      if (expr.args.length === 0)
        return undefined
      const pathConds: RuleSetCondition[] = []
      const queryConds: RuleSetCondition[] = []
      let exact = true
      let cleanUrlOnly = true

      for (const arg of expr.args) {
        const sub = compileComposableWebpackExpr(arg, requireExact)
        if (!sub)
          return undefined
        // Mixing path-only and query-only branches in `or` cannot be split into separate rule fields
        if (sub.condition && sub.resourceQuery)
          return undefined
        if (sub.condition)
          pathConds.push(sub.condition)
        if (sub.resourceQuery)
          queryConds.push(sub.resourceQuery)
        if (!sub.exact)
          exact = false
        if (!sub.cleanUrlOnly)
          cleanUrlOnly = false
      }

      if (pathConds.length > 0 && queryConds.length > 0)
        return undefined

      return {
        condition: pathConds.length > 0
          ? combineConditionsOr(pathConds)
          : undefined,
        resourceQuery: queryConds.length > 0
          ? combineConditionsOr(queryConds)
          : undefined,
        exact,
        cleanUrlOnly,
      }
    }
    case 'not': {
      const inner = compileComposableWebpackExpr(expr.expr, true)
      if (!inner || !inner.exact || !inner.condition || inner.resourceQuery)
        return undefined
      return {
        condition: { not: inner.condition },
        exact: true,
        cleanUrlOnly: inner.cleanUrlOnly,
      }
    }
    case 'code':
    case 'importerId':
    case 'moduleType':
      return undefined
  }
}

function normalizeCodeRegex(re: RegExp): RegExp | undefined {
  if (re.flags.includes('y'))
    return undefined
  const flags = re.flags.replace(/[gd]/g, '')
  return flags === re.flags
    ? re
    : new RegExp(re.source, flags)
}

function combineCodePatterns(patterns: StringOrRegExp[]): string | RegExp | undefined {
  if (patterns.length === 0)
    return undefined
  if (patterns.length === 1) {
    const p = patterns[0]
    return p instanceof RegExp
      ? normalizeCodeRegex(p)
      : (p || undefined)
  }
  const regexes: RegExp[] = []
  for (const p of patterns) {
    if (p instanceof RegExp) {
      const normalized = normalizeCodeRegex(p)
      if (!normalized)
        return undefined
      regexes.push(normalized)
    }
    else if (p) {
      regexes.push(new RegExp(escapeRegExp(p)))
    }
    else {
      return undefined
    }
  }
  return combineNativeRegexes(regexes)
}

function extractComposableCodeSuperset(expr: FilterExpression): StringOrRegExp[] | undefined {
  switch (expr.kind) {
    case 'code':
      return [expr.pattern]
    case 'and': {
      for (const arg of expr.args) {
        const sub = extractComposableCodeSuperset(arg)
        if (sub)
          return sub
      }
      return undefined
    }
    case 'or': {
      if (expr.args.length === 0)
        return undefined
      const union: StringOrRegExp[] = []
      for (const arg of expr.args) {
        const sub = extractComposableCodeSuperset(arg)
        if (!sub)
          return undefined
        union.push(...sub)
      }
      return union
    }
    default:
      return undefined
  }
}

function extractCodeFilter(
  hookFilter: TransformHookFilter | TopLevelFilterExpression[],
): string | RegExp | undefined {
  if (Array.isArray(hookFilter)) {
    const includes = hookFilter.filter(expr => expr.kind === 'include')
    if (includes.length === 0)
      return undefined
    const union: StringOrRegExp[] = []
    for (const inc of includes) {
      const sub = extractComposableCodeSuperset(inc.expr)
      if (!sub)
        return undefined
      union.push(...sub)
    }
    return combineCodePatterns(union)
  }

  const codeFilter = hookFilter.code
  if (!codeFilter)
    return undefined

  const { include } = extractStringFilterParts(codeFilter)
  return include
    ? combineCodePatterns(include)
    : undefined
}

/**
 * Compiles a static `load` or `transform` hook filter into native Rspack/Webpack
 * `RuleSetRule` conditions (`include`, `exclude`, `resourceQuery`, and optional
 * Rspack 2+ `codeFilter`). Returns `undefined` when no native narrowing applies.
 */
export function compileWebpackRuleFilter(
  name: 'load' | 'transform',
  hook: Hook<any, LoadHookFilter | TransformHookFilter | TopLevelFilterExpression[]>,
): CompiledWebpackRuleFilter | undefined {
  if (!hasStaticFilter(hook))
    return undefined

  const hookFilter = hook.filter as LoadHookFilter | TransformHookFilter | TopLevelFilterExpression[]
  const codeFilter = name === 'transform'
    ? extractCodeFilter(hookFilter)
    : undefined

  if (Array.isArray(hookFilter)) {
    if (hookFilter.length === 0)
      return undefined

    // Only `exclude(...)` entries before the first `include(...)` can be applied
    // globally as `rule.exclude` (first-match-wins semantics).
    const leadingExcludes: RuleSetCondition[] = []
    let seenInclude = false
    let exact = true
    let cleanUrlOnly = true
    const includePathConds: RuleSetCondition[] = []
    const includeQueryConds: RuleSetCondition[] = []
    let includeUnconstrained = false

    for (const top of hookFilter) {
      if (top.kind === 'exclude') {
        if (seenInclude) {
          // Exclude after an include cannot be hoisted to rule.exclude
          exact = false
          continue
        }
        const sub = compileComposableWebpackExpr(top.expr, true)
        if (sub?.exact && sub.condition && !sub.resourceQuery) {
          leadingExcludes.push(sub.condition)
          if (!sub.cleanUrlOnly)
            cleanUrlOnly = false
        }
        else {
          exact = false
        }
      }
      else {
        seenInclude = true
        if (includeUnconstrained)
          continue
        const sub = compileComposableWebpackExpr(top.expr, false)
        if (!sub) {
          includeUnconstrained = true
          exact = false
          continue
        }
        if (sub.condition)
          includePathConds.push(sub.condition)
        if (sub.resourceQuery)
          includeQueryConds.push(sub.resourceQuery)
        if (!sub.exact)
          exact = false
        if (!sub.cleanUrlOnly)
          cleanUrlOnly = false
      }
    }

    let include: RuleSetCondition | undefined
    let resourceQuery: RuleSetCondition | undefined
    if (seenInclude && !includeUnconstrained) {
      const includeCount = hookFilter.filter(e => e.kind === 'include').length
      if (includeCount === 1) {
        if (includePathConds.length === 1)
          include = includePathConds[0]
        if (includeQueryConds.length === 1)
          resourceQuery = includeQueryConds[0]
      }
      else if (includePathConds.length === includeCount) {
        include = combineConditionsOr(includePathConds)
        if (includeQueryConds.length > 0)
          exact = false
      }
      else if (includeQueryConds.length === includeCount) {
        resourceQuery = combineConditionsOr(includeQueryConds)
        if (includePathConds.length > 0)
          exact = false
      }
      else {
        exact = false
      }
    }

    const exclude = leadingExcludes.length > 0
      ? combineConditionsOr(leadingExcludes)
      : undefined

    if (!include && !exclude && !resourceQuery) {
      return codeFilter !== undefined
        ? { cleanUrlOnly: true, exact: false, codeFilter }
        : undefined
    }

    return {
      include,
      exclude,
      resourceQuery,
      cleanUrlOnly,
      exact,
      codeFilter,
    }
  }

  const idFilter = hookFilter.id
  if (!idFilter) {
    return codeFilter !== undefined
      ? { cleanUrlOnly: true, exact: true, codeFilter }
      : undefined
  }

  const { include: rawIncludes, exclude: rawExcludes } = extractStringFilterParts(idFilter)

  let exact = true
  let include: RuleSetCondition | undefined
  if (rawIncludes && rawIncludes.length > 0) {
    const conds: RuleSetCondition[] = []
    let allCompiled = true
    for (const p of rawIncludes) {
      // Allow fast linear superset for include globs (JS filter validates exactness when non-exact)
      const compiled = compileIdPattern(p, {
        dialect: 'js',
        pathOnly: false,
        cleanUrl: false,
        allowSuperset: true,
      })
      if (!compiled) {
        allCompiled = false
        break
      }
      if (!compiled.exact)
        exact = false
      conds.push(compiled.regex)
    }
    if (allCompiled && conds.length > 0)
      include = combineConditionsOr(conds)
    else
      exact = false
  }

  let exclude: RuleSetCondition | undefined
  if (rawExcludes && rawExcludes.length > 0) {
    const conds: RuleSetCondition[] = []
    for (const p of rawExcludes) {
      // Exclude MUST be exact (never over-approximate an exclude!)
      const compiled = compileIdPattern(p, {
        dialect: 'js',
        pathOnly: false,
        cleanUrl: false,
        allowSuperset: false,
      })
      if (compiled?.exact)
        conds.push(compiled.regex)
      else
        exact = false
    }
    if (conds.length > 0)
      exclude = combineConditionsOr(conds)
  }

  if (!include && !exclude) {
    return codeFilter !== undefined
      ? { cleanUrlOnly: true, exact: false, codeFilter }
      : undefined
  }

  return {
    include,
    exclude,
    cleanUrlOnly: false,
    exact,
    codeFilter,
  }
}
