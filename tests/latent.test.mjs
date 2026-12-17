/** 休眠目录探测：只从已安装包取工具声明名，不执行工具、不被坏包拖垮。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { probeDormantTools } from '../lib/latent.js'

test('休眠探测：没有 profiles 目录时安静返回空表', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-latent-empty-'))
  assert.deepEqual(await probeDormantTools(home), [])
})

test('休眠探测：读取已安装 dsh-ppt 的工具声明名，排序去重且绝不执行 execute', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-latent-ppt-'))
  const dir = join(home, 'profiles', 'desktop', 'node_modules', 'dsh-ppt')
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-ppt-fixture', type: 'module' }), 'utf8')
  writeFileSync(join(dir, 'lib', 'tools.js'), [
    'export function buildPptTools(config) {',
    '  return [',
    "    { name: 'ppt_themes', execute() { throw new Error('目录探测不许执行工具') } },",
    "    { name: 'ppt_create', execute() { throw new Error('目录探测不许执行工具') } },",
    "    { name: 'ppt_create' }, { name: '' }, { name: null },",
    "    { name: 'ppt_edit' },",
    '  ]',
    '}',
  ].join('\n'), 'utf8')
  assert.deepEqual(await probeDormantTools(home), ['ppt_create', 'ppt_edit', 'ppt_themes'])
})

test('休眠探测：包内部结构变了或模块加载抛错，不影响其它 profile 的探测', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steward-latent-broken-'))
  const broken = join(home, 'profiles', 'broken', 'node_modules', 'dsh-ppt')
  mkdirSync(join(broken, 'lib'), { recursive: true })
  writeFileSync(join(broken, 'package.json'), JSON.stringify({ name: 'dsh-ppt-broken', type: 'module' }), 'utf8')
  writeFileSync(join(broken, 'lib', 'tools.js'), "export function buildPptTools() { throw new Error('boom') }\n", 'utf8')
  const good = join(home, 'profiles', 'good', 'node_modules', 'dsh-ppt')
  mkdirSync(join(good, 'lib'), { recursive: true })
  writeFileSync(join(good, 'package.json'), JSON.stringify({ name: 'dsh-ppt-good', type: 'module' }), 'utf8')
  writeFileSync(join(good, 'lib', 'tools.js'), "export function buildPptTools() { return [{ name: 'ppt_create' }] }\n", 'utf8')
  assert.deepEqual(await probeDormantTools(home), ['ppt_create'])
})
