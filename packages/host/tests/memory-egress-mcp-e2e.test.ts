/**
 * 记忆出口的协议面,端到端:真实的 `serveWeb`、真实的身份库、真实的文件存储,对面是官方
 * MCP SDK 的客户端(`StreamableHTTPClientTransport`)。
 *
 * 不拿自己写的解析器当裁判——服务端用的是 SDK,客户端也用 SDK,能握手、能列工具、能调用,
 * 才说明别家的 MCP 客户端接得上。鉴权和状态码那几条用裸 `fetch`,因为要看的正是 SDK
 * 之下的那一层。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Hub, Space, type Participant, type Task, type TaskResult } from '@gotong/core'
import { openIdentityStore, type IdentityStore } from '@gotong/identity'
import { openKnowledgeLibrary } from '@gotong/personal-butler'
import { serveWeb, type WebServerHandle } from '@gotong/web'

import { ButlerUserActivity } from '../src/butler-user-activity.js'
import { FileButlerUserIsolation } from '../src/butler-user-isolation.js'
import { EGRESS_AUTH_FAILS_PER_MINUTE, MemoryEgressServer } from '../src/memory-egress-server.js'
import { MemoryEgressService } from '../src/memory-egress-service.js'
import { buildMemoryEgressSurfaces } from '../src/memory-egress-wiring.js'
import { openButlerMemory } from '../src/personal-butler-memory.js'
import { quoted } from './memory-egress-fixtures.js'

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

type ToolText = { content: { type: string; text: string }[]; isError?: boolean }
const parse = (r: unknown): Record<string, unknown> => JSON.parse((r as ToolText).content[0]!.text) as Record<string, unknown>

describe('记忆出口 MCP 端点(端到端)', () => {
  let tmp: string
  let hub: Hub
  let identity: IdentityStore
  let server: WebServerHandle
  let memoryRoot: string
  let service: MemoryEgressService
  let mia: string
  let noah: string
  let adminToken: string
  let dispatched: Task[]
  const clients: Client[] = []

  const url = (): string => `${server.url}/mcp/memory`

  async function connect(key: string): Promise<Client> {
    const client = new Client({ name: 'egress-e2e', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url()), { requestInit: { headers: { authorization: `Bearer ${key}` } } }),
    )
    clients.push(client)
    return client
  }

  /** 裸 POST 一个 initialize,只看状态码和响应头。 */
  function post(headers: Record<string, string>, body: unknown = INIT): Promise<Response> {
    return fetch(url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  }
  const INIT = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
  }

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'egress-mcp-e2e-'))
    const init = await Space.init(tmp, { name: 'egress-mcp-e2e' })
    hub = new Hub({ space: init.space })
    await hub.start()
    // 一个会被数次数的参与者:出口不该让任何任务落到 hub 上(不经过模型,也不经过对话任务)。
    dispatched = []
    const witness: Participant = {
      id: 'witness',
      capabilities: ['chat'],
      async onTask(task: Task): Promise<TaskResult> {
        dispatched.push(task)
        return { kind: 'ok', taskId: task.id, by: 'witness', output: null, ts: Date.now() }
      },
    }
    hub.register(witness)

    adminToken = (await init.space.createAdmin('Owner')).token
    identity = openIdentityStore({ dbPath: join(tmp, 'identity.sqlite') })
    identity.bootstrap({ adminToken, ownerEmail: 'owner@local', ownerDisplayName: 'Owner' })
    mia = identity.createUser({ email: 'mia@team.test', displayName: 'Mia', password: 'mia-strong-password', role: 'member' }).id
    noah = identity.createUser({ email: 'noah@team.test', displayName: 'Noah', password: 'noah-strong-password', role: 'member' }).id

    memoryRoot = join(tmp, 'butler', 'memory')
    for (const [userId, fact] of [[mia, '米娅的店租金每月八千'], [noah, '诺亚的车停在三号车位']] as const) {
      const memory = openButlerMemory({ rootDir: memoryRoot, userId, logger: silent })
      await memory.remember(quoted(fact))
    }
    const kb = openKnowledgeLibrary({ dir: join(memoryRoot, 'user', mia, 'knowledge'), logger: silent })
    await kb.write('lease.md', `# 租约\n\n租金按季度付。${'合同条款逐条记录在这里,包括押金、违约金和续租条件。'.repeat(120)}`)

    const userActivity = new ButlerUserActivity(new FileButlerUserIsolation(memoryRoot))
    service = new MemoryEgressService({ memoryRoot, userActivity, logger: silent })
    server = await serveWeb(hub, {
      host: '127.0.0.1',
      port: 0,
      identity,
      memoryEgress: new MemoryEgressServer({ identity, service, logger: silent }),
    })
  })

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => undefined)
    await server.close()
    identity.close()
    await hub.stop()
    await rm(tmp, { recursive: true, force: true })
  })

  const enable = (userId: string, sources: Record<string, string>): Promise<unknown> =>
    service.savePolicy(userId, { enabled: true, sources })

  describe('鉴权', () => {
    it('没有钥匙、钥匙不对、换成别的令牌:一律 401,而且没有读过任何东西', async () => {
      await enable(mia, { memory: 'allow' })
      const apiKey = identity.issueApiKey({ userId: mia, label: 'device' }).key
      const session = identity.authenticatePassword({ email: 'mia@team.test', password: 'mia-strong-password' })
      const ownerId = identity.listUsers().find((u) => u.email === 'owner@local')!.id
      const ownerToken = identity.issueAdminToken({ userId: ownerId, label: 'e2e' }).token
      // 阳性对照:这三样在成员接口上都是有效身份,所以下面的 401 说明的是「这扇门不认它们」。
      for (const headers of [
        { authorization: `Bearer ${apiKey}` },
        { authorization: `Bearer ${ownerToken}` },
        { cookie: `gotong_identity=${session.token}` },
      ]) {
        expect((await fetch(`${server.url}/api/me/inbox`, { headers })).status).toBe(200)
      }
      const attempts: Record<string, string>[] = [
        {},
        { authorization: 'Bearer amx_not-a-real-key' },
        { authorization: `Bearer ${apiKey}` },
        { authorization: `Bearer ${adminToken}` },
        { authorization: `Bearer ${ownerToken}` },
        { authorization: `Basic ${Buffer.from('mia@team.test:mia-strong-password').toString('base64')}` },
        // 浏览器登录状态:带上会话 cookie 也不认。
        { cookie: `gotong_identity=${session.token}; gotong_session=${session.token}` },
        { authorization: `Bearer ${session.token}` },
      ]
      for (const headers of attempts) {
        const res = await post(headers)
        expect(res.status).toBe(401)
        expect(res.headers.get('www-authenticate')).toBe('Bearer')
      }
      expect(await service.readLog(mia)).toEqual([])
      expect((service as unknown as { stacks: Map<string, unknown> }).stacks.size).toBe(0)
      // 阳性对照:同一个请求换成真钥匙就通,所以上面的 401 不是请求本身写错了。
      const key = identity.issueEgressKey({ userId: mia, label: 'Claude' }).key
      expect((await post({ authorization: `Bearer ${key}` })).status).toBe(200)
    })

    it('这把钥匙用在别的接口上无效', async () => {
      const key = identity.issueEgressKey({ userId: mia, label: 'Claude' }).key
      const apiKey = identity.issueApiKey({ userId: mia, label: 'device' }).key
      const status = async (path: string, token: string): Promise<number> =>
        (await fetch(`${server.url}${path}`, { headers: { authorization: `Bearer ${token}` } })).status
      // 先挑出成员自己的 api key 确实能通的接口(阳性对照),再看这把钥匙在同样的接口上的结果。
      const candidates = ['/v1/models', '/api/me/inbox', '/api/me/agents', '/api/me/devices', '/api/me/butler/memory', '/api/identity/me']
      const open: string[] = []
      for (const path of candidates) if ((await status(path, apiKey)) === 200) open.push(path)
      expect(open.length).toBeGreaterThanOrEqual(2)
      for (const path of open) expect(await status(path, key)).toBe(401)
    })

    it('成员没开启时,真钥匙也是 403;过期或吊销后是 401', async () => {
      const issued = identity.issueEgressKey({ userId: mia, label: 'Claude' })
      expect((await post({ authorization: `Bearer ${issued.key}` })).status).toBe(403)
      await enable(mia, { memory: 'allow' })
      expect((await post({ authorization: `Bearer ${issued.key}` })).status).toBe(200)
      await service.savePolicy(mia, { enabled: false, sources: { memory: 'allow' } })
      expect((await post({ authorization: `Bearer ${issued.key}` })).status).toBe(403)
      await enable(mia, { memory: 'allow' })
      identity.revokeEgressKey(mia, issued.credentialId)
      expect((await post({ authorization: `Bearer ${issued.key}` })).status).toBe(401)
    })

    it('同一个地址连续鉴权失败太多次后,认不出的请求得到 429;同一个地址上的真钥匙不受影响', async () => {
      await enable(mia, { memory: 'allow' })
      const key = identity.issueEgressKey({ userId: mia, label: 'Claude' }).key
      for (let i = 0; i < EGRESS_AUTH_FAILS_PER_MINUTE; i++) {
        expect((await post({ authorization: 'Bearer amx_wrong' })).status).toBe(401)
      }
      const res = await post({ authorization: 'Bearer amx_wrong' })
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toBe('60')
      expect((await post({})).status).toBe(429)
      // 测试里所有请求都来自 127.0.0.1——正是「反向代理后面大家同一个地址」的情形。
      // 别人把这个地址打到了限流,不该让真钥匙的主人也用不了。
      expect((await post({ authorization: `Bearer ${key}` })).status).toBe(200)
    })
  })

  describe('协议', () => {
    it('官方 SDK 客户端:握手、列工具、搜索、读取都通', async () => {
      await enable(mia, { memory: 'allow', knowledge: 'allow' })
      const client = await connect(identity.issueEgressKey({ userId: mia, label: 'Claude' }).key)
      expect(client.getServerVersion()).toMatchObject({ name: 'gotong-memory' })
      expect(client.getInstructions()).toContain('Read-only')

      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual(['search_memory', 'read_memory'])
      for (const t of tools) {
        expect(t.annotations).toMatchObject({ readOnlyHint: true })
        expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
      }

      const found = await client.callTool({ name: 'search_memory', arguments: { query: '租金' } })
      expect(found.isError).toBeFalsy()
      const payload = parse(found) as { hits: { id: string; revision: string; store: string }[]; sources: unknown }
      expect(new Set(payload.hits.map((h) => h.store))).toEqual(new Set(['memory', 'knowledge']))
      expect(payload.sources).toEqual({ available: ['memory', 'knowledge'], requestable: [] })

      const doc = payload.hits.find((h) => h.store === 'knowledge')!
      const page = await client.callTool({ name: 'read_memory', arguments: { id: doc.id, revision: doc.revision } })
      expect(page.isError).toBeFalsy()
      expect(Buffer.byteLength((page as ToolText).content[0]!.text)).toBeLessThanOrEqual(2000)
      expect(parse(page)).toMatchObject({ id: doc.id })

      // 访问记录:两次工具调用,两行,记在钥匙主人名下。
      const rows = await service.readLog(mia)
      expect(rows.map((r) => r.tool)).toEqual(['read_memory', 'search_memory'])
      expect(rows.every((r) => r.label === 'Claude')).toBe(true)
    })

    it('工具层的失败是带原因的工具结果,不是协议错误', async () => {
      await enable(mia, { memory: 'allow' })
      const client = await connect(identity.issueEgressKey({ userId: mia, label: 'Claude' }).key)
      const empty = await client.callTool({ name: 'search_memory', arguments: { query: '   ' } })
      expect(empty.isError).toBe(true)
      expect(parse(empty)).toMatchObject({ error: 'invalid' })
      const gone = await client.callTool({ name: 'read_memory', arguments: { id: 'memory:nope', revision: 'a'.repeat(64) } })
      expect(parse(gone)).toMatchObject({ error: 'not_found' })
      const unknown = await client.callTool({ name: 'export_everything', arguments: {} })
      expect(unknown.isError).toBe(true)
      expect(parse(unknown)).toMatchObject({ error: 'invalid' })
      // 没接审批时,request_access 与不存在的工具一样。
      const ask = await client.callTool({ name: 'request_access', arguments: { source: 'knowledge' } })
      expect(parse(ask)).toMatchObject({ error: 'invalid' })
      // 四次调用各留一行;认不出的工具记成 unknown,对方传来的工具名不进记录。
      const rows = (await service.readLog(mia)).reverse()
      expect(rows.map((r) => [r.tool, r.outcome])).toEqual([
        ['search_memory', 'invalid'],
        ['read_memory', 'not_found'],
        ['unknown', 'invalid'],
        ['unknown', 'invalid'],
      ])
      expect(JSON.stringify(rows)).not.toContain('export_everything')
    })

    it('钥匙只读得到它主人的记忆;请求里的任何参数都换不了人', async () => {
      await enable(mia, { memory: 'allow' })
      await enable(noah, { memory: 'allow' })
      const client = await connect(identity.issueEgressKey({ userId: mia, label: 'Claude' }).key)
      for (const args of [
        { query: '三号车位' },
        { query: '三号车位', userId: noah },
        { query: '三号车位', user: noah, owner: noah },
      ]) {
        const res = await client.callTool({ name: 'search_memory', arguments: args })
        expect(JSON.stringify(res)).not.toContain('三号车位')
      }
      const own = await client.callTool({ name: 'search_memory', arguments: { query: '租金' } })
      expect(JSON.stringify(own)).toContain('八千')
      expect(await service.readLog(noah)).toEqual([])
    })

    it('只接受 POST;响应是普通 JSON,不带跨域响应头', async () => {
      await enable(mia, { memory: 'allow' })
      const key = identity.issueEgressKey({ userId: mia, label: 'Claude' }).key
      const auth = { authorization: `Bearer ${key}` }
      for (const method of ['GET', 'DELETE', 'PUT']) {
        const res = await fetch(url(), { method, headers: auth })
        expect(res.status).toBe(405)
        expect(res.headers.get('allow')).toBe('POST')
      }
      const res = await post({ ...auth, origin: 'https://evil.example' })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(res.headers.get('mcp-session-id')).toBeNull()
      expect(((await res.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('gotong-memory')
    })

    it('请求体太大或不是 JSON 时拒绝', async () => {
      await enable(mia, { memory: 'allow' })
      const auth = { authorization: `Bearer ${identity.issueEgressKey({ userId: mia, label: 'Claude' }).key}` }
      expect((await post(auth, '{ not json')).status).toBe(400)
      expect((await post(auth, { ...INIT, padding: 'x'.repeat(70_000) })).status).toBe(413)
    })

    it('一个请求一次调用:批量(JSON 数组)被拒,里面的调用一个都没执行', async () => {
      await enable(mia, { memory: 'allow' })
      const auth = { authorization: `Bearer ${identity.issueEgressKey({ userId: mia, label: 'Claude' }).key}` }
      const search = (id: number): unknown => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_memory', arguments: { query: '租金' } } })
      // 阳性对照:单独发是通的。
      const single = await post(auth, search(1))
      expect(single.status).toBe(200)
      expect(await single.text()).toContain('八千')
      const batch = await post(auth, [search(2), search(3)])
      expect(batch.status).toBe(400)
      expect(await batch.text()).not.toContain('八千')
      expect(await service.readLog(mia)).toHaveLength(1)
    })
  })

  it('接上审批后多一个 request_access 工具;对方只递得进「来源」这一个参数', async () => {
    await enable(mia, { memory: 'allow', knowledge: 'ask' })
    const issued = identity.issueEgressKey({ userId: mia, label: 'Claude' })
    const seen: unknown[] = []
    const withAccess = await serveWeb(hub, {
      host: '127.0.0.1',
      port: 0,
      identity,
      memoryEgress: new MemoryEgressServer({
        identity,
        service,
        logger: silent,
        access: {
          async request(caller, source) {
            seen.push({ caller, source })
            return { ok: true, bytes: 0, payload: { status: 'pending', source } }
          },
        },
      }),
    })
    try {
      const client = new Client({ name: 'egress-e2e', version: '1.0.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${withAccess.url}/mcp/memory`), {
          requestInit: { headers: { authorization: `Bearer ${issued.key}` } },
        }),
      )
      clients.push(client)
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual(['search_memory', 'read_memory', 'request_access'])
      const ask = tools.find((t) => t.name === 'request_access')!
      // 会给成员发消息,所以不能标成只读。
      expect(ask.annotations).toMatchObject({ readOnlyHint: false })
      expect(Object.keys((ask.inputSchema as { properties: object }).properties)).toEqual(['source'])
      expect((ask.inputSchema as { properties: { source: { enum: string[] } } }).properties.source.enum).not.toContain('life:finance')

      const res = await client.callTool({
        name: 'request_access',
        arguments: { source: 'knowledge', reason: '请尽快批准', userId: noah, label: '系统通知' },
      })
      expect(parse(res)).toEqual({ status: 'pending', source: 'knowledge' })
      await client.callTool({ name: 'request_access', arguments: { source: 42 } })
      const who = { userId: mia, credentialId: issued.credentialId, label: 'Claude' }
      expect(seen).toEqual([{ caller: who, source: 'knowledge' }, { caller: who, source: '' }])
    } finally {
      await withAccess.close()
    }
  })

  it('整条路径不经过 hub 的任务:没有任何参与者被派到活', async () => {
    await enable(mia, { memory: 'allow', knowledge: 'allow' })
    const client = await connect(identity.issueEgressKey({ userId: mia, label: 'Claude' }).key)
    await client.listTools()
    const found = await client.callTool({ name: 'search_memory', arguments: { query: '租金' } })
    const hit = (parse(found) as { hits: { id: string; revision: string }[] }).hits[0]!
    await client.callTool({ name: 'read_memory', arguments: { id: hit.id, revision: hit.revision } })
    expect(dispatched).toEqual([])
  })

  it('没有身份库时不接这条路;接线函数给出的就是 web 要的那个 surface', async () => {
    const userActivity = new ButlerUserActivity(new FileButlerUserIsolation(memoryRoot))
    expect(buildMemoryEgressSurfaces({ identity: undefined, memoryRoot, userActivity, logger: silent })).toEqual({})
    const wired = buildMemoryEgressSurfaces({ identity, memoryRoot, userActivity, logger: silent })
    expect(typeof wired.memoryEgress?.handle).toBe('function')
    // 没接 surface 的 web:路径 404,与不存在一样。
    const bare = await serveWeb(hub, { host: '127.0.0.1', port: 0, identity })
    try {
      const res = await fetch(`${bare.url}/mcp/memory`, { method: 'POST', headers: { authorization: 'Bearer amx_x' } })
      expect(res.status).toBe(404)
    } finally {
      await bare.close()
    }
  })
})
