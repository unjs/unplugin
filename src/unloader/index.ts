import type { UnloaderPlugin, UnpluginContextMeta, UnpluginFactory, UnpluginInstance, UnpluginMessage } from '../types'
import { version as unpluginVersion } from '../../package.json'
import { toRollupPlugin } from '../rollup'
import { toArray } from '../utils/general'
import { parse } from '../utils/parse'

function defaultWarn(message: string | UnpluginMessage) {
  console.warn(typeof message === 'string'
    ? message
    : typeof message?.message === 'string'
      ? message.message
      : String(message))
}

function wrapUnloaderContext(ctx: Record<string, any> | undefined) {
  if (ctx?.warn && ctx?.parse)
    return ctx
  return {
    ...ctx,
    warn: ctx?.warn ?? defaultWarn,
    parse: ctx?.parse ?? parse,
  }
}

function wrapHookHandler(
  plugin: UnloaderPlugin,
  name: 'buildStart' | 'resolveId' | 'load' | 'transform',
  wrap: (handler: (...args: any[]) => any) => (...args: any[]) => any,
) {
  const hook = plugin[name]
  if (!hook)
    return
  if (typeof hook === 'function') {
    plugin[name] = wrap(hook) as any
  }
  else if (typeof hook === 'object' && typeof hook.handler === 'function') {
    plugin[name] = {
      ...hook,
      handler: wrap(hook.handler),
    } as any
  }
}

function wrapContextHandler(handler: (...args: any[]) => any) {
  return function (this: any, ...args: any[]) {
    return handler.apply(wrapUnloaderContext(this), args)
  }
}

export function getUnloaderPlugin<UserOptions = Record<string, never>, Nested extends boolean = boolean>(
  factory: UnpluginFactory<UserOptions, Nested>,
) {
  return ((userOptions?: UserOptions) => {
    const meta: UnpluginContextMeta = {
      framework: 'unloader',
      versions: { unplugin: unpluginVersion }, // Will be populated in buildStart hook
    }
    const rawPlugins = toArray(factory(userOptions!, meta))

    const plugins = rawPlugins.map((rawPlugin) => {
      const plugin = toRollupPlugin(rawPlugin, 'unloader', meta) as UnloaderPlugin

      for (const name of ['buildStart', 'load', 'transform'] as const)
        wrapHookHandler(plugin, name, wrapContextHandler)
      wrapHookHandler(plugin, 'resolveId', handler => function (this: any, id: string, importer: string | undefined, options?: any, ...rest: any[]) {
        const resolvedOptions = options?.isEntry === undefined
          ? { ...options, isEntry: importer === undefined }
          : options
        return handler.call(wrapUnloaderContext(this), id, importer, resolvedOptions, ...rest)
      })

      return plugin
    })

    return plugins.length === 1
      ? plugins[0]
      : plugins
  }) as UnpluginInstance<UserOptions, Nested>['unloader']
}
