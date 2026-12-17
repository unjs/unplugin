import type { CompilationContext as FarmCompilationContext, JsPlugin as FarmPlugin } from '@farmfe/core'
import type { TopLevelFilterExpression } from '@rolldown/pluginutils'
import type { RsbuildPlugin } from '@rsbuild/core'
import type { Compilation as RspackCompilation, Compiler as RspackCompiler, LoaderContext as RspackLoaderContext, RspackPluginInstance } from '@rspack/core'
import type { Loader as BunLoader, BunPlugin, PluginBuilder as BunPluginBuilder } from 'bun'
import type { BuildOptions, Plugin as EsbuildPlugin, Loader, PluginBuild } from 'esbuild'
import type { Plugin as RolldownPlugin } from 'rolldown'
import type { EmittedAsset, PluginContextMeta as RollupContextMeta, Plugin as RollupPlugin, SourceMapInput } from 'rollup'
import type { Plugin as UnloaderPlugin } from 'unloader'
import type { Plugin as VitePlugin } from 'vite'
import type { Compilation as WebpackCompilation, Compiler as WebpackCompiler, LoaderContext as WebpackLoaderContext, WebpackPluginInstance } from 'webpack'
import type VirtualModulesPlugin from 'webpack-virtual-modules'

export type {
  BunPlugin,
  EsbuildPlugin,
  RolldownPlugin,
  RollupPlugin,
  RsbuildPlugin,
  RspackCompiler,
  RspackPluginInstance,
  UnloaderPlugin,
  VitePlugin,
  WebpackCompiler,
  WebpackPluginInstance,
}

export type Thenable<T> = T | Promise<T>

/**
 * Null or whatever
 */
export type Nullable<T> = T | null | undefined

/**
 * Array, or not yet
 */
export type Arrayable<T> = T | Array<T>

export interface SourceMapCompact {
  file?: string | undefined
  mappings: string
  names: string[]
  sourceRoot?: string | undefined
  sources: string[]
  // In magic-string v0.27.0, `sourcesContent` becomes nullable, while rollup haven't catch up yet
  sourcesContent?: (string | null)[] | undefined
  version: number
}

export type TransformResult = string | { code: string, map?: SourceMapInput | SourceMapCompact | null | undefined } | null | undefined | void

export interface ExternalIdResult { id: string, external?: boolean | undefined }

export type NativeBuildContext
  = { framework: 'webpack', compiler: WebpackCompiler, compilation?: WebpackCompilation | undefined, loaderContext?: WebpackLoaderContext<{ unpluginName: string }> | undefined, inputSourceMap?: any }
    | { framework: 'esbuild', build: PluginBuild }
    | { framework: 'rspack', compiler: RspackCompiler, compilation: RspackCompilation, loaderContext?: RspackLoaderContext | undefined, inputSourceMap?: any }
    | { framework: 'farm', context: FarmCompilationContext }
    | { framework: 'bun', build: BunPluginBuilder }

export interface UnpluginBuildContext {
  fs: UnpluginFileSystem
  addWatchFile: (id: string) => void
  emitFile: (emittedFile: EmittedAsset) => void
  getWatchFiles: () => string[]
  parse: (input: string, options?: any) => any
  getNativeBuildContext?: (() => NativeBuildContext) | undefined
}

/** The file information available across supported bundlers. */
export interface UnpluginFileStats {
  isFile: () => boolean
  isDirectory: () => boolean
  isSymbolicLink: () => boolean
}

/** Filesystem access through the current bundler's input filesystem. */
export interface UnpluginFileSystem {
  readFile: {
    (path: string): Promise<Uint8Array>
    (path: string, encoding: 'utf8'): Promise<string>
  }
  stat: (path: string) => Promise<UnpluginFileStats>
  lstat: (path: string) => Promise<UnpluginFileStats>
}

