import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUnplugin } from 'unplugin'
import { afterAll, describe, expect, it } from 'vitest'
import { unescapeResourcePath } from '../../../src/utils/webpack-like'
import { runRspack, runWebpack } from '../utils'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'unplugin-escaped-path-')))
const hashFile = join(root, 'msg#hash.js')
const virtualId = '\0virtual-msg'

mkdirSync(root, { recursive: true })
writeFileSync(join(root, 'entry.js'), [
  `import hash from './msg#hash.js'`,
  `import virtual from 'virtual-msg'`,
  `console.log(hash, virtual)`,
].join('\n'))
writeFileSync(hashFile, `export default 'hash'`)

afterAll(() => rmSync(root, { recursive: true, force: true }))

function createPlugin() {
  const seen: Record<'resolveId' | 'load' | 'transform', string[]> = { resolveId: [], load: [], transform: [] }
  const plugin = createUnplugin(() => ({
    name: 'escaped-path',
    resolveId(id) {
      seen.resolveId.push(id)
      if (id === 'virtual-msg')
        return virtualId
    },
    load(id) {
      seen.load.push(id)
      if (id === virtualId)
        return `export default 'virtual'`
    },
    transform(code, id) {
      seen.transform.push(id)
      return code
    },
  }))
  return { seen, plugin }
}

const frameworks = [
  [
    'webpack',
    (plugin: ReturnType<typeof createPlugin>['plugin']) => runWebpack({
      mode: 'development',
      context: root,
      entry: join(root, 'entry.js'),
      output: {
        path: join(root, 'dist-webpack'),
      },
      plugins: [
        plugin.webpack(),
      ],
    }),
  ],
  [
    'rspack',
    (plugin: ReturnType<typeof createPlugin>['plugin']) => runRspack({
      mode: 'development',
      context: root,
      entry: join(root, 'entry.js'),
      output: {
        path: join(root, 'dist-rspack'),
      },
      plugins: [
        plugin.rspack(),
      ],
    }),
  ],
] as const

describe('escaped paths', () => {
  for (const [name, run] of frameworks) {
    it(name, async () => {
      const { seen, plugin } = createPlugin()
      await run(plugin)

      // A `#` in a real file name must reach the hooks as is, without the loader escape
      for (const hook of ['load', 'transform'] as const) {
        expect(seen[hook]).toContain(hashFile)
      }
      // and a virtual id with a leading `\0` must stay untouched
      expect(seen.load).toContain(virtualId)
    })

    it(`${name}: excludes a module matched by resourceFragment`, async () => {
      const fragRoot = realpathSync(mkdtempSync(join(tmpdir(), `unplugin-fragment-${name}-`)))
      try {
        writeFileSync(join(fragRoot, 'mod.js'), `export default 'mod'`)
        writeFileSync(join(fragRoot, 'entry.js'), [
          `import skipped from './mod.js#skip'`,
          `import kept from './mod.js'`,
          `console.log(skipped, kept)`,
        ].join('\n'))

        const transformed: string[] = []
        const plugin = createUnplugin(() => ({
          name: 'fragment-exclude',
          transform: {
            filter: {
              id: { exclude: /#skip$/ },
            },
            handler(code, id) {
              transformed.push(id)
              return code
            },
          },
        }))

        const runConfig = name === 'webpack'
          ? runWebpack({
              mode: 'development',
              context: fragRoot,
              entry: join(fragRoot, 'entry.js'),
              output: {
                path: join(fragRoot, 'dist'),
              },
              plugins: [
                plugin.webpack(),
              ],
            })
          : runRspack({
              mode: 'development',
              context: fragRoot,
              entry: join(fragRoot, 'entry.js'),
              output: {
                path: join(fragRoot, 'dist'),
              },
              plugins: [
                plugin.rspack(),
              ],
            })
        await runConfig

        expect(transformed).toContain(join(fragRoot, 'mod.js'))
        expect(transformed.some(id => id.endsWith('#skip'))).toBe(false)
      }
      finally {
        rmSync(fragRoot, { recursive: true, force: true })
      }
    })
  }
})

describe('unescapeResourcePath', () => {
  it('removes the escape character of each bundler', () => {
    expect(unescapeResourcePath('/a/msg\0#hash.js', 'webpack')).toBe('/a/msg#hash.js')
    expect(unescapeResourcePath('/a/msg\0?x\0\0y.js', 'webpack')).toBe('/a/msg?x\0y.js')
    expect(unescapeResourcePath('/a/msg\u200B#hash.js', 'rspack')).toBe('/a/msg#hash.js')
    expect(unescapeResourcePath('/a/msg\u200B?x\u200B\u200By.js', 'rspack')).toBe('/a/msg?x\u200By.js')
  })

  it('leaves the escape character of the other bundler alone', () => {
    expect(unescapeResourcePath('/a/msg\u200B#hash.js', 'webpack')).toBe('/a/msg\u200B#hash.js')
    expect(unescapeResourcePath('/a/msg\0#hash.js', 'rspack')).toBe('/a/msg\0#hash.js')
  })
})
