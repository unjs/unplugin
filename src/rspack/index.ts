import type { Compiler, RspackPluginInstance } from '@rspack/core'
import type {
  HookFnMap,
  ResolvedUnpluginOptions,
  UnpluginContext,
  UnpluginContextMeta,
  UnpluginFactory,
  UnpluginInstance,
  UnpluginOptions,
} from '../types'
import type { ResolveIdFilter } from '../utils/filter'
import fs from 'node:fs'
import { resolve } from 'node:path'
import { version as unpluginVersion } from '../../package.json'
import { normalizeObjectHook } from '../utils/filter'
import { toArray } from '../utils/general'
import { escapeRegExp } from '../utils/native-filter'
import { createCachedIdFilter, createLoadRule, createTransformRule, isLoadNarrowed, normalizeAbsolutePath, realContext } from '../utils/webpack-like'
import { createBuildContext, normalizeMessage } from './context'
import { decodeVirtualModuleId, encodeVirtualModuleId, FakeVirtualModulesPlugin, isVirtualModuleId } from './utils'

const TRANSFORM_LOADER = resolve(
  // eslint-disable-next-line node/no-unsupported-features/node-builtins
  import.meta.dirname,
  import.meta.dev
    ? '../../dist/rspack/loaders/transform.mjs'
    : 'rspack/loaders/transform.mjs',
)

const LOAD_LOADER = resolve(
  // eslint-disable-next-line node/no-unsupported-features/node-builtins
  import.meta.dirname,
  import.meta.dev
    ? '../../dist/rspack/loaders/load.mjs'
    : 'rspack/loaders/load.mjs',
)

function getRspackVersion(compiler: Compiler): string {
  return compiler.rspack.rspackVersion ?? compiler.rspack.version
}

export function getRspackPlugin<UserOptions = Record<string, never>>(
  factory: UnpluginFactory<UserOptions>,
): UnpluginInstance<UserOptions>['rspack'] {
  return (userOptions?: UserOptions): RspackPluginInstance => {
    return {
      apply(compiler) {
        const meta: UnpluginContextMeta = {
          framework: 'rspack',
          versions: {
            rspack: getRspackVersion(compiler),
            unplugin: unpluginVersion,
          },
          rspack: {
            compiler,
          },
        }
        const rawPlugins = toArray(factory(userOptions!, meta))
        applyRspackPlugins(compiler, rawPlugins, meta)
      },
    }
  }
}

export function getRspackPluginFromRaw(
  rawPlugins: UnpluginOptions[],
  meta: UnpluginContextMeta,
): RspackPluginInstance {
  return {
    apply(compiler) {
      applyRspackPlugins(compiler, rawPlugins, meta)
    },
  }
}

