/**
 * 生命周期测试：真跑 apply()，喂一个假宿主。
 *
 * 前面几组测的是纯函数（匹配、决策、状态清洗），这一组测的是「接上宿主之后到底发生了什么」：
 * 会话建起来的时候有没有真去 restrict、被规则挡住的会不会漏、自己那个工具会不会被自己藏掉。
 * 这些错了不会抛异常，只会安静地不生效——所以必须钉住。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 必须在 import 插件之前：store.js 在模块求值时就定下了 STATE_FILE
const HOME_DIR = mkdtempSync(join(tmpdir(), 'steward-life-'))
process.env.DSH_HOME = HOME_DIR

const KNOWN = ['bash', 'read', 'grep', 'qq_send', 'memory_save', 'sticker_pick', 'tool_steward']

function writeState(state) {
  writeFileSync(join(HOME_DIR, 'steward.json'), JSON.stringify(state), 'utf8')
}

writeState({
  enforce: true,
  maxHideRatio: 0.6,
  selfService: { enabled: true, scope: 'all', groups: [] },
  groups: [],
  rules: [{ workspace: 'D:/work/api', groups: [], hide: ['qq_*', 'memory_*'] }],
})

const { apply, SELF_TOOL } = await import('../lib/index.js')

/** 一个够用的假 ctx：只有 apply 用到的那几样。 */
function makeCtx({ known = KNOWN, withView = true } = {}) {
  const handlers = new Map()
  const registered = []
  const restrictCalls = []
  const ctx = {
    effect(fn) {
      return fn()
    },
    get() {
      return undefined
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
    tools: {
      register(def) {
        registered.push(def)
        return () => {}
      },
      view() {
        return withView ? { restrictableNames: new Set(known) } : undefined
      },
    },
  }
  return {
    ctx,
    registered,
    restrictCalls,
    emit(agent) {
      for (const fn of handlers.get('agent/created') ?? []) fn({ agent })
    },
    selfTool() {
      return registered.find((def) => def.name === SELF_TOOL)
    },
  }
}

/** 一个会话：cwd + 它自己那副工具表。 */
function makeAgent(cwd, { known = KNOWN, withView = true, restrictCalls = [] } = {}) {
  return {
    session: { header: { cwd } },
    ctx: {
      tools: {
        view() {
          return withView ? { restrictableNames: new Set(known) } : undefined
        },
        restrict(options) {
          restrictCalls.push(options)
          return () => {}
        },
      },
    },
  }
}

test('命中的工作区：建会话时真去 restrict，且只藏规则里那些', () => {
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })

  h.emit(agent)

  assert.equal(h.restrictCalls.length, 1)
  assert.deepEqual(h.restrictCalls[0].deny.sort(), ['memory_save', 'qq_send'])
})

test('没命中的工作区：一次 restrict 都不调', () => {
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/other', { restrictCalls: h.restrictCalls })

  h.emit(agent)

  assert.deepEqual(h.restrictCalls, [])
})

test('会话头里没有 cwd：跳过，不报错', () => {
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('', { restrictCalls: h.restrictCalls })

  assert.doesNotThrow(() => h.emit(agent))
  assert.deepEqual(h.restrictCalls, [])
})

test('宿主没有 tools.view：不炸、不 restrict（这条以前只能靠日志看）', () => {
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { withView: false, restrictCalls: h.restrictCalls })

  assert.doesNotThrow(() => h.emit(agent))
  assert.deepEqual(h.restrictCalls, [])
})

test('要藏的超过上限比例：整条拒绝，一个都不藏', () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.6,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [{ workspace: '*', groups: [], hide: ['*'] }],
  })
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })

  h.emit(agent)

  assert.deepEqual(h.restrictCalls, [])
})

test('规则里写了 tool_steward：照样不藏——藏了自己就调不回来了', () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.9,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [{ workspace: '*', groups: [], hide: ['tool_steward', 'grep'] }],
  })
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })

  h.emit(agent)

  assert.equal(h.restrictCalls.length, 1)
  assert.deepEqual(h.restrictCalls[0].deny, ['grep'])
})

test('enforce 关着：什么都不藏，但也不报错', () => {
  writeState({
    enforce: false,
    maxHideRatio: 0.6,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [{ workspace: '*', groups: [], hide: ['qq_*'] }],
  })
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })

  h.emit(agent)

  assert.deepEqual(h.restrictCalls, [])
})

