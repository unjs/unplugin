import type { OnLoadOptions, OnLoadResult, PluginBuild } from 'esbuild'
import type { SourceMap } from 'rollup'
import type {
  EsbuildPlugin,
  UnpluginContextMeta,
  UnpluginFactory,
  UnpluginInstance,
  UnpluginOptions,
} from '../types'
import fs from 'node:fs'
import path from 'node:path'
import { version as unpluginVersion } from '../../package.json'
import { normalizeObjectHook } from '../utils/filter'
import { toArray } from '../utils/general'
import {
  createBuildContext,
  createPluginContext,
  guessLoader,
  processCodeWithSourceMap,
  unwrapLoader,
} from './utils'

export interface OnTransformOptions {
  filter: RegExp
  namespace?: string
}

export interface OnTransformArgs {
  getContents: () => Promise<string>
  path: string
  namespace: string
  suffix: string
  pluginData: any
  with: Record<string, string>
}

type OnTransformCallback = (args: OnTransformArgs) =>
(OnLoadResult | null | undefined | Promise<OnLoadResult | null | undefined>)

export interface EsbuildPluginBuild extends PluginBuild {
  onTransform: (options: OnTransformOptions, callback: OnTransformCallback) => void
}

interface Loader {
  options?: OnLoadOptions
  onLoadCb?: Parameters<PluginBuild['onLoad']>[1]
  onTransformCb?: OnTransformCallback
  loader?: NonNullable<UnpluginOptions['esbuild']>['loader']
}

const GO_RE2_FLAGS_REGEX = /^[ims]*$/

// esbuild compiles native onLoad filters with Go's RE2 engine, which rejects
// JS-only syntax (lookarounds, backreferences, control escapes, and flags outside `ims`)
function isGoRe2Compatible(filter: RegExp): boolean {
  if (!GO_RE2_FLAGS_REGEX.test(filter.flags))
    return false
  const { source } = filter
  let inCharClass = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === '\\') {
      const next = source[i + 1]
      if (!inCharClass && next && (next === 'k' || next === 'c' || (next >= '1' && next <= '9')))
        return false
      i++
    }
    else if (inCharClass) {
      if (ch === ']')
        inCharClass = false
    }
    else if (ch === '[') {
      inCharClass = true
    }
    else if (ch === '(' && source[i + 1] === '?') {
      const marker = source[i + 2]
      if (marker === '=' || marker === '!')
        return false
      if (marker === '<' && (source[i + 3] === '=' || source[i + 3] === '!'))
        return false
    }
  }
  return true
}

function combineLoaderFilters(loaders: Loader[]): RegExp {
  let flags: string | undefined
  const sources = new Set<string>()
  for (const { options } of loaders) {
    const filter = options?.filter
    if (!filter || filter.source === '.*' || filter.source === '(?:)')
      return /.*/
    if (!isGoRe2Compatible(filter))
      return /.*/
    if (flags === undefined)
      flags = filter.flags
    else if (filter.flags !== flags)
      return /.*/
    sources.add(`(?:${filter.source})`)
  }
  try {
    return new RegExp(Array.from(sources).join('|'), flags)
  }
  catch {
    // Some JS engines reject valid unions (e.g. duplicate named capture groups before ES2025)
    return /.*/
  }
}

