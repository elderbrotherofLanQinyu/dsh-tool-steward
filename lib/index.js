/**
 * dsh-tool-steward —— 插件和功能管家
 *
 * 两级：
 *   一级（设置页，只有人能动）：按工作区给每个会话定上限 —— 哪些工具绝对不给。
 *   二级（会话里，硅基生命自己能动）：在主人给的上限之内，把用不着的工具收起来、
 *        把要用到的放回来。这层由 `tool_steward` 工具提供，只能做减法，越不过上限。
 *
 * 兼容两代 DSH（0.2.2-rc.5 ～ 0.3.x）：
 *   - `agent/created` 载荷是 `{ agent, source, signal }`；
 *   - 旧版可见名从 `agent.ctx.tools.view(agent.ctx).restrictableNames`（Set）取；
 *   - 新版（0.3.0 起）没有 view：`tools.getAll(agent)` 返回当前可见的 ToolDefinition[]，取 .name；
 *   - `agent.ctx.tools.restrict({ deny })` 仍可用，返回 disposer；新版 deny 允许点名尚未出现的工具，
 *     但不许出现保留入口 `run_code`；
 *   - 工具定义 `execute(args, exec)`，`exec.agent` 就是调用它的那个 agent。
 *
 * 两条铁律：只做减法；一次藏太多就拒绝。
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { registerApi } from './api.js'
import { probeCandidates, reportCapabilities } from './capabilities.js'
import { probeDormantTools } from './catalog.js'
import { DEFAULT_GROUPS, DSH_HOME, MAX_RULES, STATE_FILE, cleanGroups, cleanRules, loadState, normalize, patternsOfRule, rememberSeen, saveState } from './store.js'

export const name = 'dsh-tool-steward'
export const inject = ['tools', 'webServer']

/** 版本从 package.json 读：手写常量迟早和它不一致，日志会撒小谎。 */
const VERSION = (() => {
  try {
    return createRequire(import.meta.url)('../package.json').version ?? 'unknown'
  } catch {
    return 'unknown'
  }
})()

const HOME = homedir()
const LOG_FILE = join(DSH_HOME, 'steward-probe.log')
const BOOT_AT = new Date().toISOString()
/**
 * 已安装、但尚未被任何会话激活的休眠工具目录。
 * 来源：插件按 dsh.toolSteward 协议声明的只读目录 + 少量尚未声明的内建兼容适配器（见 catalog.js）。
 * 与「此刻可见」分开：这里只用于设置页识别与分组，不给任何会话解锁、也不假装它已加载。
 */
export const DORMANT_TOOLS = Object.freeze(await probeDormantTools(DSH_HOME))
/** 这个工具本身永远不藏：藏了就没法再调回来。 */
export const SELF_TOOL = 'tool_steward'

/** 每个 agent 的账：主人给的上限（policyDeny）+ 它自己收起来的（selfHide）。 */
const sessions = new WeakMap()

function log(...parts) {
  const line = parts
    .map((p) => {
      if (typeof p === 'string') return p
      try { return JSON.stringify(p) } catch { return String(p) }
    })
    .join(' ')
  try {
    mkdirSync(DSH_HOME, { recursive: true })
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 日志失败不影响插件 */
  }
}

/**
 * 这个作用域现在能看见哪些工具名。两代 DSH 的接口都认：
 *   - 旧版（≤0.2.x）：`tools.view(legacyScope).restrictableNames` 是 Set；
 *   - 新版（0.3.0 起）：没有 view，`tools.getAll(scope)` 返回 ToolDefinition[]，取 .name。
 * 旧接口给 agent 传的是 agent.ctx，新接口传 agent 本身；全局视图旧版传 undefined。
 * 新版 getAll 只报「当前可见」的——被限制收起来的不会再出现，调用方要自己记住全集。
 */
export function toolNamesFor(tools, scope, legacyScope = scope) {
  if (!tools) return []
  let names
  if (typeof tools.view === 'function') {
    try {
      const view = tools.view(legacyScope)
      if (view && view.restrictableNames) names = [...view.restrictableNames]
    } catch {
      names = undefined
    }
  }
  if (names === undefined && typeof tools.getAll === 'function') {
    try {
      const list = scope === undefined ? tools.getAll() : tools.getAll(scope)
      if (Array.isArray(list)) names = list.map((one) => (one && typeof one === 'object' ? one.name : one))
    } catch {
      names = undefined
    }
  }
  return [...new Set((names ?? []).filter((one) => typeof one === 'string' && one !== ''))]
}

/**
 * 目录清单：除了当前可见的工具，也要包括同一作用域里登记过、但当前被限制遮住的工具。
 *
 * DSH 0.3.x 的 getAll(scope) 只回报可见项；部分插件（例如 dsh-ppt）在技能激活后才把工具
 * 注册进某个 agent 自己的层。设置页和保存校验要的是「这台机器上有什么」，不能只看此刻的
 * 可见集，否则被管家自己收起的工具会从目录里消失。names(scope).known 是宿主提供的自省入口；
 * 旧宿主没有它时仍退回 getAll。
 */