export type StringOrRegExp = string | RegExp
export type FilterPattern = Arrayable<StringOrRegExp>
export type StringFilter
  = | FilterPattern
    | { include?: FilterPattern | undefined, exclude?: FilterPattern | undefined }

export interface ResolveIdHookFilter {
  id?: RegExp | undefined
}

export interface LoadHookFilter {
  id?: StringFilter | undefined
}

export interface TransformHookFilter extends LoadHookFilter {
  code?: StringFilter | undefined
}

export interface ObjectHook<T extends HookFnMap[keyof HookFnMap], F> {
  filter?: F | undefined
  handler: T
}
export type Hook<T extends HookFnMap[keyof HookFnMap], F> = T | ObjectHook<T, F>

export interface HookFnMap {
  // Build Hooks
  buildStart: (this: UnpluginBuildContext) => Thenable<void>
  buildEnd: (this: UnpluginBuildContext) => Thenable<void>
  watchChange: (this: UnpluginBuildContext, id: string, change: { event: 'create' | 'update' | 'delete' }) => void

  transform: (this: UnpluginBuildContext & UnpluginContext, code: string, id: string) => Thenable<TransformResult>
  load: (this: UnpluginBuildContext & UnpluginContext, id: string) => Thenable<TransformResult>
  resolveId: (
    this: UnpluginBuildContext & UnpluginContext,
    id: string,
    importer: string | undefined,
    options: { isEntry: boolean },
  ) => Thenable<string | ExternalIdResult | null | undefined>

  // Output Generation Hooks
  writeBundle: (this: void) => Thenable<void>
}

export interface UnpluginOptions {
  name: string
  enforce?: 'post' | 'pre' | undefined

  buildStart?: HookFnMap['buildStart'] | undefined
  buildEnd?: HookFnMap['buildEnd'] | undefined
  transform?: Hook<HookFnMap['transform'], TransformHookFilter | TopLevelFilterExpression[]> | undefined
  load?: Hook<HookFnMap['load'], LoadHookFilter | TopLevelFilterExpression[]> | undefined
  resolveId?: Hook<HookFnMap['resolveId'], ResolveIdHookFilter | TopLevelFilterExpression[]> | undefined
  writeBundle?: HookFnMap['writeBundle'] | undefined

  watchChange?: HookFnMap['watchChange'] | undefined

  /**
   * Custom predicate function to filter modules to be loaded.
   * When omitted, all modules will be included (might have potential perf impact on Webpack).
   *
   * @deprecated Use `load.filter` instead.
   */
  loadInclude?: ((id: string) => boolean | null | undefined) | undefined
  /**
   * Custom predicate function to filter modules to be transformed.
   * When omitted, all modules will be included (might have potential perf impact on Webpack).
   *
   * @deprecated Use `transform.filter` instead.
   */
  transformInclude?: ((id: string) => boolean | null | undefined) | undefined

  // framework specify extends
  rollup?: Partial<RollupPlugin> | undefined
  webpack?: ((compiler: WebpackCompiler) => void) | undefined
  rspack?: ((compiler: RspackCompiler) => void) | undefined
  rsbuild?: Partial<RsbuildPlugin> | undefined
  vite?: Partial<VitePlugin> | undefined
  unloader?: Partial<UnloaderPlugin> | undefined
  rolldown?: Partial<RolldownPlugin> | undefined
  esbuild?: {
    // using regexp in esbuild improves performance
    onResolveFilter?: RegExp | undefined
    onLoadFilter?: RegExp | undefined
    loader?: Loader | ((code: string, id: string) => Loader) | undefined
    setup?: ((build: PluginBuild) => void | Promise<void>) | undefined
    config?: ((options: BuildOptions) => void) | undefined
  } | undefined
  farm?: Partial<FarmPlugin> | undefined
  bun?: {
    loader?: BunLoader | ((code: string, id: string) => BunLoader) | undefined
    setup?: ((build: BunPluginBuilder) => void | Promise<void>) | undefined
  } | undefined
}

