import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createUnplugin } from 'unplugin'
import { exclude, id, include } from 'unplugin/utils/filter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runRspack, runWebpack } from '../utils'

function buildOptions(dir: string) {
  return {
    mode: 'development' as const,
    context: dir,
    entry: path.join(dir, 'entry.js'),
    output: {
      path: path.join(dir, 'dist'),
      filename: 'main.js',
    },
  }
}

function loadVirtual(moduleId: string) {
  return moduleId === 'virtual/config.json'
    ? 'export default { name: \'virtual\' }'
    : null
}

function resolveVirtual(moduleId: string) {
  return moduleId === 'virtual/config.json'
    ? moduleId
    : null
}

// Hooks without an `include` filter match every other module, so they must leave real files' module types alone.
const broadHooks = {
  'unfiltered': createUnplugin(() => ({
    name: 'unfiltered-load',
    resolveId: resolveVirtual,
    load: loadVirtual,
  })),
  'empty filter': createUnplugin(() => ({
    name: 'empty-filter-load',
    resolveId: resolveVirtual,
    load: {
      filter: { id: [] },
      handler: loadVirtual,
    },
  })),
  'exclude-only object filter': createUnplugin(() => ({
    name: 'exclude-object-filter-load',
    resolveId: resolveVirtual,
    load: {
      filter: {
        id: { exclude: /node_modules/ },
      },
      handler: loadVirtual,
    },
  })),
  'exclude-only composable filter': createUnplugin(() => ({
    name: 'exclude-composable-filter-load',
    resolveId: resolveVirtual,
    load: {
      filter: [
        exclude(id(/node_modules/)),
      ],
      handler: loadVirtual,
    },
  })),
}

describe.each(Object.entries(broadHooks))('%s load hook leaves the module type of real files alone', (_name, plugin) => {
  let dir: string

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unplugin-module-type-')))
    fs.writeFileSync(path.join(dir, 'data.json'), '{ "name": "unplugin" }\n')
    // Its name starts like webpack's virtual module prefix (`<context>/_virtual_`), but it is a real file.
    fs.writeFileSync(path.join(dir, '_virtual_helper.json'), '{ "name": "helper" }\n')
    fs.writeFileSync(path.join(dir, 'entry.js'), 'import data from \'./data.json\'\nimport helper from \'./_virtual_helper.json\'\nimport config from \'virtual/config.json\'\nconsole.log(data.name, helper.name, config.name)\n')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('webpack', async () => {
    await runWebpack({
      ...buildOptions(dir),
      plugins: [
        plugin.webpack(),
      ],
    })
    const output = fs.readFileSync(path.join(dir, 'dist/main.js'), 'utf8')
    expect(output).toContain('unplugin')
    expect(output).toContain('helper')
    expect(output).toContain('virtual')
  })

  it('rspack', async () => {
    await runRspack({
      ...buildOptions(dir),
      plugins: [
        plugin.rspack(),
      ],
    })
    const output = fs.readFileSync(path.join(dir, 'dist/main.js'), 'utf8')
    expect(output).toContain('unplugin')
    expect(output).toContain('helper')
    expect(output).toContain('virtual')
  })
})

// Turns a real `.json` file into a JavaScript module. webpack and rspack only accept that with
// the `javascript/auto` type, so a hook limited to such files has to get it.
const toJs = () => 'export default { name: \'from-load\' }'
const narrowedHooks = {
  'loadInclude': createUnplugin(() => ({
    name: 'load-include',
    loadInclude: moduleId => moduleId.endsWith('data.json'),
    load: toJs,
  })),
  'object filter': createUnplugin(() => ({
    name: 'load-filter',
    load: {
      filter: { id: /data\.json$/ },
      handler: toJs,
    },
  })),
  'composable filter': createUnplugin(() => ({
    name: 'load-composable-filter',
    load: {
      filter: [
        include(id(/data\.json$/)),
      ],
      handler: toJs,
    },
  })),
}

describe.each(Object.entries(narrowedHooks))('load hook limited with %s turns a real .json file into JavaScript', (_name, narrowed) => {
  let dir: string

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unplugin-module-type-')))
    fs.writeFileSync(path.join(dir, 'data.json'), '{ "name": "original" }\n')
    fs.writeFileSync(path.join(dir, 'entry.js'), 'import data from \'./data.json\'\nconsole.log(data.name)\n')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('webpack', async () => {
    await runWebpack({
      ...buildOptions(dir),
      plugins: [
        narrowed.webpack(),
      ],
    })
    expect(fs.readFileSync(path.join(dir, 'dist/main.js'), 'utf8')).toContain('from-load')
  })

  it('rspack', async () => {
    await runRspack({
      ...buildOptions(dir),
      plugins: [
        narrowed.rspack(),
      ],
    })
    expect(fs.readFileSync(path.join(dir, 'dist/main.js'), 'utf8')).toContain('from-load')
  })
})

describe('load rule evaluates loadInclude once per resource', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unplugin-module-type-')))
    fs.writeFileSync(path.join(dir, 'data.json'), '{ "name": "original" }\n')
    fs.writeFileSync(path.join(dir, 'entry.js'), 'import data from \'./data.json\'\nconsole.log(data.name)\n')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('webpack', async () => {
    const loadInclude = vi.fn((moduleId: string) => moduleId.endsWith('data.json'))
    const plugin = createUnplugin(() => ({
      name: 'single-eval',
      loadInclude,
      load: toJs,
    }))
    await runWebpack({
      ...buildOptions(dir),
      plugins: [
        plugin.webpack(),
      ],
    })
    expect(loadInclude.mock.calls.filter(([moduleId]) => moduleId.endsWith('data.json'))).toHaveLength(1)
  })

  it('rspack', async () => {
    const loadInclude = vi.fn((moduleId: string) => moduleId.endsWith('data.json'))
    const plugin = createUnplugin(() => ({
      name: 'single-eval',
      loadInclude,
      load: toJs,
    }))
    await runRspack({
      ...buildOptions(dir),
      plugins: [
        plugin.rspack(),
      ],
    })
    expect(loadInclude.mock.calls.filter(([moduleId]) => moduleId.endsWith('data.json'))).toHaveLength(1)
  })
})