export function catalogToolNamesFor(tools, scope, legacyScope = scope) {
  const names = new Set(toolNamesFor(tools, scope, legacyScope))
  if (tools && typeof tools.names === 'function') {
    try {
      const known = tools.names(scope)?.known
      if (known && typeof known[Symbol.iterator] === 'function') {
        for (const one of known) if (typeof one === 'string' && one !== '') names.add(one)
      }
    } catch {
      /* 自省接口取不到就保留可见清单 */
    }
  }
  return [...names]
}

/** 宿主有没有可用的工具清单接口（任一代），且能不能按 agent 限制。 */
function hasToolListing(tools) {
  return !!tools && (typeof tools.view === 'function' || typeof tools.getAll === 'function')
}

/** DSH 保留给程序入口的名字：新版 restrict({deny}) 点名它会直接抛错。 */
const HOST_RESERVED = new Set(['run_code'])

/** 路径/名字匹配：`*` 只在一段内，`**` 跨段；省略即匹配。 */
export function matchPath(pattern, value) {
  if (!pattern) return true
  const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const p = norm(pattern)
  const v = norm(value)
  if (p === '*' || p === '**') return true
  if (p === v) return true
  const rx = new RegExp(
    '^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\u0000/g, '.*') + '$',
  )
  return rx.test(v)
}

/** 第一条命中的规则；没有就 undefined。 */
export function pickRule(rules, cwd) {
  for (const rule of rules) {
    if (matchPath(rule.workspace, cwd)) return rule
  }
  return undefined
}

/** 把 glob 展开成真实工具名（只用于 deny）。 */
export function expandNames(known, patterns) {
  const out = new Set()
  if (!Array.isArray(patterns)) return []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern === '') continue
    for (const name of known) {
      if (matchPath(pattern, name)) out.add(name)
    }
  }
  return [...out]
}

/**
 * 一个功能只能属于一个组：返回被两个以上组同时命中的功能。
 *
 * 组是名单的零件：同一个功能落在两个组里，两条规则就会互相拆台。宁可当场报错，也不猜你想要哪个。
 */
export function overlappingTools(known, groups) {
  const names = Array.isArray(known) ? known : []
  const list = Array.isArray(groups) ? groups : []
  const out = []
  if (names.length === 0) {
    // 没有工具清单时退化：完全相同的模式出现在两个组里才算冲突
    const seen = new Map()
    for (const group of list) {
      for (const pattern of group.patterns) {
        const key = String(pattern).toLowerCase()
        if (!seen.has(key)) seen.set(key, [])
        seen.get(key).push(group.label)
      }
    }
    for (const [pattern, labels] of seen) if (labels.length > 1) out.push({ tool: pattern, groups: labels })
    return out
  }
  for (const name of names) {
    const hit = list.filter((group) => group.patterns.some((pattern) => matchPath(pattern, name)))
    if (hit.length > 1) out.push({ tool: name, groups: hit.map((group) => group.label) })
  }
  return out
}

/** 每个组在这台机器上能匹配到几个工具。
 *  换台机器、装了新插件、删了插件之后，指向不存在的组会变成 0——
 *  设置页拿它把这些“死组”标红，看一眼就知道哪些可以删。 */
export function groupToolHits(known, groups) {
  const names = Array.isArray(known) ? known : []
  const out = {}
  for (const group of Array.isArray(groups) ? groups : []) {
    const patterns = Array.isArray(group.patterns) ? group.patterns : []
    let hits = 0
    for (const name of names) {
      if (patterns.some((pattern) => matchPath(pattern, name))) hits += 1
    }
    out[group.id] = hits
  }
  return out
}

/** 这个功能已经在哪些组里（可以排除一个组）。 */
export function groupsOwning(groups, name, excludeId) {
  const list = Array.isArray(groups) ? groups : []
  return list.filter(
    (group) => (excludeId === undefined || group.id !== excludeId)
      && group.patterns.some((pattern) => matchPath(pattern, name)),
  )
}

/**
 * 没匹配到的模式分两类——这两类以前只报一句 `unknown`，读起来像"规则写错了"，
 * 实际最常见的原因是**插件还没把自己的工具注册进来**（会话建得比插件早一步）。
 *
 *   pending：带通配符（`memory_*`）。现在一个都没匹配到，但这个名字族是"等它出现"的，
 *            不是写错了。晚一步注册时会被补上（见 lateMatch）。
 *   missing：不带通配符的裸名字（`qq_sed`）。DSH 现在没有这个工具——要么拼错，
 *            要么插件没装。这个是真要看一眼的。
 *
 * 判据只能是"有没有通配符"：宿主不告诉插件"以后还会注册哪些名字"，
 * 凭已知清单猜"这个名字永远不会有"就是编。
 */
export function classifyUnmatched(known, patterns) {
  const pending = []
  const missing = []
  const seen = new Set()
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    if (typeof pattern !== 'string' || pattern === '' || seen.has(pattern)) continue
    seen.add(pattern)
    if (expandNames(known, [pattern]).length > 0) continue
    if (pattern.includes('*')) pending.push(pattern)
    else missing.push(pattern)
  }
  return { pending, missing }
}

/**
 * 一次应用的结果：命中哪些工具、哪些名字根本没找到、有没有被护栏拦。
 *
 * 抽成纯函数有两个原因：好测；以及「没找到」和「被拒绝」要能被设置页看见——
 * 以前这两种情况都只是"少做点事"，日志里一行，用户看不到。
 *
 * `unknown` = pending + missing，留着是为了不打断已有的回执与测试。
 */
