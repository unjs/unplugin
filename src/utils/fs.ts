import type { UnpluginFileStats, UnpluginFileSystem } from '../types'

type Callback<T> = (error: Error | null, value?: T) => void

interface InputFileSystem {
  readFile: (path: string, done: Callback<Uint8Array | string>) => void
  stat: (path: string, done: Callback<UnpluginFileStats>) => void
  lstat?: ((path: string, done: Callback<UnpluginFileStats>) => void) | undefined
}

function callbackResult<T>(operation: (done: Callback<T>) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    operation((error, value) => {
      if (error)
        reject(error)
      else if (value === undefined)
        reject(new Error('The input filesystem returned no result'))
      else
        resolve(value)
    })
  })
}

/** Adapts an input filesystem without detaching its methods from it. */
export function createBuildFileSystem(input?: InputFileSystem | null): UnpluginFileSystem {
  function readFile(path: string): Promise<Uint8Array>
  function readFile(path: string, encoding: 'utf8'): Promise<string>
  async function readFile(path: string, encoding?: 'utf8') {
    if (!input) {
      const fs = await import('node:fs/promises')
      return encoding
        ? fs.readFile(path, encoding)
        : fs.readFile(path)
    }
    const contents = await callbackResult<Uint8Array | string>(done => input.readFile(path, done))
    if (encoding) {
      return typeof contents === 'string'
        ? contents
        : new TextDecoder('utf8', { ignoreBOM: true }).decode(contents)
    }
    return typeof contents === 'string'
      ? new TextEncoder().encode(contents)
      : contents
  }

  return {
    readFile,
    async stat(path) {
      if (input)
        return callbackResult<UnpluginFileStats>(done => input.stat(path, done))
      return (await import('node:fs/promises')).stat(path)
    },
    async lstat(path) {
      if (input) {
        const lstat = input.lstat
        if (!lstat)
          throw new Error('The input filesystem does not support lstat')
        return callbackResult<UnpluginFileStats>(done => lstat.call(input, path, done))
      }
      return (await import('node:fs/promises')).lstat(path)
    },
  }
}

export const nodeFileSystem: UnpluginFileSystem = createBuildFileSystem()
