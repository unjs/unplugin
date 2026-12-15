import type { FilterExpression, TopLevelFilterExpression } from '@rolldown/pluginutils'
import type {
  Hook,
  TransformHookFilter as HookFilter,
  LoadHookFilter,
  ResolveIdHookFilter,
  StringFilter,
  StringOrRegExp,
} from '../types'
import { resolve } from 'node:path'
import picomatch from 'picomatch'
import { toArray } from './general'

const BACKSLASH_REGEX = /\\/g
function normalize(path: string): string {
  return path.includes('\\')
    ? path.replace(BACKSLASH_REGEX, '/')
    : path
}

const ABSOLUTE_PATH_REGEX = /^(?:\/|(?:[A-Z]:)?[/\\|])/i
function isAbsolute(path: string): boolean {
  return ABSOLUTE_PATH_REGEX.test(path)
}

export type PluginFilter = (input: string) => boolean
export type ResolveIdFilter = (id: string, importer?: string) => boolean
export type TransformHookFilter = (id: string, code: string) => boolean

interface NormalizedStringFilter {
  include?: StringOrRegExp[]
  exclude?: StringOrRegExp[]
}

// A project path like `Copy (1)` or `[id]` must stay literal when it becomes the base of a glob
const GLOB_METACHARS_REGEX = /[\\^$*+?.()|[\]{}]/g

function getMatcherString(glob: string, cwd: string) {
  if (glob.startsWith('**') || isAbsolute(glob))
    return normalize(glob)

  const base = normalize(resolve(cwd)).replace(GLOB_METACHARS_REGEX, '\\$&')
  return `${base}/${normalize(glob).replace(/^\.\//, '')}`
}

function patternToIdFilter(pattern: StringOrRegExp): PluginFilter {
  if (pattern instanceof RegExp) {
    return (normalizedId: string) => {
      const result = pattern.test(normalizedId)
      pattern.lastIndex = 0
      return result
    }
  }
  const cwd = process.cwd()
  const glob = getMatcherString(pattern, cwd)
  return picomatch(glob, { dot: true })
}

function patternToCodeFilter(pattern: StringOrRegExp): PluginFilter {
  if (pattern instanceof RegExp) {
    return (code: string) => {
      const result = pattern.test(code)
      pattern.lastIndex = 0
      return result
    }
  }
  return (code: string) => code.includes(pattern)
}

function createFilter(
  exclude: PluginFilter[] | undefined,
  include: PluginFilter[] | undefined,
): PluginFilter | undefined {
  if (!exclude && !include) {
    return
  }

  return (input) => {
    if (exclude?.some(filter => filter(input))) {
      return false
    }
    if (include?.some(filter => filter(input))) {
      return true
    }
    return !(include && include.length > 0)
  }
}

function normalizeFilter(filter: StringFilter): NormalizedStringFilter {
  if (typeof filter === 'string' || filter instanceof RegExp) {
    return {
      include: [filter],
    }
  }
  if (Array.isArray(filter)) {
    return {
      include: filter,
    }
  }
  return {
    exclude: filter.exclude
      ? toArray(filter.exclude)
      : undefined,
    include: filter.include
      ? toArray(filter.include)
      : undefined,
  }
}

function createIdFilter(filter: StringFilter | undefined): PluginFilter | undefined {
  if (!filter)
    return
  const { exclude, include } = normalizeFilter(filter)
  const excludeFilter = exclude?.map(patternToIdFilter)
  const includeFilter = include?.map(patternToIdFilter)
  const matcher = createFilter(excludeFilter, includeFilter)
  return matcher
    ? id => matcher(normalize(id))
    : undefined
}

function createCodeFilter(filter: StringFilter | undefined): PluginFilter | undefined {
  if (!filter)
    return
  const { exclude, include } = normalizeFilter(filter)
  const excludeFilter = exclude?.map(patternToCodeFilter)
  const includeFilter = include?.map(patternToCodeFilter)
  return createFilter(excludeFilter, includeFilter)
}

function createFilterForId(filter: StringFilter | undefined): PluginFilter | undefined {
  const filterFunction = createIdFilter(filter)
  return filterFunction
    ? id => !!filterFunction(id)
    : undefined
}