export function decideApply({ known, patterns, maxHideRatio, enforce }) {
  const matched = []
  const unknown = []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern === '') continue
    const hit = expandNames(known, [pattern])
    if (hit.length === 0) unknown.push(pattern)
    else matched.push(...hit)
  }
  const { pending, missing } = classifyUnmatched(known, unknown)
  if (!enforce) return { denied: [], unknown, pending, missing, refused: null }
  const denied = [...new Set(matched)]
  if (denied.length > 0 && known.length > 0 && denied.length / known.length > maxHideRatio) {
    return { denied: [], unknown, pending, missing, refused: 'ratio' }
  }
  return { denied, unknown, pending, missing, refused: null }
}

/**
 * 晚一步注册进来的工具：会话建好之后才出现的名字，这次该不该补上。
 *
 * 为什么需要它：`agent/created` 那一刻拿到的是"当时注册好的工具"，而有些插件
 * （记忆、提醒这类）比会话晚一步把自己挂上来。规则本来就要藏它们，只是判的时候
 * 它们还不存在——日志里那句 `unknown tool names: ["memory_*"]` 一半是在说这件事。
 *
 * 只补不撤：返回的是"还没藏、但规则本来就要求藏"的名字，调用方并进 policyDeny。
 */
export function lateMatch({ known, patterns, maxHideRatio, already }) {
  const done = new Set(Array.isArray(already) ? already : [])
  const decision = decideApply({ known, patterns, maxHideRatio, enforce: true })
  if (decision.refused === 'ratio') return { add: [], refused: 'ratio' }
  return { add: decision.denied.filter((name) => !done.has(name)), refused: null }
}

/** 一次保存能带的字段。不在这个表里的键一律当没给——设置页的两块各自只发自己那半边。 */
export const SAVE_KEYS = ['enforce', 'verbose', 'maxHideRatio', 'selfService', 'groups', 'rules', 'capabilities', 'seenWorkspaces']

/**
 * 保存前的校验：把「请求体」和「现在的状态」合成下一份状态，或者指出哪里不对。
 *
 * 抽出来的原因：设置页现在分两次存（一级 = 规则 + 组 + 开关；二级 = AI 自己能动的范围），
 * 分段保存最容易出的错是**悄悄把另一半覆盖掉**。所以规则只有一条：
 * 请求体里没提到的字段，一律沿用现状态，绝不回默认值。
 *
 * 返回 { ok, next, saved } 或 { ok: false, error }。纯函数，不写盘。
 */
export function planSave({ state, body, defaults, known }) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '请求体不是对象' }
  }
  const saved = SAVE_KEYS.filter((key) => body[key] !== undefined)
  if (saved.length === 0) {
    return { ok: false, error: '没有要保存的内容（可存的字段：' + SAVE_KEYS.join(' / ') + '）' }
  }
  if (body.rules !== undefined && cleanRules(body.rules) === null) {
    return { ok: false, error: '规则表必须是数组' }
  }
  if (body.groups !== undefined && !Array.isArray(body.groups)) {
    return { ok: false, error: '分组必须是数组' }
  }

  const next = normalize({ ...state, ...body }, defaults)
  if (body.rules !== undefined) next.rules = cleanRules(body.rules)
  if (body.groups !== undefined) next.groups = cleanGroups(body.groups)

  // 规则和二级范围里引用的组，必须真的还在
  const groupIds = new Set(next.groups.map((group) => group.id))
  next.rules = next.rules.map((rule) => ({ ...rule, groups: rule.groups.filter((id) => groupIds.has(id)) }))
  next.selfService = {
    ...next.selfService,
    groups: (Array.isArray(next.selfService?.groups) ? next.selfService.groups : []).filter((id) => groupIds.has(id)),
  }

  const conflicts = overlappingTools(Array.isArray(known) ? known : [], next.groups)
  if (conflicts.length > 0) {
    const first = conflicts.slice(0, 3)
      .map((one) => one.tool + '（' + one.groups.join('、') + '）')
      .join('；')
    return { ok: false, error: '一个功能只能在一个组里，这些功能同时在两个组里：' + first }
  }
  return { ok: true, next, saved }
}

/** 上限 ∪ 自选，永远不含 SELF_TOOL。 */
function maskOf(record) {
  const deny = new Set(record.policyDeny)
  for (const name of record.selfHide) deny.add(name)
  deny.delete(SELF_TOOL)
  for (const reserved of HOST_RESERVED) deny.delete(reserved)
  return [...deny]
}

/** 重新落一次限制：先撤旧的，再按新集合施加。 */
function applyMask(agent, record, verbose) {
  const scoped = agent?.ctx?.tools
  if (!scoped || typeof scoped.restrict !== 'function') return false
  if (typeof record.disposer === 'function') {
    try { record.disposer() } catch { /* 已经撤过就算了 */ }
    record.disposer = undefined
  }
  const deny = maskOf(record)
  if (deny.length === 0) {
    if (verbose) log('[tool-steward] mask cleared')
    return true
  }
  record.disposer = scoped.restrict({ deny })
  if (verbose) log('[tool-steward] mask', JSON.stringify(deny))
  return true
}

