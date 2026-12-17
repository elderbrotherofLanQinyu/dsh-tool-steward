/** 通用休眠目录：任何已安装插件都能用 dsh.toolSteward 协议声明；dsh-ppt 仅有过渡适配。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

import { probeDormantTools, readDeclaredCatalog, toolNamesFromCatalog } from '../lib/catalog.js'

function writePackage(home, profile, name, manifest, files = {}) {
  const dir = join(home, 'profiles', profile, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module', ...manifest }), 'utf8')
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, ...rel.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
  return dir
}

function writeProfile(home, profile, { bundles = [], dependencies = {} } = {}) {
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'fixture-profile', private: true,
    dsh: { profile: { bundles } }, dependencies,
  }), 'utf8')
  return dir
}

test('休眠探测：没有 profiles 目录时安静返回空表', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-empty-'))
  assert.deepEqual(await probeDormantTools(home), [])
})

test('通用协议：任意包名都可用静态 tools 名单；去重、去空白；只扫 profile 声明的包', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-static-'))
  writeProfile(home, 'desktop', { bundles: ['my-static-notes'], dependencies: { 'my-extra-dep': '1.0.0', 'not-installed': '1.0.0', '../../escaped-name': '1.0.0' } })
  writePackage(home, 'desktop', 'my-static-notes', { dsh: { toolSteward: { tools: [' notes_search ', 'notes_save', 'notes_search', '', null, 42] } } })
  writePackage(home, 'desktop', 'my-extra-dep', { dsh: { toolSteward: { tools: ['extra_tool'] } } })
  writePackage(home, 'desktop', 'unlisted-neighbor', { dsh: { toolSteward: { tools: ['should_not_scan'] } } })
  assert.deepEqual(await probeDormantTools(home), ['extra_tool', 'notes_save', 'notes_search'])
})

test('通用协议：catalog 模块同步或异步 listTools，接受字符串或 {name}，与静态名单取并集', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-module-'))
  writeProfile(home, 'desktop', { bundles: ['@acme/dynamic-tools', 'sync-tools'] })
  writePackage(home, 'desktop', '@acme/dynamic-tools', {
    dsh: { toolSteward: { tools: ['dyn_static'], catalog: './lib/steward-catalog.js' } },
  }, {
    'lib/steward-catalog.js': [
      'export async function listTools() {',
      "  return ['dyn_alpha', { name: 'dyn_beta' }, { nope: true }, 'dyn_alpha', ' dyn_static ']",
      '}',
    ].join('\n'),
  })
  writePackage(home, 'desktop', 'sync-tools', {
    dsh: { toolSteward: { catalog: './tools.cjs' } },
  }, {
    'tools.cjs': "exports.listTools = () => [{ name: 'zed_from_cjs' }]\n",
  })
  assert.deepEqual(await probeDormantTools(home), ['dyn_alpha', 'dyn_beta', 'dyn_static', 'zed_from_cjs'])
})

test('通用协议：catalog 只能指向包内文件，.. 或绝对路径逃逸不读；静态名单仍保留', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-escape-'))
  writeProfile(home, 'desktop', { bundles: ['escape-pkg', 'abs-pkg'] })
  const outside = join(home, 'profiles', 'desktop', 'node_modules', 'outside.mjs')
  mkdirSync(dirname(outside), { recursive: true })
  writeFileSync(outside, "export function listTools() { return ['escaped_tool'] }\n", 'utf8')
  writePackage(home, 'desktop', 'escape-pkg', { dsh: { toolSteward: { catalog: '../outside.mjs', tools: ['safe_declared'] } } })
  writePackage(home, 'desktop', 'abs-pkg', { dsh: { toolSteward: { catalog: outside } } })
  assert.deepEqual(await probeDormantTools(home), ['safe_declared'])
})

test('通用协议：目录模块限时，listTools 永不 resolve 时保留静态名单且不妨碍下一个插件', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-timeout-'))
  writeProfile(home, 'desktop', { bundles: ['hanging-tools', 'after-hang'] })
  writePackage(home, 'desktop', 'hanging-tools', {
    dsh: { toolSteward: { tools: ['static_survives'], catalog: './hang.js' } },
  }, { 'hang.js': 'export function listTools() { return new Promise(() => {}) }\n' })
  writePackage(home, 'desktop', 'after-hang', { dsh: { toolSteward: { tools: ['after_tool'] } } })
  const started = Date.now()
  const names = await probeDormantTools(home, { timeoutMs: 30 })
  assert.ok(Date.now() - started < 1000, '应在短限时内返回，不能等第三方 Promise')
  assert.deepEqual(names, ['after_tool', 'static_survives'])
})

test('通用协议：一个插件的目录模块抛错或清单字段损坏，不拖垮别的插件', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-fault-'))
  writeProfile(home, 'desktop', { bundles: ['broken-module', 'bad-shape', 'good-one'] })
  writePackage(home, 'desktop', 'broken-module', { dsh: { toolSteward: { catalog: './boom.js' } } }, { 'boom.js': "export function listTools() { throw new Error('boom') }\n" })
  writePackage(home, 'desktop', 'bad-shape', { dsh: { toolSteward: ['not', 'an', 'object'] } })
  writePackage(home, 'desktop', 'good-one', { dsh: { toolSteward: { tools: ['good_tool'] } } })
  assert.deepEqual(await probeDormantTools(home), ['good_tool'])
})

test('内建兼容：未声明协议的 dsh-ppt≥1.2.2 仍从声明工厂只读发现，绝不执行 execute', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-ppt-'))
  writeProfile(home, 'desktop', { bundles: ['dsh-ppt'] })
  writePackage(home, 'desktop', 'dsh-ppt', {}, {
    'lib/tools.js': [
      'export function buildPptTools(config) {',
      '  return [',
      "    { name: 'ppt_themes', execute() { throw new Error('目录探测不许执行工具') } },",
      "    { name: 'ppt_create', execute() { throw new Error('目录探测不许执行工具') } },",
      "    { name: 'ppt_create' }, { name: '' }, { name: null },",
      "    { name: 'ppt_edit' },",
      '  ]',
      '}',
    ].join('\n'),
  })
  assert.deepEqual(await probeDormantTools(home), ['ppt_create', 'ppt_edit', 'ppt_themes'])
})

test('多 profile：坏 profile 不影响好 profile；声明协议与内建适配同时命中只算一次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-multi-'))
  writeProfile(home, 'broken')
  await import('node:fs/promises').then((f) => f.rm(join(home, 'profiles', 'broken', 'package.json')))
  writeProfile(home, 'other', { bundles: ['dsh-ppt'] })
  writePackage(home, 'other', 'dsh-ppt', { dsh: { toolSteward: { tools: ['ppt_create'] } } }, {
    'lib/tools.js': "export function buildPptTools() { return [{ name: 'ppt_create' }, { name: 'ppt_edit' }] }\n",
  })
  assert.deepEqual(await probeDormantTools(home), ['ppt_create', 'ppt_edit'])
})

test('协议工具函数：非数组安静返回空；readDeclaredCatalog 对无效字段不做危险操作', async () => {
  assert.deepEqual(toolNamesFromCatalog(undefined), [])
  assert.deepEqual(toolNamesFromCatalog('not-an-array'), [])
  const home = mkdtempSync(join(tmpdir(), 'steward-catalog-shape-'))
  const dir = writePackage(home, 'desktop', 'shape-pkg', { dsh: { toolSteward: { tools: 'oops', catalog: 42 } } })
  assert.deepEqual(await readDeclaredCatalog(dir, { dsh: { toolSteward: { tools: 'oops', catalog: 42 } } }), [])
  rmSync(home, { recursive: true, force: true })
})