export function getEsbuildPlugin<UserOptions = Record<string, never>>(
  factory: UnpluginFactory<UserOptions>,
): UnpluginInstance<UserOptions>['esbuild'] {
  return (userOptions?: UserOptions): EsbuildPlugin => {
    const meta: UnpluginContextMeta = {
      framework: 'esbuild',
      versions: { unplugin: unpluginVersion }, // esbuild doesn't expose version to plugins
    }
    const plugins = toArray(factory(userOptions!, meta))

    const setupPlugins: EsbuildPlugin['setup'] = async (build) => {
      const setup = buildSetup()
      const loaders: Loader[] = []

      for (const plugin of plugins) {
        const loader: Loader = {
          loader: plugin.esbuild?.loader,
        }
        await setup(plugin)({
          ...build,
          onLoad(_options, callback) {
            loader.options = _options
            loader.onLoadCb = callback
          },
          onTransform(_options, callback) {
            loader.options ||= _options
            loader.onTransformCb = callback
          },
        } as EsbuildPluginBuild, build)

        // skip if no load & transform hooks
        if (loader.onLoadCb || loader.onTransformCb)
          loaders.push(loader)
      }

      if (loaders.length) {
        const deferredWarnings: NonNullable<OnLoadResult['warnings']> = []
        build.onEnd(() => {
          if (deferredWarnings.length) {
            return {
              warnings: deferredWarnings.splice(0),
            }
          }
        })

        build.onLoad(loaders.length === 1
          ? loaders[0].options!
          : {
              filter: combineLoaderFilters(loaders),
            }, async (args) => {
          function checkFilter(options: Loader['options']) {
            return loaders.length === 1 || !options?.filter || options.filter.test(args.path)
          }

          let result: OnLoadResult | null | undefined
          for (const { options, onLoadCb } of loaders) {
            if (!checkFilter(options))
              continue

            if (onLoadCb)
              result = await onLoadCb!(args)
            if (result?.contents != null)
              break
          }

          let { errors, warnings, watchFiles } = result ?? {}
          let fsContentsCache: string | undefined
          let fsContentsCached = false
          let fsContentsFromDisk = false
          let fallbackLoader: Loader['loader']
          let transformRan = false

          for (const { options, onTransformCb, loader } of loaders) {
            if (!checkFilter(options))
              continue

            if (onTransformCb) {
              const newArgs: OnTransformArgs = {
                ...result,
                ...args,
                async getContents() {
                  if (result?.contents != null)
                    return result.contents as string

                  if (fsContentsCached)
                    return fsContentsCache as string

                  // caution: 'utf8' assumes the input file is not in binary.
                  // if you want your plugin handle binary files, make sure to
                  // `plugin.load()` them first.
                  try {
                    fsContentsCache = await fs.promises.readFile(args.path, 'utf8')
                    fsContentsCached = true
                    fsContentsFromDisk = true
                    return fsContentsCache
                  }
                  catch (error) {
                    // esbuild resolves `package.json#browser` entries mapped to `false`
                    // to a path that does not exist on disk (the module is meant to be
                    // stubbed out as empty). Treat a missing file the same way esbuild
                    // itself treats these stubs instead of throwing.
                    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                      fsContentsCache = ''
                      fsContentsCached = true
                      return fsContentsCache
                    }
                    throw error
                  }
                },
              }

              const transformed = await onTransformCb(newArgs)
              if (transformed) {
                transformRan = true
                fallbackLoader = loader
              }
              if (transformed?.errors?.length) {
                errors = [
                  ...(errors ?? []),
                  ...transformed.errors,
                ]
              }
              if (transformed?.warnings?.length) {
                warnings = [
                  ...(warnings ?? []),
                  ...transformed.warnings,
                ]
              }
              if (transformed?.watchFiles?.length) {
                watchFiles = [
                  ...(watchFiles ?? []),
                  ...transformed.watchFiles,
                ]
              }
              if (transformed?.contents != null)
                result = transformed
            }
          }

          // esbuild only falls back to the file system in the `file` namespace,
          // so modules resolved into a plugin namespace need their original source.
          if (result?.contents == null && args.namespace !== 'file' && transformRan && fsContentsFromDisk) {
            result = {
              contents: fsContentsCache,
              loader: unwrapLoader(fallbackLoader ?? guessLoader, fsContentsCache!, args.path),
              resolveDir: path.dirname(args.path),
            }
          }

          if (result?.contents != null || errors?.length || watchFiles?.length) {
            return {
              ...result,
              errors,
              warnings,
              watchFiles,
            }
          }

          // esbuild stops at any onLoad result, even one containing only warnings.
          if (warnings?.length)
            deferredWarnings.push(...warnings)
        })
      }
    }

    return {
      name: (plugins.length === 1
        ? plugins[0].name
        : meta.esbuildHostName)
      ?? `unplugin-host:${plugins.map(p => p.name).join(':')}`,
      setup: setupPlugins,
    }
  }
}