/**
 * 一级规则的「只加不减」通道 —— `rule-add`。
 *
 * 为什么会需要它：以前 agent 想让某个工作区收得更紧，唯一的办法是去改 `~/.dsh/steward.json`，
 * 再把这个插件关一次开一次。那等于绕过设置页——一级本该只有主人能动，结果谁有文件权限谁就能动。
 * 给它一条只能加的正门，它就不必撬窗。
 *
 * 硬约束（每一条都是为了「只会更紧」）：
 *   - 只能引用**已有的组**。组名是主人的，这里不新建组、不改名。
 *   - 只往后追加：不改已有条目的工作区、不改顺序、不删任何东西。
 *   - 这个工作区已经被前面的规则接住时不给加——先命中先生效，后面这条永远不会被用到，
 *     加进去只会让人以为加上了。
 */
export function addRule({ args, state, commit, known }) {
  const wanted = String(args?.workspace ?? '').trim()
  if (wanted === '') {
    return { text: '要加得说加给哪个工作区：workspace，比如 D:/work/api，或者 ** 表示"其余全部"。' }
  }
  const wantedGroups = Array.isArray(args?.groups)
    ? args.groups.map((value) => String(value ?? '').trim()).filter((value) => value !== '')
    : []
  const wantedHide = Array.isArray(args?.hide)
    ? args.hide.map((value) => String(value ?? '').trim()).filter((value) => value !== '')
    : []
  if (wantedGroups.length === 0 && wantedHide.length === 0) {
    return { text: '要加就得说加什么：groups（已有的组）或 hide（工具名 / 通配符）。两个都空着，加了等于没加。' }
  }

  const addGroups = []
  const missingGroups = []
  for (const name of wantedGroups) {
    const group = state.groups.find((one) => one.id === name || one.label === name)
    if (!group) {
      missingGroups.push(name)
      continue
    }
    if (!addGroups.includes(group.id)) addGroups.push(group.id)
  }
  if (missingGroups.length > 0) {
    return {
      text: '没有这些组：' + missingGroups.join('、') + '。组是主人建的，我只能用已有的：'
        + (state.groups.length > 0 ? state.groups.map((one) => one.label || one.id).join('、') : '（现在一个组都没有）'),
    }
  }

  // 路径比较：斜杠方向、结尾多一个 / 、大小写都不该算两条规则
  const key = (value) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const index = state.rules.findIndex((rule) => key(rule.workspace) === key(wanted))
  const covering = pickRule(state.rules, wanted)

  const rules = state.rules.map((rule) => ({
    workspace: rule.workspace, groups: rule.groups.slice(), hide: rule.hide.slice(),
  }))
  const labelOf = (id) => state.groups.find((one) => one.id === id)?.label || id
  const already = []
  let target
  let created = false

  if (index >= 0) {
    target = rules[index]
  } else {
    if (covering !== undefined) {
      return {
        text: '这个工作区已经被规则「' + covering.workspace + '」接住了（先命中先生效），后面再加一条永远不会被用到。'
          + '要收紧它，得主人去设置页改那一条——顺序和改法只有主人能定。',
      }
    }
    if (rules.length >= MAX_RULES) {
      return { text: '规则已经有 ' + rules.length + ' 条，到上限了（最多 ' + MAX_RULES + ' 条），加不进去。' }
    }
    target = { workspace: wanted, groups: [], hide: [] }
    rules.push(target)
    created = true
  }

  const addedGroups = []
  for (const id of addGroups) {
    if (target.groups.includes(id)) {
      already.push('组「' + labelOf(id) + '」')
      continue
    }
    target.groups.push(id)
    addedGroups.push(labelOf(id))
  }
  const addedHide = []
  for (const pattern of wantedHide) {
    if (target.hide.includes(pattern)) {
      already.push(pattern)
      continue
    }
    target.hide.push(pattern)
    addedHide.push(pattern)
  }

  if (addedGroups.length + addedHide.length === 0) {
    return { text: '本来就是这样，没改动：' + already.join('、') }
  }

  const result = commit({ rules })
  if (result?.ok !== true) {
    return { text: '写不进规则文件：' + (result?.error ?? '未知错误') + '。这次一个都没加。' }
  }

  log('[tool-steward] rule-add', JSON.stringify({
    workspace: target.workspace, groups: target.groups, hide: addedHide, created,
  }))

  const lines = []
  const parts = []
  if (addedGroups.length > 0) parts.push('组「' + addedGroups.join('」「') + '」')
  if (addedHide.length > 0) parts.push(addedHide.join(', '))
  lines.push((created ? '新建了规则「' + target.workspace + '」，加上：' : '往规则「' + target.workspace + '」里加了：') + parts.join(' + '))
  if (already.length > 0) lines.push('本来就有：' + already.join('、'))

  // 会不会立刻生效，当场说清楚，别让它以为加完就收紧了。
  // 只判**这次新加的裸名字**：组里的名字是主人早就定好的，不该在这里被说成"拼错"。
  if (index >= 0 && covering !== undefined && covering !== state.rules[index]) {
    lines.push('提醒：这个工作区实际由前面的规则「' + covering.workspace + '」接住，这一条的改动不会生效。')
  }
  const { pending, missing } = classifyUnmatched(known, addedHide)
  if (pending.length > 0) lines.push('还没加载、出现后会自动补上：' + pending.join('、'))
  if (missing.length > 0) lines.push('这台机器现在没有这些名字（可能拼错）：' + missing.join('、'))
  if (state.enforce !== true) lines.push('注意：设置页里「真的拦」是关着的，这条规则现在只记日志。')
  lines.push('我只加不删——要删、要改顺序、要换工作区，请主人在设置页里动。')
  lines.push('它只对之后新建的会话生效：这个会话在开头已经判过了。')
  return { text: lines.join('\n') }
}

