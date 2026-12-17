/**
 * 动态工具发现：DSH 0.3.x 的 dsh-ppt 会把 13 个 ppt_* 工具挂到「已加载技能的某个会话」，
 * 而不是全局工具层。管家必须把活动会话的工具层并进目录；同时不能只看见、却拦不住。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const HOME_DIR = mkdtempSync(join(tmpdir(), 'steward-discovery-'))
process.env.DSH_HOME = HOME_DIR

const { apply, liveToolNames, catalogToolNamesFor, SELF_TOOL } = await import('../lib/index.js')

const BASE = ['bash', 'read', 'grep', 'tool_steward']
const PPT = [
  'ppt_create', 'ppt_edit', 'ppt_undo', 'ppt_check', 'ppt_render', 'ppt_data', 'ppt_themes',
  'ppt_templates', 'ppt_absorb', 'ppt_import', 'ppt_from_office', 'ppt_cite', 'ppt_remotion',
]

function writeState(state) {
  writeFileSync(join(HOME_DIR, 'steward.json'), JSON.stringify(state), 'utf8')
}

function makeAgent({ cwd = 'D:/work/deck', globalNames = BASE, own = new Set(), hidden = new Set(), restrictCalls = [] } = {}) {
  const agent = {
    session: { header: { cwd } },
    ctx: {
      tools: {
        getAll(scope) {
          if (scope !== agent) throw new Error('getAll(scope): expected the agent')
          return [...globalNames, ...own].filter((name) => !hidden.has(name)).map((name) => ({ name, description: 'x', execute() {} }))
        },
        names(scope) {
          if (scope !== agent) throw new Error('names(scope): expected the agent')
          return { known: new Set([...globalNames, ...own]) }
        },
        restrict(options) {
          restrictCalls.push(options)
          return () => {}
        },
      },
    },
    activate(names) {
      for (const name of names) own.add(name)
    },
  }
  return agent
}

/** 模拟新版宿主：全局层只有基础工具；活动会话自己可以动态多出一层工具。 */
function makeHost({ globalNames = BASE, guard = true } = {}) {
  const handlers = new Map()
  const restrictCalls = []
  const agent = makeAgent({ globalNames, restrictCalls })
  const guards = []
  let route
  const server = {
    register(found) {
      route = found
      return () => {}
    },
  }
  const ctx = {
    effect(fn) { return fn() },
    get(name) {
      if (name === 'agents') return { list: () => [agent] }
      if (name === 'webServer') return server
      return undefined
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
    tools: {
      register(def) { return () => {} },
      getAll(scope) {
        if (scope !== undefined) throw new Error('global getAll must be unscoped')
        return globalNames.map((name) => ({ name, description: 'x', execute() {} }))
      },
      names(scope) {
        if (scope !== undefined) throw new Error('global names must be unscoped')
        return { known: new Set(globalNames) }
      },
      ...(guard ? { guard(fn) { guards.push(fn); return () => {} } } : {}),
    },
  }
  return {
    ctx, agent, guards, restrictCalls,
    emit(event, payload) { for (const fn of handlers.get(event) ?? []) fn(payload) },
    async api(routePath) {
      assert.ok(route, '管家应注册 /api/steward')
      const req = { method: 'GET', url: '/api/steward' + routePath, headers: { host: '127.0.0.1:55388' }, socket: { encrypted: false } }
      const res = { code: 0, body: '', writeHead(code) { this.code = code }, end(body) { this.body = body } }
      await route.handler(req, res)
      return { code: res.code, data: JSON.parse(res.body) }
    },
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

test('目录扫描：技能未激活时看不到 ppt_*；激活后立即可见，且去重', () => {
  const h = makeHost()
  assert.equal(liveToolNames(h.ctx).includes('ppt_create'), false)
  h.agent.activate(PPT)
  const names = liveToolNames(h.ctx)
  assert.deepEqual(names.filter((name) => name.startsWith('ppt_')).sort(), [...PPT].sort())
  assert.equal(names.length, new Set(names).size)
})

test('目录扫描：names(scope).known 把被遮住的会话工具也算进目录，不会从设置页消失', () => {
  const h = makeHost()
  h.agent.activate(['ppt_create'])
  h.agent.ctx.tools.getAll = () => []
  h.agent.ctx.tools.names = () => ({ known: new Set(['ppt_create']) })
  assert.ok(liveToolNames(h.ctx).includes('ppt_create'))
  assert.ok(catalogToolNamesFor(h.agent.ctx.tools, h.agent, h.agent.ctx).includes('ppt_create'))
})

test('目录扫描：没有 agents 服务、或某个 agent 的作用域查询抛错时，不影响全局清单', () => {
  const plain = { tools: { getAll: () => [{ name: 'read' }, { name: 'tool_steward' }] } }
  assert.deepEqual(liveToolNames(plain).sort(), ['read', 'tool_steward'])
  const broken = makeHost()
  broken.ctx.get = () => ({ list: () => [null, { ctx: { tools: { getAll() { throw new Error('disposed') } } } }] })
  assert.deepEqual(liveToolNames(broken.ctx).sort(), [...BASE].sort())
})

test('集成：/tools 与 /state 从活动会话发现 13 个 ppt_*，演示文稿组从 0 变 13', async () => {
  writeState({
    enforce: true, maxHideRatio: 0.9,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [{ id: 'deck', label: '演示文稿', patterns: ['ppt_*'] }],
    rules: [{ workspace: '**', groups: ['deck'], hide: [] }],
  })
  const h = makeHost()
  apply(h.ctx, {})
  h.emit('agent/created', { agent: h.agent })

  let tools = await h.api('/tools')
  assert.equal(tools.code, 200)
  assert.deepEqual(tools.data.items.filter((name) => name.startsWith('ppt_')), [])
  let state = await h.api('/state')
  assert.equal(state.data.groupHits.deck, 0)

  h.agent.activate(PPT)
  h.emit('tools/change')
  tools = await h.api('/tools')
  assert.deepEqual(tools.data.items.filter((name) => name.startsWith('ppt_')).sort(), [...PPT].sort())
  state = await h.api('/state')
  assert.equal(state.data.groupHits.deck, PPT.length)
  assert.ok(state.data.tools.includes('ppt_create'))
  assert.equal(state.data.tools.includes(SELF_TOOL), true)
})

test('集成：长期存活的会话后来才激活 PPT，2s/8s 复查早过去了，tools/change 仍会补藏并装好执行闸', async () => {
  writeState({
    enforce: true, maxHideRatio: 0.9,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [{ id: 'deck', label: '演示文稿', patterns: ['ppt_*'] }],
    rules: [{ workspace: 'D:/work/deck', groups: ['deck'], hide: [] }],
  })
  const h = makeHost()
  apply(h.ctx, {})
  h.emit('agent/created', { agent: h.agent })
  assert.equal(h.restrictCalls.length, 0, '刚建会话时 ppt_* 还没出现，不算缺失也不算命中')

  h.agent.activate(PPT)
  h.emit('tools/change')
  await tick()

  assert.equal(h.restrictCalls.length, 1)
  assert.deepEqual([...h.restrictCalls[0].deny].sort(), [...PPT].sort())
  assert.equal(h.guards.length, 1)
  assert.equal(h.guards[0]({ name: 'read', agent: h.agent }), undefined)
  const denied = h.guards[0]({ name: 'ppt_create', agent: h.agent })
  assert.equal(denied.info.code, 'TOOL_STEWARD_DENIED')
  assert.match(denied.reason, /ppt_create/)
  assert.equal(h.guards[0]({ name: 'ppt_create', agent: {} }), undefined, '未登记的陌生会话不归管家管')
})

test('运行时动态发现不认前缀：另一款插件会话激活后才挂出的 batch_* 同样补藏并拦截', async () => {
  writeState({
    enforce: true, maxHideRatio: 0.9,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [{ id: 'batch', label: '批处理', patterns: ['batch_*'] }],
    rules: [{ workspace: 'D:/work/deck', groups: ['batch'], hide: [] }],
  })
  const h = makeHost()
  apply(h.ctx, {})
  h.emit('agent/created', { agent: h.agent })
  h.agent.activate(['batch_preview', 'batch_commit'])
  h.emit('tools/change')
  await tick()
  assert.deepEqual(h.restrictCalls.map((call) => call.deny), [['batch_preview', 'batch_commit']])
  assert.equal(h.guards[0]({ name: 'batch_preview', agent: h.agent }).info.code, 'TOOL_STEWARD_DENIED')
  assert.equal(h.guards[0]({ name: 'read', agent: h.agent }), undefined)
  assert.equal((await h.api('/state')).data.groupHits.batch, 2)
})

test('集成：不需要藏 PPT 的工作区，不 restrict 也不拦调用', async () => {
  writeState({
    enforce: true, maxHideRatio: 0.9,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [{ id: 'deck', label: '演示文稿', patterns: ['ppt_*'] }],
    rules: [{ workspace: 'D:/work/deck', groups: [], hide: [] }],
  })
  const h = makeHost()
  apply(h.ctx, {})
  h.emit('agent/created', { agent: h.agent })
  h.agent.activate(PPT)
  h.emit('tools/change')
  await tick()
  assert.deepEqual(h.restrictCalls, [])
  assert.equal(h.guards[0]({ name: 'ppt_create', agent: h.agent }), undefined)
  assert.equal((await h.api('/state')).data.groupHits.deck, PPT.length)
})
