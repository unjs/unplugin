import type { CompilationContext } from '@farmfe/core'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createCompiler, resolveConfig } from '@farmfe/core'
import { createUnplugin } from 'unplugin'
import { describe, expect, it, vi } from 'vitest'
import { createFarmContext, unpluginContext } from '../../../src/farm/context'

describe('createFarmContext', () => {
  it('should create a valid farm context with parse function', () => {
    const mockContext = {
      addWatchFile: vi.fn(),
      emitFile: vi.fn(),
      getWatchFiles: vi.fn().mockReturnValue(['file1', 'file2']),
    } as unknown as CompilationContext

    const farmContext = createFarmContext(mockContext)

    expect(farmContext.parse).toBeDefined()
    expect(farmContext.parse).toBeInstanceOf(Function)
  })

  it('should add a watch file', () => {
    const mockContext = {
      addWatchFile: vi.fn(),
    } as unknown as CompilationContext

    const farmContext = createFarmContext(mockContext)
    farmContext.addWatchFile('test-file')

    expect(mockContext.addWatchFile).toHaveBeenCalledWith('test-file', 'test-file')
  })

  it('should pass currentFile before targetFile to context.addWatchFile', () => {
    const mockContext = {
      addWatchFile: vi.fn(),
    } as unknown as CompilationContext

    const farmContext = createFarmContext(mockContext, '/project/src/entry.js')
    farmContext.addWatchFile('/project/src/watched.txt')

    expect(mockContext.addWatchFile).toHaveBeenCalledWith('/project/src/entry.js', '/project/src/watched.txt')
  })

  it('should emit a file', () => {
    const mockContext = {
      emitFile: vi.fn(),
    } as unknown as CompilationContext

    const farmContext = createFarmContext(mockContext)
    farmContext.emitFile({
      fileName: 'test-file.js',
      source: 'console.log("test")',
    } as any)

    expect(mockContext.emitFile).toHaveBeenCalledWith({
      resolvedPath: 'test-file.js',
      name: 'test-file.js',
      content: expect.any(Array),
      resourceType: '.js',
    })
  })

  it('should emit a file by name', () => {
    const mockContext = {
      emitFile: vi.fn(),
    } as unknown as CompilationContext

    const farmContext = createFarmContext(mockContext)
    farmContext.emitFile({
      name: 'test-file.js',
      source: 'console.log("test")',
    } as any)

    expect(mockContext.emitFile).toHaveBeenCalledWith({
      resolvedPath: 'test-file.js',
      name: 'test-file.js',
      content: expect.any(Array),
      resourceType: '.js',
    })
  })

  it('should get watch files', () => {
    const mockContext = {
      getWatchFiles: vi.fn().mockReturnValue(['file1', 'file2']),
    } as unknown as CompilationContext

    const farmContext = createFarmContext(mockContext)
    const watchFiles = farmContext.getWatchFiles()

    expect(watchFiles).toEqual(['file1', 'file2'])
  })

  it('should return native build context', () => {
    const mockContext = {} as CompilationContext

    const farmContext = createFarmContext(mockContext)
    const nativeBuildContext = farmContext.getNativeBuildContext!()

    expect(nativeBuildContext).toEqual({ framework: 'farm', context: mockContext })
  })
})

describe('unpluginContext', () => {
  it('should call context.error with the message string for an Error object', () => {
    const mockContext = {
      error: vi.fn(),
    } as unknown as CompilationContext

    const pluginContext = unpluginContext(mockContext)
    pluginContext.error(new Error('Test error'))

    expect(mockContext.error).toHaveBeenCalledWith('Test error')
  })

  it('should call context.error with a string message', () => {
    const mockContext = {
      error: vi.fn(),
    } as unknown as CompilationContext

    const pluginContext = unpluginContext(mockContext)
    pluginContext.error('Test error')

    expect(mockContext.error).toHaveBeenCalledWith('Test error')
  })

  it('should call context.error with the message string for an UnpluginMessage object', () => {
    const mockContext = {
      error: vi.fn(),
    } as unknown as CompilationContext

    const pluginContext = unpluginContext(mockContext)
    pluginContext.error({ message: 'Test message error', id: 'file.js' })

    expect(mockContext.error).toHaveBeenCalledWith('Test message error')
  })

  it('should call context.warn with the message string for an Error object', () => {
    const mockContext = {
      warn: vi.fn(),
    } as unknown as CompilationContext

    const pluginContext = unpluginContext(mockContext)
    pluginContext.warn(new Error('Test warning'))

    expect(mockContext.warn).toHaveBeenCalledWith('Test warning')
  })

  it('should call context.warn with a string message', () => {
    const mockContext = {
      warn: vi.fn(),
    } as unknown as CompilationContext

    const pluginContext = unpluginContext(mockContext)
    pluginContext.warn('Test warning')

    expect(mockContext.warn).toHaveBeenCalledWith('Test warning')
  })

  it('should call context.warn with the message string for an UnpluginMessage object', () => {
    const mockContext = {
      warn: vi.fn(),
    } as unknown as CompilationContext

    const pluginContext = unpluginContext(mockContext)
    pluginContext.warn({ message: 'Test message warning', id: 'file.js' })

    expect(mockContext.warn).toHaveBeenCalledWith('Test message warning')
  })

  it('should report warnings and errors through Farm without aborting', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'unplugin-farm-context-'))
    const entry = path.join(root, 'entry.js')
    writeFileSync(entry, 'export default 1;\n')

    try {
      const warnPlugin = createUnplugin(() => ({
        name: 'farm-warn-test',
        enforce: 'pre',
        resolveId(id) {
          if (id === entry)
            this.warn('resolve warning')
          return null
        },
        load(id) {
          if (id === entry)
            this.warn(new Error('load warning'))
          return null
        },
        transform(_code, id) {
          if (id === entry)
            this.warn({ message: 'transform warning' })
          return null
        },
      }))

      const warnConfig = await resolveConfig({
        root,
        plugins: [
          warnPlugin.farm(),
        ],
        compilation: {
          input: { index: entry },
          output: {
            path: path.join(root, 'dist-warn'),
          },
          persistentCache: false,
        },
      }, 'build', 'production')
      const warnCompiler = createCompiler(warnConfig)
      await expect(warnCompiler.compile()).resolves.toBeUndefined()

      const errorPlugin = createUnplugin(() => ({
        name: 'farm-error-test',
        transform(_code, id) {
          if (id === entry)
            this.error(new Error('transform failure'))
          return null
        },
      }))

      const errorConfig = await resolveConfig({
        root,
        plugins: [
          errorPlugin.farm(),
        ],
        compilation: {
          input: { index: entry },
          output: {
            path: path.join(root, 'dist-error'),
          },
          persistentCache: false,
        },
      }, 'build', 'production')
      const errorCompiler = createCompiler(errorConfig)
      await expect(errorCompiler.compile()).rejects.toThrow(/transform failure/)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