function registerSelfTool(ctx, getState, setState, commit) {
  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') {
    log('[tool-steward] tools.register 不可用，二级菜单没挂上')
    return
  }

  const dispose = tools.register({
    name: SELF_TOOL,
    description:
      '管理我自己这个会话里可见的工具。\n'
      + '主人给的规则是上限：被规则挡掉的工具，这里放不回来，只能收起更多。\n'
      + 'action=status 看现在有什么、哪些是收起来的；hide 收起（省上下文）；show 放回。\n'
      + '只影响我当前这个会话，不影响别人。\n'
      + 'group-add：只能往已有的组里加工具，不能新建组、不能改名、不能从组里删；'
      + '一个工具只能在一个组里。\n'
      + 'rule-add：给一级规则加限制（workspace + groups/hide）。只能加，不能删、不能改顺序、'
      + '不能把工作区改大改小；工作区已经被别的规则接住时不给加（加了也不会生效）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'hide', 'show', 'group-add', 'rule-add'] },
        group: { type: 'string' },
        tools: { type: 'array', items: { type: 'string' } },
        workspace: { type: 'string', description: 'rule-add：这条规则管哪个工作区（路径，或 ** 表示其余全部）' },
        groups: { type: 'array', items: { type: 'string' }, description: 'rule-add：要勾上的组（组名或组 id，必须是已有的组）' },
        hide: { type: 'array', items: { type: 'string' }, description: 'rule-add：额外要藏的工具名或通配符' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    execute: async (args, exec) => {
      const agent = exec?.agent
      const record = agent ? sessions.get(agent) : undefined
      if (!record) return { text: '这个会话没有登记到管家账上（工具表建立之前就说话了），这次调不动。' }

      const state = getState()
      const scoped = agent.ctx.tools
      const live = toolNamesFor(scoped, agent, agent.ctx)
      const visible = new Set(live)
      // 新版 getAll 只报现在看得见的；自己收起来的那些不在里面，
      // 但 show 和分组范围还要认它们，所以把建会话时记下的全集并回来。
      const recorded = Array.isArray(record.knownNames) ? record.knownNames : []
      const known = [...new Set([...recorded, ...live])]
      const requested = Array.isArray(args?.tools)
        ? args.tools.map((n) => String(n ?? '').trim()).filter((n) => n !== '')
        : []
      const action = String(args?.action ?? 'status')

      if (action === 'status') {
        return {
          text: '现在可见 ' + visible.size + ' 个工具。\n'
            + '主人规则挡住、我放不回来的：' + (record.policyDeny.length ? record.policyDeny.join(', ') : '（没有）') + '\n'
            + '我自己收起来的：' + (record.selfHide.size ? [...record.selfHide].join(', ') : '（没有）'),
        }
      }

      if (state.selfService?.enabled !== true) {
        return { text: '主人在设置里关掉了「二级」开关，这次不动。' }
      }
      // 二级范围：全放开，或只放开某几组。
      let allowedNames = null
      if (state.selfService.scope === 'groups') {
        const patterns = []
        const wanted = new Set(Array.isArray(state.selfService.groups) ? state.selfService.groups : [])
        for (const group of state.groups) if (wanted.has(group.id)) patterns.push(...group.patterns)
        allowedNames = new Set(expandNames(known, patterns))
      }

      if (requested.length === 0 && action !== 'rule-add') return { text: '没说动哪个工具，什么都没改。' }

      if (action === 'rule-add') {
        return addRule({ args, state, commit, known })
      }

      if (action === 'group-add') {
        const wanted = String(args?.group ?? '').trim()
        if (wanted === '') return { text: '要说加到哪个组。' }
        const group = state.groups.find((one) => one.id === wanted || one.label === wanted)
        if (!group) {
          return {
            text: '没有这个组：' + wanted + '。组名得由主人在设置页里建，我只能往已有的组里加。',
          }
        }
        const added = []
        const already = []
        const busy = []
        const missing = []
        for (const name of requested) {
          if (!visible.has(name)) { missing.push(name); continue }
          if (groupsOwning([group], name).length > 0) { already.push(name); continue }
          const owners = groupsOwning(state.groups, name, group.id)
          if (owners.length > 0) {
            busy.push(name + '（已经在「' + owners.map((one) => one.label).join('、') + '」里）')
            continue
          }
          group.patterns.push(name)
          added.push(name)
        }
        if (added.length > 0) {
          try {
            setState(saveState(state))
          } catch (error) {
            return { text: '写不进规则文件：' + (error?.message ?? error) + '。这次一个都没加。' }
          }
        }
        log('[tool-steward] group-add', group.id, JSON.stringify(added))
        const lines = []
        lines.push(added.length ? '加进「' + group.label + '」：' + added.join(', ') : '没有加进去任何工具。')
        if (already.length) lines.push('本来就在这个组里：' + already.join(', '))
        if (busy.length) lines.push('没动：' + busy.join('；'))
        if (missing.length) lines.push('不存在的工具：' + missing.join(', '))
        return { text: lines.join('\n') }
      }

      if (action === 'hide') {
        const done = []
        const skipped = []
        for (const name of requested) {
          if (name === SELF_TOOL) { skipped.push(name + '（不能藏自己）'); continue }
          if (HOST_RESERVED.has(name)) { skipped.push(name + '（DSH 保留入口，藏不了）'); continue }
          if (!visible.has(name)) { skipped.push(name + '（本来就看不到）'); continue }
          if (allowedNames !== null && !allowedNames.has(name)) { skipped.push(name + '（不在二级范围）'); continue }
          record.selfHide.add(name)
          done.push(name)
        }
        applyMask(agent, record, state.verbose)
        log('[tool-steward] self hide', JSON.stringify(done))
        return {
          text: (done.length ? '收起了：' + done.join(', ') : '没有收到任何工具。')
            + (skipped.length ? '\n没动：' + skipped.join(', ') : ''),
        }
      }

      const done = []
      const refused = []
      for (const name of requested) {
        if (record.policyDeny.includes(name)) { refused.push(name + '（主人规则挡住，放不回来）'); continue }
        if (allowedNames !== null && !allowedNames.has(name)) { refused.push(name + '（不在二级范围）'); continue }
        if (record.selfHide.delete(name)) done.push(name)
        else refused.push(name + '（本来就没收起来）')
      }
      applyMask(agent, record, state.verbose)
      log('[tool-steward] self show', JSON.stringify(done))
      return {
        text: (done.length ? '放回来了：' + done.join(', ') : '没有放回任何工具。')
          + (refused.length ? '\n没动：' + refused.join(', ') : ''),
      }
    },
  })

  ctx.effect(() => dispose, 'dsh-tool-steward: self service tool')
  log('[tool-steward] 二级菜单已挂上：', SELF_TOOL)
}