export interface ResolvedUnpluginOptions extends UnpluginOptions {
  // injected internal objects
  __vfs?: VirtualModulesPlugin | undefined
  __vfsModules?: Map<string, Promise<unknown>> | Set<string> | undefined
  __virtualModulePrefix: string
}

export type UnpluginFactory<UserOptions, Nested extends boolean = boolean> = (options: UserOptions, meta: UnpluginContextMeta) =>
Nested extends true
  ? Array<UnpluginOptions>
  : UnpluginOptions
export type UnpluginFactoryOutput<UserOptions, Return> = undefined extends UserOptions
  ? (options?: UserOptions | undefined) => Return
  : (options: UserOptions) => Return

export interface UnpluginInstance<UserOptions, Nested extends boolean = boolean> {
  rollup: UnpluginFactoryOutput<UserOptions, Nested extends true ? Array<RollupPlugin> : RollupPlugin>
  vite: UnpluginFactoryOutput<UserOptions, Nested extends true ? Array<VitePlugin> : VitePlugin>
  rolldown: UnpluginFactoryOutput<UserOptions, Nested extends true ? Array<RolldownPlugin> : RolldownPlugin>
  webpack: UnpluginFactoryOutput<UserOptions, WebpackPluginInstance>
  rspack: UnpluginFactoryOutput<UserOptions, RspackPluginInstance>
  rsbuild: UnpluginFactoryOutput<UserOptions, Nested extends true ? Array<RsbuildPlugin> : RsbuildPlugin>
  esbuild: UnpluginFactoryOutput<UserOptions, EsbuildPlugin>
  unloader: UnpluginFactoryOutput<UserOptions, Nested extends true ? Array<UnloaderPlugin> : UnloaderPlugin>
  farm: UnpluginFactoryOutput<UserOptions, FarmPlugin>
  bun: UnpluginFactoryOutput<UserOptions, BunPlugin>
  raw: UnpluginFactory<UserOptions, Nested>
}

export type SupportedFramework = 'rollup' | 'vite' | 'rolldown' | 'farm' | 'unloader' | 'webpack' | 'rspack' | 'rsbuild' | 'esbuild' | 'bun'

export type UnpluginContextMeta = Partial<RollupContextMeta> & {
  /**
   * Version information for frameworks.
   * Access the current framework version via: `meta.versions[meta.framework]`
   *
   * For Vite, includes both Vite's version and the underlying bundler (Rollup/Rolldown).
   * For Rollup-compatible frameworks (vite, rollup, rolldown, unloader),
   * versions are only available after the `buildStart` hook.
   *
   * The `unplugin` version is always available for all frameworks.
   */
  versions: Partial<Record<SupportedFramework | 'unplugin', string>>
} & ({
  framework: 'rollup' | 'vite' | 'rolldown' | 'farm' | 'unloader'
} | {
  framework: 'webpack'
  webpack: { compiler: WebpackCompiler }
} | {
  framework: 'esbuild'
  /** Set the host plugin name of esbuild when returning multiple plugins */
  esbuildHostName?: string | undefined
} | {
  framework: 'bun'
  /** Set the host plugin name of bun when returning multiple plugins */
  bunHostName?: string | undefined
} | {
  framework: 'rspack'
  rspack: { compiler: RspackCompiler }
} | {
  framework: 'rsbuild'
})

export interface UnpluginMessage {
  name?: string | undefined
  id?: string | undefined
  message: string
  stack?: string | undefined
  code?: string | undefined
  plugin?: string | undefined
  pluginCode?: unknown | undefined
  loc?: {
    column: number
    file?: string | undefined
    line: number
  } | undefined
  meta?: any
}

export interface UnpluginContext {
  error: (message: string | UnpluginMessage) => void
  warn: (message: string | UnpluginMessage) => void
}