function buildSetup() {
  return (plugin: UnpluginOptions) => {
    return (build: EsbuildPluginBuild, rawBuild: PluginBuild) => {
      const context = createBuildContext(rawBuild)
      const { onStart, onEnd, onResolve, onLoad, onTransform, initialOptions } = build

      const onResolveFilter = plugin.esbuild?.onResolveFilter ?? /.*/
      const onLoadFilter = plugin.esbuild?.onLoadFilter ?? /.*/
      const loader = plugin.esbuild?.loader ?? guessLoader

      plugin.esbuild?.config?.call(context, initialOptions)

      if (plugin.buildStart)
        onStart(() => plugin.buildStart!.call(context))

      if (plugin.buildEnd || plugin.writeBundle) {
        onEnd(async () => {
          if (plugin.buildEnd)
            await plugin.buildEnd.call(context)

          if (plugin.writeBundle)
            await plugin.writeBundle()
        })
      }

      if (plugin.resolveId) {
        const { handler, filter } = normalizeObjectHook('resolveId', plugin.resolveId)
        let externalList: string[] | undefined
        let externalLength = -1
        let externalSet: Set<string> | undefined
        onResolve({ filter: onResolveFilter }, async (args) => {
          const id = args.path
          const externals = initialOptions.external
          if (externals?.length) {
            if (externals !== externalList || externals.length !== externalLength) {
              externalList = externals
              externalLength = externals.length
              externalSet = new Set(externals)
            }
            if (externalSet!.has(id)) {
              // We don't want to call the `resolveId` hook for external modules,
              // since rollup doesn't do that and we want to
              // have consistent behaviour across bundlers
              return
            }
          }

          const isEntry = args.kind === 'entry-point'
          // We explicitly have this if statement here for consistency with
          // the integration of other bundlers.
          // Here, `args.importer` is just an empty string on entry files
          // whereas the equivalent on other bundlers is`undefined.`
          const importer = isEntry ? undefined : args.importer
          if (!filter(id, importer))
            return

          const { errors, warnings, mixedContext } = createPluginContext(context)

          const result = await handler.call(
            mixedContext,
            id,
            importer,
            { isEntry },
          )
          if (typeof result === 'string') {
            return {
              path: result,
              namespace: plugin.name,
              errors,
              warnings,
              watchFiles: mixedContext.getWatchFiles(),
            }
          }
          else if (typeof result === 'object' && result !== null) {
            return {
              path: result.id,
              external: result.external,
              namespace: plugin.name,
              errors,
              warnings,
              watchFiles: mixedContext.getWatchFiles(),
            }
          }
        })
      }

      if (plugin.load) {
        const { handler, filter } = normalizeObjectHook('load', plugin.load)
        onLoad({ filter: onLoadFilter }, async (args) => {
          const id = args.path + (args.suffix || '') // compat for #427

          if (plugin.loadInclude && !plugin.loadInclude(id))
            return
          if (!filter(id))
            return

          const { errors, warnings, mixedContext } = createPluginContext(context)

          let code: string | undefined
          let map: SourceMap | null | undefined

          const result = await handler.call(mixedContext, id)
          if (typeof result === 'string') {
            code = result
          }
          else if (typeof result === 'object' && result !== null) {
            code = result.code
            map = result.map as any
          }

          if (code === undefined)
            return null

          if (map && initialOptions.sourcemap)
            code = processCodeWithSourceMap(map, code)

          // because we use `namespace` to simulate virtual modules，
          // it is required to forward `resolveDir` for esbuild to find dependencies.
          const resolveDir = path.dirname(args.path)

          return {
            contents: code,
            errors,
            warnings,
            watchFiles: mixedContext.getWatchFiles(),
            loader: unwrapLoader(loader, code, args.path),
            resolveDir,
          }
        })
      }

      if (plugin.transform) {
        const { handler, filter, idFilter, codeFilter } = normalizeObjectHook('transform', plugin.transform)
        onTransform({ filter: onLoadFilter }, async (args) => {
          const id = args.path + (args.suffix || '')
          if (plugin.transformInclude && !plugin.transformInclude(id))
            return
          if (!idFilter(id))
            return
          const code = await args.getContents()
          if (codeFilter
            ? !codeFilter(code)
            : filter !== idFilter && !filter(id, code)) {
            return
          }

          const { mixedContext, errors, warnings } = createPluginContext(context)
          const result = await handler.call(mixedContext, code, id)
          const metadata = {
            errors,
            warnings,
            watchFiles: mixedContext.getWatchFiles(),
          }

          let contents: string | undefined
          if (typeof result === 'string') {
            contents = result
          }
          else if (typeof result === 'object' && result !== null && result.code != null) {
            if (result.map && initialOptions.sourcemap) {
              const map = typeof result.map === 'string'
                ? JSON.parse(result.map)
                : result.map as SourceMap
              contents = processCodeWithSourceMap(map, result.code)
            }
            else {
              contents = result.code
            }
          }

          if (contents == null)
            return metadata

          return {
            ...metadata,
            contents,
            loader: unwrapLoader(loader, contents, args.path),
            resolveDir: path.dirname(args.path),
          }
        })
      }

      if (plugin.esbuild?.setup)
        return plugin.esbuild.setup(rawBuild)
    }
  }
}