function applyRspackPlugins(
  compiler: Compiler,
  rawPlugins: UnpluginOptions[],
  meta: UnpluginContextMeta,
) {
  // We need the prefix of virtual modules to be an absolute path so rspack lets us load them (even if it's made up)
  // In the loader we strip the made up prefix path again
  const VIRTUAL_MODULE_PREFIX = resolve(realContext(compiler.options.context ?? process.cwd()), 'node_modules/.virtual', compiler.rspack.experiments.VirtualModulesPlugin
    ? ''
    : process.pid.toString())

  meta.versions = {
    ...meta.versions,
    rspack: getRspackVersion(compiler),
    unplugin: meta.versions.unplugin ?? unpluginVersion,
  }
  if (meta.framework === 'rspack')
    meta.rspack.compiler = compiler

  for (const rawPlugin of rawPlugins) {
    const plugin = Object.assign(
      {},
      rawPlugin,
      {
        __unpluginMeta: meta,
        __virtualModulePrefix: VIRTUAL_MODULE_PREFIX,
      },
    ) as ResolvedUnpluginOptions

    const externalModules = new Set<string>()

    // resolveId hook
    if (plugin.resolveId) {
      let cachedResolveId: { hook: NonNullable<ResolvedUnpluginOptions['resolveId']>, cwd: string, filter: ResolveIdFilter } | undefined
      // rspack >= 1.5.0: use native virtual modules plugin
      // rspack < 1.5.0: use fake virtual modules plugin
      const vfs = compiler.rspack.experiments.VirtualModulesPlugin
        ? new compiler.rspack.experiments.VirtualModulesPlugin()
        : new FakeVirtualModulesPlugin(plugin)
      vfs.apply(compiler)
      const vfsModules = new Map<string, Promise<unknown>>()
      plugin.__vfsModules = vfsModules
      plugin.__vfs = vfs as any

      compiler.hooks.compilation.tap(plugin.name, (compilation, { normalModuleFactory }) => {
        normalModuleFactory.hooks.resolve.tapPromise(plugin.name, async (resolveData) => {
          const id = normalizeAbsolutePath(resolveData.request)

          const requestContext = resolveData.contextInfo
          let importer = requestContext.issuer !== ''
            ? requestContext.issuer
            : undefined
          const isEntry = requestContext.issuer === ''

          if (importer?.startsWith(plugin.__virtualModulePrefix))
            importer = decodeURIComponent(importer.slice(plugin.__virtualModulePrefix.length))

          const hook = plugin.resolveId!
          const cwd = process.cwd()
          let handler: HookFnMap['resolveId']
          if (cachedResolveId?.hook === hook && cachedResolveId.cwd === cwd) {
            handler = typeof hook === 'function'
              ? hook
              : hook.handler
          }
          else {
            const normalized = normalizeObjectHook('resolveId', hook)
            handler = normalized.handler
            cachedResolveId = { hook, cwd, filter: normalized.filter }
          }
          const { filter } = cachedResolveId
          if (!filter(id, importer))
            return

          const context = createBuildContext(compiler, compilation)
          let error: Error | undefined
          const pluginContext: UnpluginContext = {
            error(msg) {
              if (error == null)
                error = normalizeMessage(msg)
              else
                console.error(`unplugin/rspack: multiple errors returned from resolveId hook: ${msg}`)
            },
            warn(msg) {
              console.warn(`unplugin/rspack: warning from resolveId hook: ${msg}`)
            },
          }

          const resolveIdResult = await handler.call!({
            ...context,
            ...pluginContext,
          }, id, importer, { isEntry })

          if (error != null)
            throw error
          if (resolveIdResult == null)
            return

          let resolved = typeof resolveIdResult === 'string'
            ? resolveIdResult
            : resolveIdResult.id

          const isExternal = typeof resolveIdResult === 'string'
            ? false
            : resolveIdResult.external === true
          if (isExternal)
            externalModules.add(resolved)

          let isVirtual = true
          try {
            // use the compiler's inputFileSystem if available, otherwise use the node:fs module
            (compiler.inputFileSystem?.statSync ?? fs.statSync)(resolved)
            isVirtual = false
          }
          catch {
            // already resolved virtual modules are not virtual themselves
            isVirtual = !isVirtualModuleId(resolved, plugin)
          }

          // If the resolved module does not exist,
          // we treat it as a virtual module
          if (isVirtual) {
            const encodedVirtualPath = encodeVirtualModuleId(resolved, plugin)

            if (!vfsModules.has(resolved)) {
              const fsPromise = Promise.resolve(vfs.writeModule(encodedVirtualPath, ''))
              vfsModules.set(resolved, fsPromise)
              await fsPromise
            }
            else {
              // Ensure that the module is written to the virtual file system
              // before we use it.
              await vfsModules.get(resolved)
            }

            resolved = encodedVirtualPath
          }

          resolveData.request = resolved
        })
      })
    }

    // load hook
    if (plugin.load) {
      const filter = createCachedIdFilter(() => plugin.load!)
      const virtualPrefixRegex = plugin.resolveId
        ? new RegExp(`^${escapeRegExp(plugin.__virtualModulePrefix)}[/\\\\]`)
        : undefined
      compiler.options.module.rules.unshift(createLoadRule({
        plugin,
        loadLoader: LOAD_LOADER,
        shouldLoad(id) {
          if (isVirtualModuleId(id, plugin))
            id = decodeVirtualModuleId(id, plugin)

          // load include filter
          if (plugin.loadInclude && !plugin.loadInclude(id))
            return false

          if (!filter(id))
            return false

          // Don't run load hook for external modules
          return !externalModules.has(id)
        },
        virtualPrefixRegex,
        virtualTypeCondition: virtualPrefixRegex,
        // A virtual module has no extension to infer its type from, so it is always
        // typed as JavaScript. A real file keeps the type rspack gives it, unless the
        // plugin narrowed `load` with `loadInclude` or an `include` filter: the hook is
        // then expected to turn matched files into JavaScript. Unfiltered and exclude-only
        // hooks also see files they ignore, such as `.json`.
        fallbackTypeRule: {
          include: id => isVirtualModuleId(id, plugin) || isLoadNarrowed(plugin),
          type: 'javascript/auto',
        },
      }))
    }

    // transform hook
    if (plugin.transform) {
      // Only the id filter applies here; the loader checks the code filter.
      const filter = createCachedIdFilter(() => plugin.transform!)
      const rspackMajor = Number.parseInt(getRspackVersion(compiler) ?? '', 10)
      compiler.options.module.rules.unshift(createTransformRule(
        plugin,
        TRANSFORM_LOADER,
        filter,
        { supportsCodeFilter: rspackMajor >= 2 },
      ))
    }

    if (meta.framework === 'rspack' && plugin.rspack)
      plugin.rspack(compiler)

    if (plugin.watchChange || plugin.buildStart) {
      compiler.hooks.make.tapPromise(plugin.name, async (compilation) => {
        const context = createBuildContext(compiler, compilation)
        if (plugin.watchChange && (compiler.modifiedFiles || compiler.removedFiles)) {
          const promises: Promise<void>[] = []
          if (compiler.modifiedFiles) {
            compiler.modifiedFiles.forEach(file =>
              promises.push(Promise.resolve(plugin.watchChange!.call(context, file, { event: 'update' }))),
            )
          }
          if (compiler.removedFiles) {
            compiler.removedFiles.forEach(file =>
              promises.push(Promise.resolve(plugin.watchChange!.call(context, file, { event: 'delete' }))),
            )
          }
          await Promise.all(promises)
        }

        if (plugin.buildStart)
          return await plugin.buildStart.call(context)
      })
    }

    if (plugin.buildEnd) {
      compiler.hooks.thisCompilation.tap(plugin.name, (compilation) => {
        compilation.hooks.processAssets.tapPromise({
          name: plugin.name,
          stage: compiler.rspack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL,
        }, async () => {
          await plugin.buildEnd!.call(createBuildContext(compiler, compilation))
        })
      })
    }

    if (plugin.writeBundle) {
      compiler.hooks.afterEmit.tapPromise(plugin.name, async () => {
        await plugin.writeBundle!()
      })
    }
  }
}
