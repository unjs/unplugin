import type { CompilationContext } from '@farmfe/core'
import type { UnpluginBuildContext, UnpluginContext, UnpluginMessage } from '../types'
import { Buffer } from 'node:buffer'
import { extname } from 'node:path'
import { nodeFileSystem } from '../utils/fs'
import { parse } from '../utils/parse'

export function createFarmContext(
  context: CompilationContext,
  currentResolveId?: string,
): UnpluginBuildContext {
  return {
    fs: nodeFileSystem,
    parse,

    addWatchFile(id: string) {
      context.addWatchFile(id, currentResolveId || id)
    },
    emitFile(emittedFile) {
      const outFileName = emittedFile.fileName || emittedFile.name
      if (emittedFile.source && outFileName) {
        context.emitFile({
          resolvedPath: outFileName,
          name: outFileName,
          content: [
            ...Buffer.from(emittedFile.source as any),
          ],
          resourceType: extname(outFileName),
        })
      }
    },
    getWatchFiles() {
      return context.getWatchFiles()
    },
    getNativeBuildContext() {
      return { framework: 'farm', context }
    },
  }
}

function normalizeMessage(message: string | UnpluginMessage): string {
  if (typeof message === 'string')
    return message
  if (typeof message?.message === 'string')
    return message.message
  return String(message)
}

export function unpluginContext(context: CompilationContext): UnpluginContext {
  return {
    error: (error) => {
      context.error(normalizeMessage(error))
    },
    warn: (message) => {
      context.warn(normalizeMessage(message))
    },
  }
}
