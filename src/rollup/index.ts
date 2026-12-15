import type { Hook, HookFnMap, RollupPlugin, UnpluginContextMeta, UnpluginFactory, UnpluginInstance, UnpluginOptions } from '../types'
import { version as unpluginVersion } from '../../package.json'
import { normalizeObjectHook } from '../utils/filter'
import { toArray } from '../utils/general'

export function getRollupPlugin<UserOptions = Record<string, never>, Nested extends boolean = boolean>(
  factory: UnpluginFactory<UserOptions, Nested>,
) {
  return ((userOptions?: UserOptions) => {
    const meta: UnpluginContextMeta = {
      framework: 'rollup',
      versions: { unplugin: unpluginVersion }, // Will be populated in buildStart hook
    }
    const rawPlugins = toArray(factory(userOptions!, meta))
    const plugins = rawPlugins.map(plugin => toRollupPlugin(plugin, 'rollup', meta))
    return plugins.length === 1
      ? plugins[0]
      : plugins
  }) as UnpluginInstance<UserOptions, Nested>['rollup']
}

export function toRollupPlugin(
  plugin: UnpluginOptions,
  key: 'rollup' | 'rolldown' | 'vite' | 'unloader',
  meta: UnpluginContextMeta,
): RollupPlugin {
  const nativeFilter = key === 'rolldown'

  if (
    plugin.resolveId
    && (!nativeFilter && typeof plugin.resolveId === 'object' && plugin.resolveId.filter)
  ) {
    const resolveIdHook = plugin.resolveId
    const handler = resolveIdHook.handler
    let filter = Array.isArray(resolveIdHook.filter)
      ? normalizeObjectHook('resolveId', resolveIdHook).filter
      : undefined

    replaceHookHandler('resolveId', resolveIdHook, function (...args) {
      const [id, importer] = args
      const supportFilter = supportNativeFilter(this, key, resolveIdHook)
      if (!supportFilter) {
        filter ??= normalizeObjectHook('resolveId', resolveIdHook).filter
        if (!filter(id, importer))
          return
      }

      return handler.apply(this, args)
    })
  }

  if (plugin.load && (
    plugin.loadInclude
    || (!nativeFilter && typeof plugin.load === 'object' && plugin.load.filter))) {
    const loadHook = plugin.load
    const handler = typeof loadHook === 'function'
      ? loadHook
      : loadHook.handler
    const hasFilter = !nativeFilter && typeof loadHook === 'object' && !!loadHook.filter
    let filter = hasFilter && Array.isArray(loadHook.filter)
      ? normalizeObjectHook('load', loadHook).filter
      : undefined

    replaceHookHandler('load', loadHook, function (...args) {
      const [id] = args
      if (plugin.loadInclude && !plugin.loadInclude(id))
        return

      if (hasFilter && !supportNativeFilter(this, key, loadHook)) {
        filter ??= normalizeObjectHook('load', loadHook).filter
        if (!filter(id))
          return
      }

      return handler.apply(this, args)
    })
  }

  if (plugin.transform && (
    plugin.transformInclude
    || (!nativeFilter && typeof plugin.transform === 'object' && plugin.transform.filter))) {
    const transformHook = plugin.transform
    const handler = typeof transformHook === 'function'
      ? transformHook
      : transformHook.handler
    const hasFilter = !nativeFilter && typeof transformHook === 'object' && !!transformHook.filter
    let filter = hasFilter && Array.isArray(transformHook.filter)
      ? normalizeObjectHook('transform', transformHook).filter
      : undefined

    replaceHookHandler('transform', transformHook, function (...args) {
      const [code, id] = args
      if (plugin.transformInclude && !plugin.transformInclude(id))
        return

      if (hasFilter && !supportNativeFilter(this, key, transformHook)) {
        filter ??= normalizeObjectHook('transform', transformHook).filter
        if (!filter(id, code))
          return
      }

      return handler.apply(this, args)
    })
  }

  if (plugin[key])
    Object.assign(plugin, plugin[key])

  const buildStartHook = plugin.buildStart as Hook<HookFnMap['buildStart'], any> | undefined
  const buildStartHandler = typeof buildStartHook === 'object'
    ? buildStartHook?.handler
    : buildStartHook

  replaceHookHandler('buildStart', buildStartHook, function (...args) {
    const versions: Partial<Record<string, string>> = { unplugin: unpluginVersion }

    // Vite's own version
    const viteVersion = (this as any)?.meta?.viteVersion
    if (viteVersion)
      versions.vite = viteVersion

    // Underlying bundler version (Rollup or Rolldown)
    const rollupVersion = (this as any)?.meta?.rollupVersion
    if (rollupVersion)
      versions.rollup = rollupVersion

    const rolldownVersion = (this as any)?.meta?.rolldownVersion
    if (rolldownVersion)
      versions.rolldown = rolldownVersion

    const unloaderVersion = (this as any)?.meta?.unloaderVersion
    if (unloaderVersion)
      versions.unloader = unloaderVersion

    meta.versions = versions
    return buildStartHandler?.apply(this, args)
  })

  return plugin as RollupPlugin

  function replaceHookHandler<K extends keyof HookFnMap>(
    name: K,
    hook: Hook<HookFnMap[K], any> | undefined,
    handler: HookFnMap[K],
  ) {
    if (typeof hook === 'object') {
      hook.handler = handler
    }
    else {
      plugin[name] = handler as any
    }
  }
}

const rollupNativeFilterSupport = new Map<string, boolean>()

function supportNativeFilter(context: any, framework: 'rollup' | 'rolldown' | 'vite' | 'unloader', hook: Hook<HookFnMap[keyof HookFnMap], any>) {
  // Only Rolldown evaluates composable filters; Vite's dev server would ignore them
  if (typeof hook === 'object' && Array.isArray(hook.filter))
    return framework === 'rolldown'

  if (framework === 'vite')
    return !!context?.meta?.viteVersion // since Vite v7

  if (framework === 'rolldown')
    return true // always supported

  const rollupVersion: string | undefined = context?.meta?.rollupVersion
  if (!rollupVersion)
    return false

  let supported = rollupNativeFilterSupport.get(rollupVersion)
  if (supported === undefined) {
    const [major, minor] = rollupVersion.split('.')
    // https://github.com/rollup/rollup/pull/5909#issuecomment-2798739729
    supported = Number(major) > 4 || (Number(major) === 4 && Number(minor) >= 40)
    rollupNativeFilterSupport.set(rollupVersion, supported)
  }
  return supported
}
