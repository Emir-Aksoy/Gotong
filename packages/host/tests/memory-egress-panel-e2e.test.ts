/**
 * 记忆出口的成员自助面板,端到端:真实的 `serveWeb`、真实的身份库和登录会话、生产用的那个
 * 接线函数(`buildMemoryEgressSurfaces`)。这里测的是「谁能对谁的出口做什么」——
 * 成员只能管自己的;所有者只能吊销;钥匙的明文只出现一次。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Hub, Space } from '@gotong/core'
import { openIdentityStore, type IdentityStore } from '@gotong/identity'
import { FileInboxStore, HumanInboxParticipant } from '@gotong/inbox'
import { serveWeb, type WebServerHandle } from '@gotong/web'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { ButlerUserActivity } from '../src/butler-user-activity.js'
import { FileButlerUserIsolation } from '../src/butler-user-isolation.js'
import { butlerEgressRoot } from '../src/butler-space-dirs.js'
import { HostInboxService } from '../src/inbox-service.js'
import { EgressStore } from '../src/memory-egress-store.js'
import { buildMemoryEgressSurfaces } from '../src/memory-egress-wiring.js'
import { openButlerMemory } from '../src/personal-butler-memory.js'
import { quoted } from './memory-egress-fixtures.js'

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

interface Session { cookie: string; userId: string }

describe('记忆出口:成员自助面板(端到端)', () => {
  let tmp: string
  let memoryRoot: string
  let hub: Hub
  let identity: IdentityStore
  let server: WebServerHandle
  let mia: Session
  let noah: Session
  let owner: Session
  /** 设了它,请求就带这个 Host(模拟部署在一个配置了 allowedHosts 的域名后面)。 */
  let hostHeader: string | undefined

  /** 发一个请求。用 node:http 而不是 fetch:fetch 不让改 Host 头。 */
  function send(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
    const u = new URL(server.url)
    const payload = body === undefined ? undefined : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: u.hostname,
          port: u.port,
          method,
          path,
          headers: {
            ...(hostHeader ? { host: hostHeader } : {}),
            ...headers,
            ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const out = new Headers()
            for (const [k, v] of Object.entries(res.headers)) for (const one of Array.isArray(v) ? v : [v ?? '']) out.append(k, one)
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0, headers: out }))
          })
        },
      )
      req.on('error', reject)
      if (payload !== undefined) req.write(payload)
      req.end()
    })
  }
  const site = (): string => (hostHeader ? `http://${hostHeader}` : server.url)

  async function login(email: string, password: string): Promise<string> {
    const res = await send('POST', '/api/admin/identity/login', { origin: site() }, { email, password })
    if (res.status !== 200) throw new Error(`login failed: ${res.status}`)
    return res.headers.get('set-cookie')!.split(';')[0]!
  }

  /** 带登录状态调一次接口。`origin` 默认是站点自己(浏览器同源请求的样子)。 */
  function api(who: Session | { bearer: string }, method: string, path: string, body?: unknown, origin?: string): Promise<Response> {
    const auth = 'cookie' in who ? { cookie: who.cookie } : { authorization: `Bearer ${who.bearer}` }
    return send(method, path, { ...auth, origin: origin ?? site() }, body)
  }
  const json = async <T = Record<string, unknown>>(res: Response): Promise<T> => (await res.json()) as T

  const MCP_HEADERS = { accept: 'application/json, text/event-stream' }
  /** 用一把钥匙在 MCP 端点上做一次 initialize,返回状态码。 */
  async function mcpStatus(key: string): Promise<number> {
    const res = await send('POST', '/mcp/memory', { ...MCP_HEADERS, authorization: `Bearer ${key}` }, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
    })
    return res.status
  }

  async function mcpSearch(key: string, query: string): Promise<string> {
    const res = await send('POST', '/mcp/memory', { ...MCP_HEADERS, authorization: `Bearer ${key}` }, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search_memory', arguments: { query } },
    })
    return res.text()
  }

  async function boot(opts: { wired?: boolean; rate?: number; allowedHosts?: string[] } = {}): Promise<void> {
    hostHeader = opts.allowedHosts?.[0]
    tmp = await mkdtemp(join(tmpdir(), 'egress-panel-e2e-'))
    memoryRoot = join(tmp, 'butler', 'memory')
    const init = await Space.init(tmp, { name: 'egress-panel-e2e' })
    hub = new Hub({
      space: init.space,
      // 与生产 main.ts 的 suspendNotifier 同一件事:挂起的任务落进身份库,同意时才恢复得了。
      suspendNotifier: (task, by, s) => {
        identity.persistSuspendedTask({
          taskId: task.id,
          agentId: by,
          hubId: 'local',
          originUserId: task.origin?.userId ?? null,
          resumeAt: s.resumeAt,
          state: s.state,
          taskJson: JSON.stringify(task),
        })
      },
    })
    await hub.start()
    const adminToken = (await init.space.createAdmin('Owner')).token
    identity = openIdentityStore({ dbPath: join(tmp, 'identity.sqlite') })
    identity.bootstrap({ adminToken, ownerEmail: 'owner@local', ownerDisplayName: 'Owner' })
    const ownerId = identity.listUsers().find((u) => u.email === 'owner@local')!.id
    identity.setPassword(ownerId, 'owner-strong-password-12')
    const miaId = identity.createUser({ email: 'mia@team.test', displayName: 'Mia', password: 'mia-strong-password', role: 'member' }).id
    const noahId = identity.createUser({ email: 'noah@team.test', displayName: 'Noah', password: 'noah-strong-password', role: 'member' }).id
    await openButlerMemory({ rootDir: memoryRoot, userId: miaId, logger: silent }).remember(quoted('米娅的店租金每月八千'))

    const inbox = new FileInboxStore(tmp)
    inbox.ensureDirs()
    hub.register(new HumanInboxParticipant({ store: inbox }))
    const surfaces =
      opts.wired === false
        ? {}
        : buildMemoryEgressSurfaces({
            hub,
            identity,
            inbox,
            memoryRoot,
            userActivity: new ButlerUserActivity(new FileButlerUserIsolation(memoryRoot)),
            logger: silent,
          })
    server = await serveWeb(hub, {
      host: '127.0.0.1',
      port: 0,
      identity,
      inbox: new HostInboxService({ hub, store: inbox, identity }),
      adminLoginRateLimit: { max: opts.rate ?? 200, windowSec: 60 },
      ...(opts.allowedHosts ? { allowedHosts: opts.allowedHosts } : {}),
      ...surfaces,
    })
    mia = { cookie: await login('mia@team.test', 'mia-strong-password'), userId: miaId }
    noah = { cookie: await login('noah@team.test', 'noah-strong-password'), userId: noahId }
    owner = { cookie: await login('owner@local', 'owner-strong-password-12'), userId: ownerId }
  }

  async function reboot(opts: Parameters<typeof boot>[0]): Promise<void> {
    await server.close()
    identity.close()
    await hub.stop()
    await rm(tmp, { recursive: true, force: true })
    await boot(opts)
  }

  beforeEach(() => boot())
  afterEach(async () => {
    await server.close()
    identity.close()
    await hub.stop()
    await rm(tmp, { recursive: true, force: true })
  })

  it('默认:关着,每个来源都是拒绝,没有钥匙;名单上没有心境和财务', async () => {
    const view = await json<{ available: boolean; enabled: boolean; sources: { id: string; label: string; verdict: string }[]; keys: unknown[]; askAvailable: boolean; limits: Record<string, number> }>(
      await api(mia, 'GET', '/api/me/egress'),
    )
    expect(view).toMatchObject({ available: true, enabled: false, keys: [], askAvailable: true, endpointPath: '/mcp/memory' })
    expect(view.sources.map((s) => s.id)).toEqual(['memory', 'knowledge', 'task', 'dossier', 'life:health', 'life:career', 'life:decisions'])
    expect(view.sources.every((s) => s.verdict === 'deny')).toBe(true)
    expect(view.sources.find((s) => s.id === 'life:health')!.label).toBe('健康档案')
    expect(view.limits).toEqual({
      keysMax: 5,
      keyDefaultDays: 90,
      keyMaxDays: 365,
      callsPerMinute: 30,
      dailyKilobytes: 256,
      windowMinutes: 30,
      asksPerDay: 6,
    })
    expect(await json(await api(mia, 'GET', '/api/me/egress/log'))).toEqual({ rows: [] })
  })

  it('没登录不行;没接这项能力时面板不可用、写接口 503', async () => {
    for (const [method, path] of [['GET', '/api/me/egress'], ['GET', '/api/me/egress/log'], ['PUT', '/api/me/egress/policy'], ['POST', '/api/me/egress/keys']] as const) {
      expect((await send(method, path, { origin: site() })).status).toBe(401)
    }
    await reboot({ wired: false })
    expect(await json(await api(mia, 'GET', '/api/me/egress'))).toEqual({ available: false })
    expect((await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: {} })).status).toBe(503)
    expect((await api(mia, 'POST', '/api/me/egress/keys', { label: 'x' })).status).toBe(503)
    expect((await api(mia, 'GET', '/api/me/egress/log')).status).toBe(503)
  })

  it('保存规则:合法的落盘并读得回;敏感档案、不认识的来源、不认识的档位都被拒绝,盘上不变', async () => {
    const good = { enabled: true, sources: { memory: 'allow', 'life:health': 'ask' } }
    const saved = await api(mia, 'PUT', '/api/me/egress/policy', good)
    expect(saved.status).toBe(200)
    const view = await json<{ enabled: boolean; sources: { id: string; verdict: string }[] }>(saved)
    expect(view.enabled).toBe(true)
    expect(Object.fromEntries(view.sources.filter((s) => s.verdict !== 'deny').map((s) => [s.id, s.verdict]))).toEqual(good.sources)

    for (const bad of [
      { enabled: true, sources: { 'life:finance': 'allow' } },
      { enabled: true, sources: { 'life:mind': 'ask' } },
      { enabled: true, sources: { everything: 'allow' } },
      { enabled: true, sources: { memory: 'always' } },
      { enabled: 'yes', sources: {} },
      'not an object',
    ]) {
      const res = await api(mia, 'PUT', '/api/me/egress/policy', bad)
      expect(res.status).toBe(400)
      expect(await json(res)).toMatchObject({ code: 'invalid_policy', error: expect.any(String) })
    }
    expect((await json<{ error: string }>(await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { 'life:finance': 'allow' } }))).error).toContain('财务')
    // 被拒绝的保存没有改动盘上的规则。
    const after = await json<{ sources: { id: string; verdict: string }[] }>(await api(mia, 'GET', '/api/me/egress'))
    expect(Object.fromEntries(after.sources.filter((s) => s.verdict !== 'deny').map((s) => [s.id, s.verdict]))).toEqual(good.sources)
  })

  it('生成钥匙:明文只在这一次响应里;之后任何接口都拿不到;这把钥匙在出口上能用', async () => {
    await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'allow' } })
    const res = await api(mia, 'POST', '/api/me/egress/keys', { label: '  Claude\u200b 桌面版  ', days: 30 })
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const issued = await json<{ key: string; id: string; label: string; expiresAt: number }>(res)
    expect(issued.key).toMatch(/^amx_/)
    expect(issued.label).toBe('Claude 桌面版')
    expect(Math.round((issued.expiresAt - Date.now()) / 86_400_000)).toBe(30)

    const overviewText = await (await api(mia, 'GET', '/api/me/egress')).text()
    const logText = await (await api(mia, 'GET', '/api/me/egress/log')).text()
    const adminText = await (await api(owner, 'GET', `/api/admin/identity/users/${mia.userId}/credentials`)).text()
    expect(JSON.parse(adminText).credentials.some((c: { id: string }) => c.id === issued.id)).toBe(true)
    for (const text of [overviewText, logText, adminText]) {
      expect(text).not.toContain(issued.key)
      expect(text).not.toContain('amx_')
    }
    expect(JSON.parse(overviewText).keys).toEqual([
      { id: issued.id, label: 'Claude 桌面版', createdAt: expect.any(Number), expiresAt: issued.expiresAt, lastUsedAt: null },
    ])
    expect(await mcpStatus(issued.key)).toBe(200)
    expect(await mcpSearch(issued.key, '租金')).toContain('八千')
    // 用过之后面板上看得到「上次使用」。
    expect((await json<{ keys: { lastUsedAt: number | null }[] }>(await api(mia, 'GET', '/api/me/egress'))).keys[0]!.lastUsedAt).toEqual(expect.any(Number))
  })

  it('有效期和名字的校验;最多五把', async () => {
    for (const body of [{ label: 'x', days: 0 }, { label: 'x', days: 366 }, { label: 'x', days: 1.5 }, { label: 'x', days: '30' }, { label: 42 }]) {
      const res = await api(mia, 'POST', '/api/me/egress/keys', body)
      expect(res.status).toBe(400)
      expect(await json(res)).toMatchObject({ code: 'invalid' })
    }
    // 不填有效期 = 默认 90 天;不填名字 = 默认的名字。
    const plain = await json<{ label: string; expiresAt: number }>(await api(mia, 'POST', '/api/me/egress/keys', {}))
    expect(plain.label).toBe('外部助手')
    expect(Math.round((plain.expiresAt - Date.now()) / 86_400_000)).toBe(90)
    for (let i = 0; i < 4; i++) expect((await api(mia, 'POST', '/api/me/egress/keys', { label: `k${i}` })).status).toBe(201)
    const sixth = await api(mia, 'POST', '/api/me/egress/keys', { label: 'one too many' })
    expect(sixth.status).toBe(409)
    expect(await json(sixth)).toMatchObject({ code: 'limit' })
    expect((await json<{ keys: unknown[] }>(await api(mia, 'GET', '/api/me/egress'))).keys).toHaveLength(5)
    // 上限是每个人各自的。
    expect((await api(noah, 'POST', '/api/me/egress/keys', { label: 'mine' })).status).toBe(201)
  })

  it('成员只看得到、只动得了自己的:别人的规则、钥匙、记录都够不着', async () => {
    await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'allow' } })
    const issued = await json<{ key: string; id: string }>(await api(mia, 'POST', '/api/me/egress/keys', { label: 'Claude' }))
    await mcpSearch(issued.key, '租金')

    // 诺亚看到的是他自己的(空的),请求里塞别人的 id 也没用。
    for (const path of ['/api/me/egress', `/api/me/egress?userId=${mia.userId}`]) {
      expect(await json(await api(noah, 'GET', path))).toMatchObject({ enabled: false, keys: [] })
    }
    expect(await json(await api(noah, 'GET', `/api/me/egress/log?userId=${mia.userId}`))).toEqual({ rows: [] })
    // 诺亚吊销不了米娅的钥匙:与「没有这把钥匙」是同一个回答,钥匙照常可用。
    const stolen = await api(noah, 'DELETE', `/api/me/egress/keys/${issued.id}`)
    expect(stolen.status).toBe(404)
    expect(await mcpStatus(issued.key)).toBe(200)
    // 诺亚改规则只改到自己的。
    await api(noah, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'deny' }, userId: mia.userId })
    expect(await mcpSearch(issued.key, '租金')).toContain('八千')

    // 米娅自己的记录:改规则、生成钥匙、每次读取,都在。
    const rows = (await json<{ rows: { tool: string; outcome: string; label: string; ids?: string[]; query?: string; bytes: number }[] }>(await api(mia, 'GET', '/api/me/egress/log'))).rows
    expect(rows.map((r) => `${r.tool}:${r.outcome}`).reverse()).toEqual(['policy:saved_on', 'key:issued', 'search_memory:ok', 'search_memory:ok'])
    // 每次读取:问了什么、拿到了哪几条、多少字节,成员都看得到。
    expect(rows[0]).toMatchObject({ label: 'Claude', query: '租金', ids: [expect.stringMatching(/^memory:/)] })
    expect(rows[0]!.bytes).toBeGreaterThan(0)
    // 记录里不带钥匙的内部 id 以外的秘密;也不带别人的行。
    expect(JSON.stringify(rows)).not.toContain('amx_')
  })

  it('所有者:看不到别人的规则和记录,不能替别人生成钥匙,但能吊销(应急)', async () => {
    await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'allow' } })
    const issued = await json<{ key: string; id: string }>(await api(mia, 'POST', '/api/me/egress/keys', { label: 'Claude' }))
    // 所有者走成员自助接口,看到的是所有者自己的。
    expect(await json(await api(owner, 'GET', '/api/me/egress'))).toMatchObject({ enabled: false, keys: [] })
    expect(await json(await api(owner, 'GET', '/api/me/egress/log'))).toEqual({ rows: [] })
    // 所有者能替成员生成的只有普通 api key——它在出口上无效。没有任何管理接口能生成出口钥匙。
    const apiKey = await json<{ key: string }>(await api(owner, 'POST', `/api/admin/identity/users/${mia.userId}/api-key`, { label: 'by owner' }))
    expect(apiKey.key).toMatch(/^aipk_/)
    expect(await mcpStatus(apiKey.key)).toBe(401)
    for (const path of [`/api/admin/identity/users/${mia.userId}/egress-key`, `/api/admin/identity/users/${mia.userId}/egress`, '/api/admin/egress']) {
      expect([404, 405]).toContain((await api(owner, 'POST', path, { label: 'x' })).status)
    }
    // 所有者从凭证列表里看得到这把钥匙存在(类型和名字),并且能吊销它。
    const creds = await json<{ credentials: { id: string; kind: string }[] }>(await api(owner, 'GET', `/api/admin/identity/users/${mia.userId}/credentials`))
    expect(creds.credentials.find((c) => c.id === issued.id)).toMatchObject({ kind: 'egress_key' })
    expect(await mcpStatus(issued.key)).toBe(200)
    expect((await api(owner, 'DELETE', `/api/admin/identity/credentials/${issued.id}`)).status).toBe(200)
    expect(await mcpStatus(issued.key)).toBe(401)
    // 普通成员没有这条吊销路。
    const other = await json<{ key: string; id: string }>(await api(mia, 'POST', '/api/me/egress/keys', { label: 'again' }))
    expect([401, 403]).toContain((await api(noah, 'DELETE', `/api/admin/identity/credentials/${other.id}`)).status)
    expect(await mcpStatus(other.key)).toBe(200)
  })

  it('吊销自己的钥匙:立刻失效,它名下的窗口、待批、冷却一并清掉', async () => {
    await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'allow', knowledge: 'ask' } })
    const a = await json<{ key: string; id: string }>(await api(mia, 'POST', '/api/me/egress/keys', { label: 'A' }))
    const b = await json<{ key: string; id: string }>(await api(mia, 'POST', '/api/me/egress/keys', { label: 'B' }))
    const store = new EgressStore({ rootDir: butlerEgressRoot(memoryRoot), logger: silent })
    const later = Date.now() + 600_000
    await store.updateState(mia.userId, (s) => {
      for (const id of [a.id, b.id]) {
        s.windows[id] = { knowledge: later }
        s.cooldowns[id] = { task: later }
        s.asks[id] = { day: '2026-12-30', count: 3 }
        s.pending.push({ itemId: `item-${id}`, key: id, source: 'dossier', askedAt: 1 })
      }
      return { write: true, result: null }
    })

    expect((await api(mia, 'DELETE', `/api/me/egress/keys/${a.id}`)).status).toBe(200)
    expect(await mcpStatus(a.key)).toBe(401)
    expect(await mcpStatus(b.key)).toBe(200)
    const state = await store.readState(mia.userId)
    expect(Object.keys(state.windows)).toEqual([b.id])
    expect(Object.keys(state.cooldowns)).toEqual([b.id])
    expect(Object.keys(state.asks)).toEqual([b.id])
    expect(state.pending.map((p) => p.key)).toEqual([b.id])
    // 再吊销一次:已经没有了。
    expect((await api(mia, 'DELETE', `/api/me/egress/keys/${a.id}`)).status).toBe(404)
    const rows = (await json<{ rows: { tool: string; outcome: string; label: string }[] }>(await api(mia, 'GET', '/api/me/egress/log'))).rows
    expect(rows[0]).toMatchObject({ tool: 'key', outcome: 'revoked', label: 'A' })
  })

  it('配置了可信域名的部署上:别的网站借不了成员的登录状态来改规则或生成钥匙', async () => {
    // 这道闸(Host + Origin 核对)在配置了 allowedHosts 时才开,与 /api/me 其余写接口一样;
    // 没配置时靠的是会话 cookie 的 SameSite。这里确认出口的写接口确实站在这道闸后面。
    await reboot({ allowedHosts: ['hub.test'] })
    const evil = 'https://evil.example'
    expect((await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'allow' } }, evil)).status).toBe(403)
    const stolen = await api(mia, 'POST', '/api/me/egress/keys', { label: 'x' }, evil)
    expect(stolen.status).toBe(403)
    expect(await stolen.text()).not.toContain('amx_')
    expect(await json(await api(mia, 'GET', '/api/me/egress'))).toMatchObject({ enabled: false, keys: [] })
    // 阳性对照:同一个请求从站点自己发出来是通的。
    expect((await api(mia, 'POST', '/api/me/egress/keys', { label: 'x' })).status).toBe(201)
    // 外部 agent 进来的那扇门不在这道闸后面(它不带 Origin,Host 是公网域名)——它只认钥匙。
    const key = identity.issueEgressKey({ userId: mia.userId, label: 'direct' }).key
    await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'allow' } })
    hostHeader = 'whatever.example'
    expect(await mcpStatus(key)).toBe(200)
  })

  it('整条链:官方 SDK 客户端申请 → 成员在 /me 待办里同意 → 同一把钥匙搜得到、读得到', async () => {
    expect((await api(mia, 'PUT', '/api/me/egress/policy', { enabled: true, sources: { memory: 'ask' } })).status).toBe(200)
    const issued = await json<{ key: string }>(await api(mia, 'POST', '/api/me/egress/keys', { label: 'Claude', days: 30 }))
    const client = new Client({ name: 'egress-chain-e2e', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp/memory`), {
        requestInit: { headers: { authorization: `Bearer ${issued.key}` } },
      }),
    )
    const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] }
      return JSON.parse(r.content[0]!.text) as Record<string, unknown>
    }
    try {
      expect(await call('search_memory', { query: '租金' })).toMatchObject({ hits: [], sources: { available: [], requestable: ['memory'] } })
      expect(await call('request_access', { source: 'memory' })).toMatchObject({ status: 'pending' })

      const items = (await json<{ items: { itemId: string; nonDelegable?: boolean; title: string }[] }>(await api(mia, 'GET', '/api/me/inbox'))).items
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ nonDelegable: true, title: '外部助手「Claude」想读你的记忆' })
      const resolve = (who: Session): Promise<Response> =>
        api(who, 'POST', `/api/me/inbox/${items[0]!.itemId}/resolve`, { decision: { kind: 'approval', approved: true } })
      // 别的成员、所有者都替她批不了。
      expect((await resolve(noah)).status).not.toBe(200)
      expect((await resolve(owner)).status).not.toBe(200)
      expect(await call('search_memory', { query: '租金' })).toMatchObject({ hits: [] })
      expect((await resolve(mia)).status).toBe(200)

      const found = (await call('search_memory', { query: '租金' })) as { hits: { id: string; revision: string; excerpt: string }[] }
      expect(found.hits[0]!.excerpt).toContain('八千')
      const page = await call('read_memory', { id: found.hits[0]!.id, revision: found.hits[0]!.revision })
      expect(String(page.excerpt)).toContain('八千')
      expect(await call('request_access', { source: 'memory' })).toMatchObject({ status: 'granted' })
      // 成员在面板上看得到这一串。
      const log = await json<{ rows: { tool: string; outcome: string }[] }>(await api(mia, 'GET', '/api/me/egress/log'))
      expect(log.rows.map((r) => `${r.tool}:${r.outcome}`).reverse()).toEqual([
        'policy:saved_on',
        'key:issued',
        'search_memory:ok',
        'request_access:ask_sent',
        'search_memory:ok',
        'request_access:approved',
        'search_memory:ok',
        'read_memory:ok',
        'request_access:ask_granted',
      ])
    } finally {
      await client.close()
    }
  })

  it('写接口有限流', async () => {
    await reboot({ rate: 3 })
    const statuses: number[] = []
    for (let i = 0; i < 4; i++) statuses.push((await api(mia, 'POST', '/api/me/egress/keys', { label: `k${i}` })).status)
    expect(statuses).toEqual([201, 201, 201, 429])
    // 读接口不受这个限流影响。
    expect((await api(mia, 'GET', '/api/me/egress')).status).toBe(200)
  })
})
