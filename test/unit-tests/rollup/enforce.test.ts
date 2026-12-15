import type { UnpluginOptions } from '../../../src/types'
import path from 'node:path'
import { id as idFilter, include } from 'unplugin/utils/filter'
import { describe, expect, it } from 'vitest'
import { createUnplugin } from '../../../src/define'
import { build } from '../utils'

const entry = path.resolve(__dirname, '../filter/test-src/entry.js')

async function runBuild(framework: 'rollup' | 'rolldown', plugins: Array<ReturnType<typeof createUnplugin<undefined, false>>>) {
  if (framework === 'rollup') {
    await build.rollup({
      input: entry,
      plugins: plugins.map(p => p.rollup()),
    })
  }
  else {
    await build.rolldown({
      input: entry,
      plugins: plugins.map(p => p.rolldown()),
    })
  }
}

describe('enforce support on Rollup & Rolldown', () => {
  for (const framework of ['rollup', 'rolldown'] as const) {
    it(`${framework} reorders buildStart, resolveId, load, transform, and buildEnd according to enforce`, async () => {
      const order: Record<'buildStart' | 'resolveId' | 'load' | 'transform' | 'buildEnd', string[]> = {
        buildStart: [],
        resolveId: [],
        load: [],
        transform: [],
        buildEnd: [],
      }

      const makePlugin = (label: string, enforce?: 'pre' | 'post') =>
        createUnplugin<undefined, false>(() => ({
          name: `enforce-${label}`,
          enforce,
          buildStart() {
            order.buildStart.push(label)
          },
          resolveId(source) {
            if (source.endsWith('mod.js'))
              order.resolveId.push(label)
            return null
          },
          load(id) {
            if (id.endsWith('mod.js'))
              order.load.push(label)
            return null
          },
          transform(code, id) {
            if (id.endsWith('mod.js')) {
              order.transform.push(label)
              return `${code}\n// ${label}`
            }
            return null
          },
          buildEnd() {
            order.buildEnd.push(label)
          },
        }))

      const post = makePlugin('post', 'post')
      const normal = makePlugin('normal')
      const pre = makePlugin('pre', 'pre')

      await runBuild(framework, [post, normal, pre])

      expect(order.buildStart).toEqual(['pre', 'normal', 'post'])
      expect(order.resolveId).toEqual(['pre', 'normal', 'post'])
      expect(order.load).toEqual(['pre', 'normal', 'post'])
      expect(order.transform).toEqual(['pre', 'normal', 'post'])
      expect(order.buildEnd).toEqual(['pre', 'normal', 'post'])
    })

    it(`${framework} preserves object hook filters when wrapping enforce`, async () => {
      const calls: string[] = []

      const makePlugin = (label: string, enforce?: 'pre' | 'post') =>
        createUnplugin<undefined, false>(() => ({
          name: `enforce-filter-${label}`,
          enforce,
          transform: {
            filter: { id: /mod\.js$/ },
            handler(_code, id) {
              calls.push(`${label}:${path.basename(id)}`)
              return null
            },
          },
        }))

      await runBuild(framework, [
        makePlugin('post', 'post'),
        makePlugin('normal'),
        makePlugin('pre', 'pre'),
      ])

      expect(calls).toEqual(['pre:mod.js', 'normal:mod.js', 'post:mod.js'])
    })

    it(`${framework} preserves explicit hook order from plugin.${framework} (including order: null)`, async () => {
      const calls: string[] = []

      const overrideToPost = createUnplugin<undefined, false>(() => ({
        name: 'override-to-post',
        enforce: 'pre',
        [framework]: {
          transform: {
            order: 'post',
            handler(_code: string, id: string) {
              if (id.endsWith('mod.js'))
                calls.push('override-to-post')
              return null
            },
          },
        },
      } satisfies UnpluginOptions))

      const overrideToNormal = createUnplugin<undefined, false>(() => ({
        name: 'override-to-normal',
        enforce: 'pre',
        [framework]: {
          transform: {
            order: null,
            handler(_code: string, id: string) {
              if (id.endsWith('mod.js'))
                calls.push('override-to-normal')
              return null
            },
          },
        },
      } satisfies UnpluginOptions))

      const regularPre = createUnplugin<undefined, false>(() => ({
        name: 'regular-pre',
        enforce: 'pre',
        transform(_code, id) {
          if (id.endsWith('mod.js'))
            calls.push('regular-pre')
          return null
        },
      }))

      await runBuild(framework, [overrideToPost, overrideToNormal, regularPre])

      expect(calls).toEqual(['regular-pre', 'override-to-normal', 'override-to-post'])
    })
  }

  it('rolldown preserves composable filters when wrapping enforce', async () => {
    const calls: string[] = []

    const makePlugin = (label: string, enforce?: 'pre' | 'post') =>
      createUnplugin<undefined, false>(() => ({
        name: `rolldown-composable-${label}`,
        enforce,
        transform: {
          filter: [
            include(idFilter(/mod\.js$/)),
          ],
          handler(_code, id) {
            calls.push(`${label}:${path.basename(id)}`)
            return null
          },
        },
      }))

    await build.rolldown({
      input: entry,
      plugins: [
        makePlugin('post', 'post').rolldown(),
        makePlugin('normal').rolldown(),
        makePlugin('pre', 'pre').rolldown(),
      ],
    })

    expect(calls).toEqual(['pre:mod.js', 'normal:mod.js', 'post:mod.js'])
  })

  it('does not alter Vite native top-level enforce behavior', () => {
    const transform = () => null
    const plugin = createUnplugin<undefined, false>(() => ({
      name: 'vite-enforce',
      enforce: 'pre',
      transform,
    })).vite()

    expect(plugin.enforce).toBe('pre')
    expect(plugin.transform).toBe(transform)
  })
})
