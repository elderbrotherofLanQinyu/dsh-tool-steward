/**
 * 设置页接口的准入测试：DSH 0.3.x 上 connection.admit 必须从声明过
 * connection.authentication 的子作用域调用，否则会被 fail-closed 兜成 403。
 * 这里用一个「在根 ctx 上会抛、在子作用域里能通」的假宿主复现那次故障。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'steward-api-'))
const { admissionOf, connectionScope, registerApi } = await import('../lib/api.js')

const request = () => ({
  method: 'GET',
  url: '/api/steward/state',
  headers: { host: '127.0.0.1:55388' },
  socket: { encrypted: false },
})

/** 模拟新版宿主：根 fiber 读到的 connection.admit 会抛 inject 错；声明过依赖的子作用域里正常。 */
function makeHost({ answer = { peer: { principal: { kind: 'owner' } } } } = {}) {
  const calls = []
  const connection = {
    admit(req) {
      calls.push(req)
      return answer
    },
  }
  const server = { register() { return () => {} } }
  const badConnection = {
    admit() {
      throw new Error('cannot get property "connection.authentication" without inject')
    },
  }
  const ctx = {
    injected: [],
    get(name) {
      if (name === 'webServer') return server
      if (name === 'connection') return badConnection
      return undefined
    },
    inject(deps, cb) {
      this.injected.push(deps)
      const child = {
        get(name) {
          if (name === 'connection') return connection
          return undefined
        },
      }
      this.child = child
      return cb(child)
    },
  }
  return { ctx, calls }
}

test('admissionOf：根 ctx 上 admit 抛 inject 错时 fail-closed 成 403（复现旧故障）', () => {
  const { ctx } = makeHost()
  assert.equal(admissionOf(ctx, request()), 403)
})

test('admissionOf：从声明过依赖的子作用域调用，新版宿主放行 owner', () => {
  const { ctx, calls } = makeHost()
  const scoped = connectionScope(ctx)
  assert.ok(scoped(), 'inject 回调应给到子作用域')
  assert.deepEqual(ctx.injected[0], ['connection', 'connection.authentication'])
  assert.equal(admissionOf(ctx, request(), scoped()), 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].url, 'http://127.0.0.1:55388/api/steward/state')
})

test('admissionOf：宿主拒绝的状态码原样传回；非 owner 的 principal 不给过', () => {
  const refused = makeHost({ answer: { rejection: 401 } })
  assert.equal(admissionOf(refused.ctx, request(), connectionScope(refused.ctx)()), 401)
  const stranger = makeHost({ answer: { peer: { principal: { kind: 'guest' } } } })
  assert.equal(admissionOf(stranger.ctx, request(), connectionScope(stranger.ctx)()), 403)
  const empty = makeHost({ answer: null })
  assert.equal(admissionOf(empty.ctx, request(), connectionScope(empty.ctx)()), 403)
})

test('admissionOf：旧版 requestRejection 路径不改，返回数字就用它', () => {
  const ctx = { get(name) { return name === 'connection' ? { requestRejection: () => undefined } : undefined } }
  assert.equal(admissionOf(ctx, request()), 0)
  const denied = { get(name) { return name === 'connection' ? { requestRejection: () => 403 } : undefined } }
  assert.equal(admissionOf(denied, request()), 403)
})

test('registerApi：路由里走的是注入过的子作用域，GET /state 能拿到 200', async () => {
  let caught
  const connection = { admit() { return { peer: { principal: { kind: 'owner' } } } } }
  const server = {
    register(route) {
      caught = route
      return () => {}
    },
  }
  const injected = []
  const ctx = {
    get(name) {
      if (name === 'webServer') return server
      if (name === 'connection') return { admit() { throw new Error('cannot get property "connection.authentication" without inject') } }
      return undefined
    },
    inject(deps, cb) {
      injected.push(deps)
      return cb({ get(name) { return name === 'connection' ? connection : undefined } })
    },
    effect(fn) {
      return fn()
    },
  }
  registerApi(ctx, {
    capabilities: async () => [],
    candidates: async () => [],
    workspaces: () => [],
    tools: () => ['bash'],
    get: () => ({ enforce: true, rules: [] }),
    save: () => ({ ok: true, saved: [] }),
  })
  assert.ok(caught, 'webServer.register 应被调用')
  assert.equal(injected.length, 1)
  assert.match(caught.path, /api\/steward/)

  const req = Object.assign(new EventEmitter(), request())
  const res = { code: 0, body: '', writeHead(code) { this.code = code }, end(body) { this.body = body } }
  await caught.handler(req, res)
  assert.equal(res.code, 200)
  assert.equal(JSON.parse(res.body).enforce, true)
})
