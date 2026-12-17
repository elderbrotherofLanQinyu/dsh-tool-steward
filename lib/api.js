/**
 * api.js —— 设置页的同源接口（/api/steward/*）。
 *
 *   GET  /api/steward/workspaces → DSH 里已经存在的工作区（id/标题/路径）
 *   GET  /api/steward/tools      → 当前全局视图里的工具名（不依赖新会话）
 *   GET  /api/steward/state  → 当前规则 + 生效来源
 *   POST /api/steward/save   → 校验后落盘，立刻对**新会话**生效
 *
 * `/save` 是**分段**的：请求体里带哪些字段就只改哪些（`rules` / `groups` / `selfService` …），
 * 没带的字段沿用现状态。设置页的「一级」和「二级」各有自己的保存按钮，互相不覆盖。
 * 返回里的 `saved` 说明这次到底存了哪几段。
 *
 * 只跟浏览器（lib/client.js）走同源 HTTP，不碰 RPC。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { DSH_HOME } from './store.js'

export const API_PREFIX = '/api/steward'

/**
 * 问一次宿主的准入校验：这个请求该不该放进来。
 *
 * 为什么必须有这一步：`webServer.register` 只负责把 handler 挂上，它**不做** Host/Origin
 * 围栏、也不检查浏览器登录态——宿主自己的 API 是在 `webserver/authorize` 那一层拦的。
 * 插件直接 register 就是一条裸路由：谁只要能连上这个端口，就能读规则、改规则。
 * 维护者在 awesome-dsh-plugin 的 PR 里点过这一条，这里是正面回答。
 *
 * 两个版本的接口都要认（都在 dshmarket 里见过）：
 *   - 0.2.3 之前：`connection.requestRejection(request)` → 状态码 | undefined
 *   - 0.2.3 起：`connection.admit({method, headers, socket, url})` → {peer} | {rejection} | undefined
 *
 * 0.2.3 起还要多一层：`admit()` 内部会读它自己的 `connection.authentication` 子服务，
 * 而 cordis 是按**调用方所在的 fiber** 解析服务属性的。插件自己的 ctx 只声明了 tools/webServer，
 * 直接拿它读到的 connection 去 admit，会抛 "cannot get property connection.authentication without inject"，
 * 再被这里的 fail-closed 兜成 403——2026-12-17 升到 DSH 0.3.0-rc.3 后设置页全灭就是这个。
 * 所以要用 `ctx.inject(['connection','connection.authentication'], child => …)` 开一个声明过的子作用域，
 * 之后每次请求都从这个子作用域取 connection（dshmarket 的 #1299 也是这么修的）。
 *
 * 返回值：0 = 放行；非 0 = 用这个状态码拒掉。
 * **失败要关紧**（fail closed）：校验自己抛异常时返回 403，不返回 0——
 * 否则宿主的一个 bug 就变成了「路由彻底裸奔」。
 *
 * @param scopedCtx 声明过 connection.authentication 的子作用域；拿不到时退回旧路径（老宿主不需要它）
 */
export function admissionOf(ctx, request, scopedCtx) {
  let connection
  const source = scopedCtx ?? ctx
  try {
    connection = source && typeof source.get === 'function' ? source.get('connection') : undefined
  } catch {
    connection = undefined
  }
  if (connection === undefined || connection === null) {
    // 新宿主上 connection 服务还没起来时不能放行；没有这个服务的旧宿主才退回旧行为
    return scopedCtx !== undefined ? 503 : 0
  }

  try {
    if (typeof connection.requestRejection === 'function') {
      const status = connection.requestRejection.call(connection, request)
      return typeof status === 'number' ? status : 0
    }
    if (typeof connection.admit === 'function') {
      const host = request.headers?.host ?? 'localhost'
      const scheme = request.socket?.encrypted === true ? 'https' : 'http'
      let url
      try {
        url = new URL(request.url ?? '/', `${scheme}://${host}`).href
      } catch {
        url = `${scheme}://localhost/`
      }
      const answer = connection.admit.call(connection, {
        method: request.method ?? 'GET',
        headers: request.headers,
        socket: request.socket,
        url,
      })
      if (typeof answer?.rejection === 'number') return answer.rejection
      if (answer && typeof answer === 'object') {
        const kind = answer.peer?.principal?.kind
        // 准入只认宿主本人；别种 principal（如果将来有）不给碰管家的规则
        if (typeof kind === 'string' && kind !== 'owner') return 403
        if (answer.peer) return 0
      }
      return answer === undefined || answer === null ? 403 : 0
    }
  } catch {
    return 403
  }
  return 0
}

