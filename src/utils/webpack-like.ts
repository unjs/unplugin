import type { RuleSetCondition, RuleSetRule, RuleSetUseItem } from '@rspack/core'
import type { ResolvedUnpluginOptions, UnpluginOptions } from '../types'
import type { PluginFilter } from './filter'
import { realpathSync } from 'node:fs'
import { isAbsolute, normalize } from 'node:path'
import { normalizeObjectHook } from './filter'
import { compileWebpackRuleFilter } from './native-filter'

type IdFilteredHook = NonNullable<UnpluginOptions['load'] | UnpluginOptions['transform']>

export function createCachedIdFilter(getHook: () => IdFilteredHook): PluginFilter {
  let cached: { hook: IdFilteredHook, cwd: string, filter: PluginFilter } | undefined
  return (id) => {
    const hook = getHook()
    const cwd = process.cwd()
    // The id part of a transform filter is exactly what a load filter checks
    if (cached?.hook !== hook || cached.cwd !== cwd)
      cached = { hook, cwd, filter: normalizeObjectHook('transform', hook).idFilter }
    return cached.filter(id)
  }
}

/**
 * Whether the plugin narrowed its `load` hook to specific files with `loadInclude`
 * or a non-empty `include` filter. Unfiltered and exclude-only hooks match every
 * other module, including typed real files like `.json` that they ignore.
 */
export function isLoadNarrowed(plugin: ResolvedUnpluginOptions): boolean {
  if (plugin.loadInclude)
    return true
  const hook = plugin.load
  if (!hook || typeof hook === 'function')
    return false
  const filter = hook.filter
  if (!filter)
    return false
  if (Array.isArray(filter))
    return filter.some(expr => expr.kind === 'include')
  const id = filter.id
  if (!id)
    return false
  const include = typeof id === 'string' || id instanceof RegExp || Array.isArray(id)
    ? id
    : id.include
  return Array.isArray(include)
    ? include.length > 0
    : Boolean(include)
}

export function transformUse(
  data: { resource?: string, resourceQuery?: string, resourceFragment?: string },
  plugin: ResolvedUnpluginOptions,
  transformLoader: string,
  filter: PluginFilter,
): RuleSetUseItem[] {
  if (data.resource == null)
    return []

  const id = normalizeAbsolutePath(
    data.resource + (data.resourceQuery || '') + (data.resourceFragment || ''),
  )
  if (plugin.transformInclude && !plugin.transformInclude(id))
    return []

  if (!filter(id))
    return []

  return [
    {
      loader: transformLoader,
      options: { plugin, idFiltered: true },
      ident: plugin.name,
    },
  ]
}

function buildNativeRule(options: {
  enforce?: 'pre' | 'post'
  cleanUrlOnly: boolean
  test?: RuleSetCondition
  exclude?: RuleSetCondition
  resourceQuery?: RuleSetCondition
  primary: RuleSetRule
  fallback: RuleSetRule
}): RuleSetRule {
  const { enforce, cleanUrlOnly, test, exclude, resourceQuery, primary, fallback } = options
  const nativeConditions: Pick<RuleSetRule, 'test' | 'exclude' | 'resourceQuery'> = {}
  if (test)
    nativeConditions.test = test
  if (exclude)
    nativeConditions.exclude = exclude

  if (cleanUrlOnly) {
    if (resourceQuery)
      nativeConditions.resourceQuery = resourceQuery
    return {
      enforce,
      ...nativeConditions,
      ...primary,
    }
  }

  return {
    enforce,
    oneOf: [
      {
        resourceQuery: /^$/,
        resourceFragment: /^$/,
        ...nativeConditions,
        ...primary,
      },
      { resourceQuery: /./, ...fallback },
      { resourceFragment: /./, ...fallback },
    ],
  }
}

export function createTransformRule(
  plugin: ResolvedUnpluginOptions,
  transformLoader: string,
  filter: PluginFilter,
  options?: { supportsCodeFilter?: boolean },
): RuleSetRule {
  const compiled = !plugin.transformInclude && plugin.transform
    ? compileWebpackRuleFilter('transform', plugin.transform)
    : undefined
  const hasNativeId = Boolean(compiled && (compiled.include || compiled.exclude || compiled.resourceQuery))
  const codeFilter = options?.supportsCodeFilter
    ? compiled?.codeFilter
    : undefined

  if (!compiled || (!hasNativeId && codeFilter === undefined)) {
    return {
      enforce: plugin.enforce,
      use(data) {
        return transformUse(data, plugin, transformLoader, filter)
      },
    }
  }

  const staticUse: RuleSetUseItem[] = [
    {
      loader: transformLoader,
      options: { plugin, idFiltered: compiled.exact },
      ident: plugin.name,
      ...(codeFilter !== undefined
        ? { codeFilter }
        : {}),
    },
  ]

  const fallbackUse = (data: { resource?: string, resourceQuery?: string, resourceFragment?: string }) =>
    transformUse(data, plugin, transformLoader, filter)

  return buildNativeRule({
    enforce: plugin.enforce,
    cleanUrlOnly: compiled.cleanUrlOnly,
    test: compiled.include ?? (compiled.cleanUrlOnly && !compiled.exclude && !compiled.resourceQuery
      ? /./
      : undefined),
    exclude: compiled.exclude,
    resourceQuery: compiled.resourceQuery,
    primary: { use: staticUse },
    fallback: { use: fallbackUse },
  })
}

