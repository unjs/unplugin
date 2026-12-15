import type { Compilation, Compiler, LoaderContext, sources } from 'webpack'
import type { UnpluginBuildContext, UnpluginContext, UnpluginMessage } from '../types'
import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { parse } from '../utils/parse'

interface ContextOptions {
  addWatchFile: (file: string) => void
  getWatchFiles: () => string[]
}

export function contextOptionsFromCompilation(compilation: Compilation): ContextOptions {
  return {
    addWatchFile(file) {
      (compilation.fileDependencies ?? compilation.compilationDependencies).add(file)
    },
    getWatchFiles() {
      return Array.from(compilation.fileDependencies ?? compilation.compilationDependencies)
    },
  }
}

const require = createRequire(import.meta.url)
export function getExternalModuleConstructor(compiler: Compiler): typeof import('webpack').ExternalModule {
  if (compiler.webpack?.ExternalModule)
    return compiler.webpack.ExternalModule

  // Webpack 5.0 has no compiler namespace; match its loaded package when several copies coexist.
  for (const module of Object.values(require.cache)) {
    try {
      const webpack = module?.exports as typeof import('webpack') | undefined
      const Compiler = webpack?.Compiler
      if (!webpack || typeof Compiler !== 'function')
        continue
      const prototype = Compiler.prototype
      if (prototype && Object.prototype.isPrototypeOf.call(prototype, compiler)) {
        const ExternalModule = webpack.ExternalModule
        if (typeof ExternalModule === 'function')
          return ExternalModule
      }
    }
    catch {
      // Unrelated CommonJS exports can expose throwing getters or proxies.
    }
  }

  const webpack = require('webpack') as typeof import('webpack')
  return webpack.ExternalModule
}

export function getSource(fileSource: string | Uint8Array): sources.RawSource {
  const webpack = require('webpack')
  return new webpack.sources.RawSource(
    typeof fileSource === 'string'
      ? fileSource
      : Buffer.from(fileSource),
  )
}

export function createBuildContext(options: ContextOptions, compiler: Compiler, compilation?: Compilation, loaderContext?: LoaderContext<{ unpluginName: string }>, inputSourceMap?: any): UnpluginBuildContext {
  return {
    parse,
    addWatchFile(id) {
      options.addWatchFile(resolve(process.cwd(), id))
    },
    emitFile(emittedFile) {
      const outFileName = emittedFile.fileName || emittedFile.name
      if (emittedFile.source && outFileName) {
        if (!compilation)
          throw new Error('unplugin/webpack: emitFile outside supported hooks  (buildStart, buildEnd, load, transform, watchChange)')
        compilation.emitAsset(
          outFileName,
          getSource(emittedFile.source),
        )
      }
    },
    getWatchFiles() {
      return options.getWatchFiles()
    },
    getNativeBuildContext() {
      return {
        framework: 'webpack',
        compiler,
        compilation,
        loaderContext,
        inputSourceMap,
      }
    },
  }
}

export function createContext(loader: LoaderContext<{ unpluginName: string }>): UnpluginContext {
  return {
    error: error => loader.emitError(normalizeMessage(error)),
    warn: message => loader.emitWarning(normalizeMessage(message)),
  }
}

export function normalizeMessage(error: string | UnpluginMessage): Error {
  const err = new Error(typeof error === 'string'
    ? error
    : error.message)
  if (typeof error === 'object') {
    err.stack = error.stack
    err.cause = error.meta
  }
  return err
}