/** 外部能力（不是 DSH 插件，但想让人在管家页一眼看到）的状态探测。
 *  探什么完全由配置的 capabilities 决定，插件里不留任何本机路径/端口。 */
async function capabilityReport(capabilities) {
  try {
    return await reportCapabilities(capabilities)
  } catch {
    return []
  }
}

/** DSH 把工作区落在 <dsh home>/storages/workspace.json；注册表读不到时就翻这个。 */
function workspacesFromStorage() {
  const home = DSH_HOME
  try {
    const doc = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
    const table = doc?.tables?.workspaces ?? {}
    const ids = Array.isArray(doc?.global?.workspaceIds) ? doc.global.workspaceIds : Object.keys(table)
    const list = []
    for (const id of ids) {
      const item = table[id]
      if (!item || typeof item.path !== 'string' || item.path === '') continue
      list.push({ id: String(id), title: String(item.title ?? ''), path: item.path })
    }
    return list
  } catch {
    return []
  }
}

/** DSH 里已经有的工作区（不是「见过的」）：先问注册表，问不到就翻存储文件。 */
function listWorkspaces(ctx) {
  try {
    let registry
    try {
      registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    } catch {
      registry = undefined
    }
    if (registry && typeof registry.list === 'function') {
      const list = registry
        .list()
        .map((item) => ({
          id: String(item?.id ?? ''),
          title: String(item?.title ?? ''),
          path: String(item?.path ?? ''),
        }))
        .filter((item) => item.path !== '')
      if (list.length > 0) return dedupeWorkspaces(list)
    }
  } catch {
    /* 落到下面读文件 */
  }
  return dedupeWorkspaces(workspacesFromStorage())
}