/**
 * 开一个声明过 connection + connection.authentication 的子作用域，返回取值函数。
 * cordis 在依赖就绪时回调；插件卸载时子作用域跟着释放，不另留活口。
 */
export function connectionScope(ctx) {
  let scoped
  try {
    if (ctx && typeof ctx.inject === 'function') {
      ctx.inject(['connection', 'connection.authentication'], (child) => {
        scoped = child
        return () => {
          if (scoped === child) scoped = undefined
        }
      })
    }
  } catch {
    scoped = undefined
  }
  return () => scoped
}

function note(message) {
  try {
    appendFileSync(
      join(DSH_HOME, 'steward-probe.log'),
      `${new Date().toISOString()} [steward/api] ${message}\n`,
      'utf8',
    )
  } catch {
    /* 记日志失败不该制造新故障 */
  }
}

function sendJson(res, code, data) {
  try {
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(data))
  } catch {
    /* 连接已断就算了 */
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('error', () => resolve({}))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        resolve({})
      }
    })
  })
}

/**
 * @param ctx 插件上下文
 * @param controller { get(): state, save(raw): {ok, error?} }
 */
export function registerApi(ctx, controller) {
  const scoped = connectionScope(ctx)
  let server
  try {
    server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  } catch {
    server = undefined
  }
  if (!server) server = ctx.webServer
  if (!server || typeof server.register !== 'function') {
    note('webServer 不可用，接口没注册')
    return
  }

  const dispose = server.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const route = (req.url ?? '').split('?')[0].slice(API_PREFIX.length) || '/'
      try {
        // 先过宿主的准入校验，再谈业务（从声明过依赖的子作用域里取 connection）
        const refused = admissionOf(ctx, req, scoped())
        if (refused !== 0) {
          note(`refused ${req.method} ${route} → ${refused}`)
          return sendJson(res, refused, {
            ok: false,
            error: refused === 401 ? '需要先登录 DSH 才能用这个接口。' : '宿主拒绝了这次请求。',
          })
        }
        if (route === '/capabilities' && req.method === 'GET') {
          const items = typeof controller.capabilities === 'function' ? await controller.capabilities() : []
          const candidates = typeof controller.candidates === 'function' ? await controller.candidates() : []
          return sendJson(res, 200, { ok: true, items, candidates })
        }
        if (route === '/workspaces' && req.method === 'GET') {
          const items = typeof controller.workspaces === 'function' ? controller.workspaces() : []
          return sendJson(res, 200, { ok: true, items })
        }
        if (route === '/tools' && req.method === 'GET') {
          const items = typeof controller.tools === 'function' ? controller.tools() : []
          return sendJson(res, 200, { ok: true, items })
        }
        if (route === '/state' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, ...controller.get() })
        }
        if (route === '/save' && req.method === 'POST') {
          const body = await readBody(req)
          const result = controller.save(body)
          if (result.ok !== true) return sendJson(res, 400, { ok: false, error: result.error })
          return sendJson(res, 200, { ok: true, saved: result.saved, ...controller.get() })
        }
        return sendJson(res, 404, { ok: false, error: `unknown route: ${route}` })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
      }
    },
  })

  if (typeof dispose === 'function') ctx.effect(() => dispose, 'dsh-tool-steward: api route')
  note(`registered at ${API_PREFIX}`)
  // 记一行能力探测：宿主的准入校验到底长什么样，出问题时这是第一手证据
  try {
    const conn = (scoped() ?? ctx).get('connection')
    note(
      `admission: ${conn === undefined ? 'no connection' : ''}` +
        `${typeof conn?.requestRejection === 'function' ? ' requestRejection' : ''}` +
        `${typeof conn?.admit === 'function' ? ' admit' : ''}`,
    )
  } catch {
    /* 探测失败不影响主流程 */
  }
}