// —— 二级：会话里自己收 / 自己放 ——

test('二级：hide 之后真去 restrict，show 之后把限制撤掉', async () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.6,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [],
  })
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })
  h.emit(agent)

  const tool = h.selfTool()
  assert.ok(tool, '二级工具应该挂上了')

  const hidden = await tool.execute({ action: 'hide', tools: ['read'] }, { agent })
  assert.match(hidden.text, /收起了：read/)
  assert.deepEqual(h.restrictCalls.at(-1).deny, ['read'])

  const shown = await tool.execute({ action: 'show', tools: ['read'] }, { agent })
  assert.match(shown.text, /放回来了：read/)

  const again = await tool.execute({ action: 'show', tools: ['read'] }, { agent })
  assert.match(again.text, /本来就没收起来/)
})

test('二级：藏不了自己，也藏不了本来就看不见的', async () => {
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })
  h.emit(agent)

  const result = await h.selfTool().execute(
    { action: 'hide', tools: ['tool_steward', 'nope_tool'] },
    { agent },
  )

  assert.match(result.text, /不能藏自己/)
  assert.match(result.text, /本来就看不到/)
  assert.deepEqual(h.restrictCalls, [])
})

test('二级：status 只读，不改工具表', async () => {
  const h = makeCtx()
  apply(h.ctx, {})
  const agent = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })
  h.emit(agent)

  const result = await h.selfTool().execute({ action: 'status' }, { agent })

  assert.match(result.text, /现在可见 7 个工具/)
  assert.deepEqual(h.restrictCalls, [])
})

test('二级：没登记过的会话拒绝执行（工具表建立之前就说话了）', async () => {
  const h = makeCtx()
  apply(h.ctx, {})
  const stranger = makeAgent('D:/work/api', { restrictCalls: h.restrictCalls })

  const result = await h.selfTool().execute({ action: 'status' }, { agent: stranger })

  assert.match(result.text, /没有登记到管家账上/)
})


// —— DSH 0.3.x 新版宿主：没有 tools.view，只有 getAll(scope) → ToolDefinition[] ——

/** 新版插件上下文：tools 上没有 view，但有 getAll()（全局视图返回定义数组）。 */
function makeModernCtx({ known = KNOWN, withGetAll = true } = {}) {
  const handlers = new Map()
  const registered = []
  const restrictCalls = []
  const ctx = {
    effect(fn) {
      return fn()
    },
    get() {
      return undefined
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
    tools: {
      register(def) {
        registered.push(def)
        return () => {}
      },
      ...(withGetAll ? {
        getAll(scope) {
          // 只有全局视图（不带 scope）才对插件开放；按 agent 要问 agent.ctx.tools
          if (scope !== undefined) throw new Error('unscoped host registry cannot read an agent scope')
          return known.map((name) => ({ name, description: 'x', execute() {} }))
        },
      } : {}),
    },
  }
  return {
    ctx,
    registered,
    restrictCalls,
    emit(agent) {
      for (const fn of handlers.get('agent/created') ?? []) fn({ agent })
    },
    selfTool() {
      return registered.find((def) => def.name === SELF_TOOL)
    },
  }
}

/** 新版 agent 的工具作用域：getAll(agent) 只回报当前可见的；restrict 后收起的会消失，dispose 后回来。 */
function makeModernAgent(cwd, { known = KNOWN, restrictCalls = [], withGetAll = true } = {}) {
  let denied = new Set()
  const agent = {
    session: { header: { cwd } },
    ctx: {
      tools: {
        ...(withGetAll ? {
          getAll(scope) {
            // 新版要的是 agent 本身，不是 agent.ctx
            if (scope !== agent) throw new Error('getAll(scope): expected the agent')
            return known.filter((name) => !denied.has(name)).map((name) => ({ name, description: 'x', execute() {} }))
          },
        } : {}),
        restrict(options) {
          const names = [...(options?.deny ?? [])]
          if (names.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"')
          restrictCalls.push(options)
          const mine = new Set(names)
          denied = new Set([...denied, ...mine])
          let disposed = false
          return () => {
            if (disposed) return
            disposed = true
            for (const name of mine) denied.delete(name)
          }
        },
      },
    },
    visibleNames() {
      return known.filter((name) => !denied.has(name))
    },
  }
  return agent
}

test('新版宿主：用 getAll(agent) 取清单，命中的规则照样真去 restrict', () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.6,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [{ workspace: 'D:/work/api', groups: [], hide: ['qq_*', 'memory_*'] }],
  })
  const h = makeModernCtx()
  apply(h.ctx, {})
  const agent = makeModernAgent('D:/work/api', { restrictCalls: h.restrictCalls })

  assert.doesNotThrow(() => h.emit(agent))
  assert.equal(h.restrictCalls.length, 1)
  assert.deepEqual(h.restrictCalls[0].deny.sort(), ['memory_save', 'qq_send'])
  assert.equal(agent.visibleNames().includes('qq_send'), false)
})