function createFilterForTransform(
  idFilterFunction: PluginFilter | undefined,
  codeFilterFunction: PluginFilter | undefined,
): TransformHookFilter | undefined {
  if (!idFilterFunction && !codeFilterFunction)
    return
  if (!codeFilterFunction)
    return idFilterFunction
  if (!idFilterFunction)
    return (_id, code) => codeFilterFunction(code)
  return (id, code) => idFilterFunction(id) && codeFilterFunction(code)
}

interface FilterInput {
  id: string
  normalizedId: string
  code?: string | undefined
  importer?: string | undefined
  normalizedImporter?: string | undefined
  partial?: boolean | undefined
}
type TriBool = boolean | undefined
type CompiledExpression = (input: FilterInput) => TriBool
type CompiledFilter = (input: FilterInput) => boolean

const URL_POSTFIX_REGEX = /[?#].*$/

// Mirrors how Rolldown evaluates composable filters natively, which differs from
// `@rolldown/pluginutils`' `interpreter`: string ids are globs, regexes see `/` separators,
// and expressions whose input is unavailable in a hook don't match instead of throwing.
// When `input.partial` is true (`code` not yet read), `code` nodes return `undefined`
// (Kleene 3-valued unknown) so callers can skip reading files ruled out by `id` alone.
function compileExpression(expr: FilterExpression, hook: 'resolveId' | 'load' | 'transform'): CompiledExpression {
  switch (expr.kind) {
    case 'and': {
      const args = expr.args.map(arg => compileExpression(arg, hook))
      return (input) => {
        let result: TriBool = true
        for (const arg of args) {
          const value = arg(input)
          if (value === false)
            return false
          if (value === undefined)
            result = undefined
        }
        return result
      }
    }
    case 'or': {
      const args = expr.args.map(arg => compileExpression(arg, hook))
      return (input) => {
        let result: TriBool = false
        for (const arg of args) {
          const value = arg(input)
          if (value === true)
            return true
          if (value === undefined)
            result = undefined
        }
        return result
      }
    }
    case 'not': {
      const arg = compileExpression(expr.expr, hook)
      return (input) => {
        const value = arg(input)
        return value === undefined
          ? undefined
          : !value
      }
    }
    case 'id':
    case 'importerId': {
      if (expr.kind === 'importerId' && hook !== 'resolveId')
        throw new Error(`[unplugin] The \`importerId\` filter can only be used with the \`resolveId\` hook, but it was used with the \`${hook}\` hook.`)
      if (expr.kind === 'id' && hook === 'resolveId' && typeof expr.pattern === 'string')
        throw new Error('[unplugin] A string `id` filter is not supported for the `resolveId` hook, because its `id` is the import specifier rather than a resolved path. Use a RegExp instead.')
      const match = patternToIdFilter(expr.pattern)
      const { cleanUrl } = expr.params
      const key = expr.kind === 'id'
        ? 'normalizedId'
        : 'normalizedImporter'
      return (input) => {
        const value = input[key]
        return value !== undefined && match(cleanUrl
          ? value.replace(URL_POSTFIX_REGEX, '')
          : value)
      }
    }
    case 'code': {
      const match = patternToCodeFilter(expr.pattern)
      return (input) => {
        if (input.code === undefined) {
          return input.partial
            ? undefined
            : false
        }
        return match(input.code)
      }
    }
    case 'query': {
      const { key, pattern } = expr
      const noQueryResult = typeof pattern === 'boolean'
        ? !pattern
        : typeof pattern === 'string'
          ? false
          : (() => {
              const result = pattern.test('')
              pattern.lastIndex = 0
              return result
            })()
      return (input) => {
        const qIndex = input.id.indexOf('?')
        if (qIndex === -1)
          return noQueryResult
        const hashIndex = input.id.indexOf('#', qIndex + 1)
        const queryStr = hashIndex === -1
          ? input.id.slice(qIndex + 1)
          : input.id.slice(qIndex + 1, hashIndex)
        const params = new URLSearchParams(queryStr)
        if (typeof pattern === 'boolean')
          return params.has(key) === pattern
        const value = params.get(key)
        if (typeof pattern === 'string')
          return value === pattern
        const result = pattern.test(value ?? '')
        pattern.lastIndex = 0
        return result
      }
    }
    case 'moduleType':
      throw new Error('[unplugin] `moduleType` filter expressions are only supported by Rolldown.')
  }
}

function compileComposableFilter(exprs: TopLevelFilterExpression[], hook: 'resolveId' | 'load' | 'transform'): CompiledFilter {
  const compiled = exprs.map(expr => ({
    include: expr.kind === 'include',
    match: compileExpression(expr.expr, hook),
  }))
  const hasInclude = compiled.some(expr => expr.include)
  return (input) => {
    for (const { include, match } of compiled) {
      const matched = match(input)
      if (matched === true)
        return include
      if (matched === undefined && include)
        return true
    }
    return !hasInclude
  }
}

function hasCodeExpression(expr: TopLevelFilterExpression | FilterExpression): boolean {
  if ('args' in expr)
    return expr.args.some(hasCodeExpression)
  if ('expr' in expr)
    return hasCodeExpression(expr.expr)
  return expr.kind === 'code'
}

export function normalizeObjectHook<T extends (...args: any[]) => any>(
  name: 'resolveId',
  hook: Hook<T, ResolveIdHookFilter | TopLevelFilterExpression[]>,
): { handler: T, filter: ResolveIdFilter }
export function normalizeObjectHook<T extends (...args: any[]) => any>(
  name: 'load',
  hook: Hook<T, LoadHookFilter | TopLevelFilterExpression[]>,
): { handler: T, filter: PluginFilter }
export function normalizeObjectHook<T extends (...args: any[]) => any>(
  name: 'transform',
  hook: Hook<T, HookFilter | TopLevelFilterExpression[]>,
): { handler: T, filter: TransformHookFilter, idFilter: PluginFilter, codeFilter?: PluginFilter | undefined }
export function normalizeObjectHook<T extends (...args: any[]) => any>(
  name: 'resolveId' | 'load' | 'transform',
  hook: Hook<T, ResolveIdHookFilter | LoadHookFilter | HookFilter | TopLevelFilterExpression[]>,
): {
  handler: T
  filter: ResolveIdFilter | TransformHookFilter
  idFilter?: PluginFilter
  codeFilter?: PluginFilter | undefined
} {
  const matchAll = () => true
  if (typeof hook === 'function')
    return { handler: hook, filter: matchAll, idFilter: matchAll }

  const { handler, filter: hookFilter } = hook

  if (Array.isArray(hookFilter)) {
    const filter = compileComposableFilter(hookFilter, name)
    if (name !== 'transform') {
      return {
        handler,
        filter: (id: string, importer?: string) => filter({
          id,
          normalizedId: normalize(id),
          importer,
          normalizedImporter: importer === undefined
            ? undefined
            : normalize(importer),
        }),
      }
    }
    if (!hookFilter.some(hasCodeExpression)) {
      const idOnly: PluginFilter = id => filter({
        id,
        normalizedId: normalize(id),
      })
      return {
        handler,
        filter: idOnly,
        idFilter: idOnly,
      }
    }
    return {
      handler,
      filter: (id: string, code: string) => filter({
        id,
        normalizedId: normalize(id),
        code,
      }),
      idFilter: (id: string) => filter({
        id,
        normalizedId: normalize(id),
        partial: true,
      }),
    }
  }

  if (name === 'resolveId' || name === 'load')
    return { handler, filter: createFilterForId(hookFilter?.id) || matchAll }

  const transformFilter = hookFilter as HookFilter | undefined
  const idFilter = createIdFilter(transformFilter?.id)
  const codeFilter = createCodeFilter(transformFilter?.code)
  const resolvedIdFilter = idFilter || matchAll
  return {
    handler,
    filter: createFilterForTransform(idFilter, codeFilter) || resolvedIdFilter,
    // The id part alone, so callers can skip reading a module's code when the id already rules it out
    idFilter: resolvedIdFilter,
    codeFilter,
  }
}