function dedupeWorkspaces(list) {
  const seen = new Set()
  return list.filter((item) => {
    if (seen.has(item.path)) return false
    seen.add(item.path)
    return true
  })
}
/** 当前活着的 agent。宿主没有 agents 服务或测试桩没给时退回空表，不影响全局视图。 */
function liveAgents(ctx) {
  try {
    const registry = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents
    const list = typeof registry?.list === 'function' ? registry.list() : []
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * 这台机器当前可发现的全部工具名 = 全局层 ∪ 每个活动会话自己的层。
 *
 * 为什么不能只问全局层：dsh-ppt 1.3.2 为了防止未加载技能时误用 PPT 工具，只在某个会话成功
 * 加载 dsh-ppt 技能后，才把 13 个 ppt_* 注册到该会话的 agent.ctx.tools。这些定义有意不进
 * 全局层，所以插件管家的全局 getAll() 永远看不到，组里就一直显示「没有匹配到工具」。
 * 会话级清单要拿 agent 本身去问该会话的 scoped tools；names(scope).known 还能把被限制藏起来
 * 的项算进目录。还没被任何会话激活的（如刚重启后的 dsh-ppt）来自 DORMANT_TOOLS 的已安装探测。
 * 这里只读目录，不改变任何会话实际可见的工具。
 */
export function liveToolNames(ctx) {
  const names = new Set()
  try {
    for (const one of catalogToolNamesFor(ctx?.tools)) names.add(one)
  } catch {
    /* 全局清单取不到时仍可尝试会话清单 */
  }
  for (const agent of liveAgents(ctx)) {
    try {
      const scoped = agent?.ctx?.tools
      if (!hasToolListing(scoped)) continue
      for (const one of catalogToolNamesFor(scoped, agent, agent.ctx)) names.add(one)
    } catch {
      /* 某个作用域正在销毁 / 查询失败，不影响其它作用域 */
    }
  }
  for (const one of DORMANT_TOOLS) names.add(one)
  return [...names]
}

export function apply(ctx, rawConfig) {
  const defaults = normalize(rawConfig, {})
  const loaded = loadState(defaults)
  let state = loaded.state
  let fromFile = loaded.fromFile
  let loadError = loaded.error
  let knownTools = []
  let toolsSeenAt = null
  /** 重新扫全局层和各活动会话；目录真的变了才更新时间。 */
  function refreshCatalog() {
    const live = liveToolNames(ctx)
    if (live.length === 0) return []
    const sorted = live.slice().sort()
    if (sorted.join('\n') !== knownTools.join('\n')) {
      knownTools = sorted
      toolsSeenAt = new Date().toISOString()
    }
    return sorted
  }
  // 宿主到底给不给 tools.view / restrict：第一次建会话就知道了，设置页要能据此报警
  let toolsApiSeen = null
  // 最近 20 次应用的回执，只放内存（这是运行态，不是配置）
  const recent = []
  const pushRecent = (receipt) => {
    recent.push(receipt)
    while (recent.length > 20) recent.shift()
  }

  // 启动就先取一遍：以前要等第一个新会话才有清单，热重载之后清单就空了，
  // 设置页的「从现成的工具里挑」会变成永远点不动的死按钮。
  ;(() => {
    refreshCatalog()
  })()

  log('[tool-steward] loaded ' + VERSION + '; enforce=', state.enforce, 'rules=', state.rules.length, 'fromFile=', fromFile, 'selfService=', state.selfService.enabled, 'tools=', knownTools.length, 'dormant=', DORMANT_TOOLS.length)

  /**
   * 校验 + 落盘。设置页的「保存一级 / 保存二级」和 agent 的 rule-add 都走这一条，
   * 免得两处对"什么叫合法"各说一套。
   */
  function commit(body) {
    const live = refreshCatalog()
    const plan = planSave({ state, body, defaults, known: live.length > 0 ? live : knownTools })
    if (plan.ok !== true) return plan
    try {
      state = saveState(plan.next)
      fromFile = true
    } catch (error) {
      return { ok: false, error: `写入失败：${error?.message ?? error}` }
    }
    log('[tool-steward] saved', JSON.stringify(plan.saved), '; enforce=', state.enforce, 'rules=', state.rules.length)
    return { ok: true, saved: plan.saved }
  }

  registerApi(ctx, {
    capabilities: () => capabilityReport(state.capabilities),
    candidates: () => probeCandidates(state.capabilities).catch(() => []),
    workspaces: () => listWorkspaces(ctx),
    tools: () => refreshCatalog(),
    get() {
      const live = refreshCatalog()
      return {
        state,
        groups: state.groups,
        tools: knownTools,
        dormantTools: DORMANT_TOOLS.slice(),
        toolsSeenAt,
        defaults,
        source: { file: STATE_FILE, fromFile, bootAt: BOOT_AT, version: VERSION },
        loadError,
        hasToolsApi: toolsApiSeen,
        groupHits: groupToolHits(live.length > 0 ? live : knownTools, state.groups),
        recent: recent.slice(),
      }
    },
    save(body) {
      const result = commit(body)
      return result.ok === true ? { ok: true, saved: result.saved } : { ok: false, error: result.error }
    },
  })

  /** 晚注册复查用的定时器：插件卸载时一起撤掉，别在别人进程里留活口。 */
  const timers = new Set()
  function later(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      try {
        fn()
      } catch (error) {
        log('[tool-steward] late check failed:', error?.message)
      }
    }, ms)
    if (typeof timer?.unref === 'function') timer.unref()
    timers.add(timer)
    return timer
  }
  ctx.effect(
    () => () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
    'dsh-tool-steward: late checks',
  )

  /**
   * 会话建好之后，可能有插件才把工具注册进来（记忆、提醒这类就是）。
   * 那一刻的判决已经做了，规则里那些"还没出现"的名字要在它们出现后补上——
   * 只补不撤：已经藏的不动，只把新出现的、规则本来就要藏的加进去。
   */
  function lateFix(agent, record, delay) {
    if (state.enforce !== true) return
    if (!Array.isArray(record.patterns) || record.patterns.length === 0) return
    const scoped = agent?.ctx?.tools
    const known = hasToolListing(scoped) ? catalogToolNamesFor(scoped, agent, agent.ctx) : []
    const { add, refused } = lateMatch({
      known,
      patterns: record.patterns,
      maxHideRatio: state.maxHideRatio,
      already: record.policyDeny,
    })
    if (refused === 'ratio') {
      log('[tool-steward] late check REFUSED (ratio) after', delay, 'in', record.cwd)
      return
    }
    if (add.length === 0) return
    record.policyDeny = record.policyDeny.concat(add)
    applyMask(agent, record, state.verbose)
    log('[tool-steward] late register:', JSON.stringify(add), '→ applied in', record.cwd, `(${delay})`)
    pushRecent({
      at: new Date().toISOString(),
      cwd: record.cwd,
      rule: record.rule,
      known: known.length,
      denied: add.slice(),
      unknown: [],
      pending: [],
      missing: [],
      refused: null,
      late: true,
    })
  }

  // 动态注册进会话自有层的工具（例如技能门控插件后挂出来的工具）不受 restrict 的 inherited 过滤，
  // 所以再落一道执行闸：哪怕宿主仍把它列在工具表里，被管家收起的名字也不许真的跑起来。
  if (ctx.tools && typeof ctx.tools.guard === 'function') {
    try {
      ctx.tools.guard((exec) => {
        const record = exec?.agent ? sessions.get(exec.agent) : undefined
        const toolName = String(exec?.name ?? '')
        if (!record || toolName === '') return undefined
        if (!maskOf(record).includes(toolName)) return undefined
        return {
          reason: '工具「' + toolName + '」已被插件管家在当前工作区收起，本次调用被拦下。',
          info: { name: 'ToolStewardDenied', code: 'TOOL_STEWARD_DENIED' },
        }
      })
    } catch (error) {
      log('[tool-steward] guard unavailable:', error?.message)
    }
  }

  registerSelfTool(ctx, () => state, (next) => { state = next }, commit)

  // 插件可能在会话建立很久之后才注册工具（典型：技能/动作被激活后才把工具挂出来）。
  // 建会话时的 2s / 8s 复查等不到这种晚注册，于是盯着宿主的 tools/change 再复查一次目录与规则。
  let refreshQueued = false
  ctx.on('tools/change', () => {
    if (refreshQueued) return
    refreshQueued = true
    later(() => {
      refreshQueued = false
      try {
        refreshCatalog()
        for (const agent of liveAgents(ctx)) {
          const record = sessions.get(agent)
          if (record) lateFix(agent, record, 'tools/change')
        }
      } catch (error) {
        log('[tool-steward] tools/change refresh failed:', error?.message)
      }
    }, 0)
  })

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? payload
    try {
      const header = agent?.session?.header ?? {}
      const cwd = String(header.cwd ?? '')
      if (cwd === '') {
        log('[tool-steward] no cwd on session header; skip')
        return
      }

      const scoped = agent?.ctx?.tools
      const known = hasToolListing(scoped) ? catalogToolNamesFor(scoped, agent, agent.ctx) : []
      if (known.length > 0) refreshCatalog()

      // 记下这个工作区，设置页就能做下拉，省得手打路径
      const seen = rememberSeen(state.seenWorkspaces, cwd)
      if (seen[0] && seen[0].path !== (state.seenWorkspaces[0] && state.seenWorkspaces[0].path)) {
        state.seenWorkspaces = seen
        try {
          saveState(state)
        } catch {
          /* 记不住不影响判定 */
        }
      }

      const hasToolsApi = !!(scoped && typeof scoped.restrict === 'function' && hasToolListing(scoped))
      toolsApiSeen = hasToolsApi

      const rule = pickRule(state.rules, cwd)
      const patterns = rule ? patternsOfRule(rule, state.groups) : []
      const decision = decideApply({ known, patterns, maxHideRatio: state.maxHideRatio, enforce: state.enforce })

      // 宿主不给 tools API 时不是"没规则"，是"根本用不了"——这两种要分开记
      const refused = hasToolsApi ? decision.refused : 'no-tools-api'
      const policyDeny = refused === null ? decision.denied.filter((one) => !HOST_RESERVED.has(one)) : []

      const record = { cwd, rule: rule ? rule.workspace : null, patterns, policyDeny, selfHide: new Set(), disposer: undefined, knownNames: known.slice() }

      sessions.set(agent, record)
      pushRecent({
        at: new Date().toISOString(),
        cwd,
        rule: rule ? rule.workspace : null,
        known: known.length,
        denied: policyDeny.slice(),
        unknown: decision.unknown,
        pending: decision.pending,
        missing: decision.missing,
        refused,
      })

      if (policyDeny.length > 0) {
        applyMask(agent, record, true)
        log('[tool-steward] policy applied', JSON.stringify(policyDeny), 'to', cwd)
      } else if (refused === 'ratio') {
        log('[tool-steward] REFUSED (ratio): would hide', decision.denied.length, 'of', known.length, 'tools in', cwd)
      } else if (refused === 'no-tools-api') {
        log('[tool-steward] host has no tools.view/restrict; nothing applied in', cwd)
      } else if (decision.missing.length > 0) {
        // 裸名字对不上：这是真要看一眼的（拼错，或插件没装）
        log('[tool-steward] rule names nothing on this machine:', JSON.stringify(decision.missing), 'cwd=', cwd)
      } else if (state.verbose) {
        log('[tool-steward] no policy deny for', cwd)
      }
      if (state.enforce === true && decision.pending.length > 0) {
        // 通配符一族还没出现：不是写错，是插件可能还没注册。挂两次复查，出现就补上。
        log('[tool-steward] not registered yet:', JSON.stringify(decision.pending), 'cwd=', cwd, '— will recheck')
        later(() => lateFix(agent, record, 2000), 2000)
        later(() => lateFix(agent, record, 8000), 8000)
      }
    } catch (error) {
      log('[tool-steward] error:', error?.message)
    }
  })
}