test('新版宿主二级：hide 后 getAll 少一个，status 报的是当前可见数，show 能放回来', async () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.6,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [],
  })
  const h = makeModernCtx()
  apply(h.ctx, {})
  const agent = makeModernAgent('D:/work/api', { restrictCalls: h.restrictCalls })
  h.emit(agent)
  const tool = h.selfTool()

  const before = await tool.execute({ action: 'status' }, { agent })
  assert.match(before.text, /现在可见 7 个工具/)

  const hidden = await tool.execute({ action: 'hide', tools: ['read'] }, { agent })
  assert.match(hidden.text, /收起了：read/)
  assert.deepEqual(h.restrictCalls.at(-1).deny, ['read'])
  assert.equal(agent.visibleNames().includes('read'), false)

  const during = await tool.execute({ action: 'status' }, { agent })
  assert.match(during.text, /现在可见 6 个工具/)
  assert.match(during.text, /我自己收起来的：read/)

  const shown = await tool.execute({ action: 'show', tools: ['read'] }, { agent })
  assert.match(shown.text, /放回来了：read/)
  assert.equal(agent.visibleNames().includes('read'), true)

  // 再收一次：disposer 没把新一层限制误撤掉
  await tool.execute({ action: 'hide', tools: ['grep'] }, { agent })
  assert.equal(agent.visibleNames().includes('grep'), false)
  assert.equal(agent.visibleNames().includes('read'), true)
})

test('新版宿主二级：只放开某几组时，被自己收起来的工具仍认得、放得回来', async () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.6,
    selfService: { enabled: true, scope: 'groups', groups: ['core'] },
    groups: [{ id: 'core', label: '核心', patterns: ['read', 'grep'] }],
    rules: [],
  })
  const h = makeModernCtx()
  apply(h.ctx, {})
  const agent = makeModernAgent('D:/work/api', { restrictCalls: h.restrictCalls })
  h.emit(agent)
  const tool = h.selfTool()

  const hidden = await tool.execute({ action: 'hide', tools: ['read'] }, { agent })
  assert.match(hidden.text, /收起了：read/)
  // 这时 getAll 已经看不到 read，show 仍须认它是二级范围内的工具
  const shown = await tool.execute({ action: 'show', tools: ['read'] }, { agent })
  assert.match(shown.text, /放回来了：read/)
  assert.equal(agent.visibleNames().includes('read'), true)
})

test('新版宿主：规则点到保留入口 run_code，过滤掉不传给 restrict，其余照藏', () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.9,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [{ workspace: 'D:/work/api', groups: [], hide: ['run_code', 'grep'] }],
  })
  const h = makeModernCtx({ known: [...KNOWN, 'run_code'] })
  apply(h.ctx, {})
  const agent = makeModernAgent('D:/work/api', { known: [...KNOWN, 'run_code'], restrictCalls: h.restrictCalls })

  assert.doesNotThrow(() => h.emit(agent))
  assert.equal(h.restrictCalls.length, 1)
  assert.deepEqual(h.restrictCalls[0].deny, ['grep'])
})

test('新版宿主：工具表接口整个缺失时 fail-open 不炸、不 restrict', () => {
  writeState({
    enforce: true,
    maxHideRatio: 0.6,
    selfService: { enabled: true, scope: 'all', groups: [] },
    groups: [],
    rules: [{ workspace: 'D:/work/api', groups: [], hide: ['grep'] }],
  })
  const h = makeModernCtx({ withGetAll: false })
  apply(h.ctx, {})
  const agent = makeModernAgent('D:/work/api', { withGetAll: false, restrictCalls: h.restrictCalls })

  assert.doesNotThrow(() => h.emit(agent))
  assert.deepEqual(h.restrictCalls, [])
})