export function createLoadRule(options: {
  plugin: ResolvedUnpluginOptions
  loadLoader: string
  shouldLoad: (id: string) => boolean
  virtualPrefixRegex?: RegExp
  virtualTypeCondition?: RuleSetCondition
  fallbackTypeRule: RuleSetRule
}): RuleSetRule {
  const { plugin, loadLoader, shouldLoad, virtualPrefixRegex, virtualTypeCondition, fallbackTypeRule } = options
  const use: RuleSetUseItem[] = [
    {
      loader: loadLoader,
      options: { plugin },
    },
  ]

  const compiled = !plugin.loadInclude && plugin.load
    ? compileWebpackRuleFilter('load', plugin.load)
    : undefined

  if (!compiled || (!compiled.include && !compiled.exclude && !compiled.resourceQuery)) {
    return {
      enforce: plugin.enforce,
      include: shouldLoad,
      use,
      rules: [fallbackTypeRule],
    }
  }

  const narrowed = isLoadNarrowed(plugin)
  const hasVirtualOrExternal = Boolean(plugin.resolveId && virtualPrefixRegex)
  const test: RuleSetCondition | undefined = compiled.include && hasVirtualOrExternal
    ? {
        or: [compiled.include, virtualPrefixRegex!],
      }
    : compiled.include
  const exclude: RuleSetCondition | undefined = compiled.exclude && hasVirtualOrExternal
    ? {
        and: [
          compiled.exclude,
          { not: virtualPrefixRegex! },
        ],
      }
    : compiled.exclude

  const typePart: { type?: string, rules?: RuleSetRule[] } = narrowed
    ? { type: 'javascript/auto' }
    : hasVirtualOrExternal && virtualTypeCondition
      ? {
          rules: [
            { include: virtualTypeCondition, type: 'javascript/auto' },
          ],
        }
      : {}

  const matchedLeaf: RuleSetRule = { use, ...typePart }
  const jsFallbackLeaf: RuleSetRule = {
    rules: [
      { include: shouldLoad, use, ...typePart },
    ],
  }

  return buildNativeRule({
    enforce: plugin.enforce,
    cleanUrlOnly: compiled.cleanUrlOnly,
    test,
    exclude,
    resourceQuery: compiled.resourceQuery,
    primary: hasVirtualOrExternal || !compiled.exact
      ? jsFallbackLeaf
      : matchedLeaf,
    fallback: jsFallbackLeaf,
  })
}

/**
 * Normalizes a given path when it's absolute. Normalizing means returning a new path by converting
 * the input path to the native os format. This is useful in cases where we want to normalize
 * the `id` argument of a hook. Any absolute ids should be in the default format
 * of the operating system. Any relative imports or node_module imports should remain
 * untouched.
 *
 * @param path - Path to normalize.
 * @returns a new normalized path.
 */
export function normalizeAbsolutePath(path: string): string {
  if (isAbsolute(path))
    return normalize(path)
  else
    return path
}

/**
 * Returns the build context with its symlinks resolved, to build the virtual module prefix on.
 *
 * Webpack and Rspack resolve symlinks in module paths (`resolve.symlinks` is on by default), so
 * a virtual module path made from a context that goes through a link, such as any project under
 * macOS's `/var` or a linked project folder, resolves to a path where the virtual module was
 * never written, and the build fails with ENOENT.
 *
 * With no link left in the prefix, neither resolver rewrites a virtual path built on it.
 * `realpathSync` and not `realpathSync.native`: it resolves links and junctions only, and leaves
 * Windows short names and letter case as the context gave them. A context that does not exist
 * is returned as is.
 *
 * @param context - The `context` option of the compiler, or the current directory.
 * @returns the real path of the context.
 */
export function realContext(context: string): string {
  try {
    return realpathSync(context)
  }
  catch {
    return context
  }
}

/**
 * Webpack escapes special characters in a resource path, such as the `#` of `msg#hash.js`, by
 * prefixing them with an escape character. Rspack does the same with a different one.
 * Hooks should see the real path, so the escape characters have to be removed again.
 *
 * Only use this on resource paths, not on virtual module ids: those can legitimately
 * start with `\0`, like `\0virtual:foo` in the Rollup convention.
 *
 * @param path - Resource path of the loader context.
 * @param framework - Bundler that produced the path.
 * @returns the path without escape characters.
 */
export function unescapeResourcePath(path: string, framework: 'webpack' | 'rspack'): string {
  return framework === 'webpack'
    ? path.replace(/\0([\s\S])/g, '$1')
    : path.replace(/\u200B([\s\S])/g, '$1')
}
