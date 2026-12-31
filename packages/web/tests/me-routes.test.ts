/**
 * HTTP tests for `/api/me/*` — member-facing surface.
 *
 * We boot a real Space + Hub + IdentityStore + serveWeb (mirrors the
 * identity-routes tests). A stub `GrowthReportsAdminSurface` is wired
 * via `serveWeb({ growthReports })` to verify per-user filtering and
 * the cross-user ACL.
 *
 * Coverage focus:
 *   - /api/me/* without v4 session → 401
 *   - /api/me/workflows — member-facing catalog DERIVED from surface.me
 *   - /api/me/dispatch forces payload[userScopeField] = userId (even if
 *     a member tries to spoof it), drops undeclared fields, and refuses
 *     any workflow that isn't member-facing for the caller's role
 *   - /api/me/growth-reports filters to caseId === userId
 *   - /api/me/growth-reports/download blocks cross-user paths
 *   - host without growthReports surface → 503 on /growth-reports*
 *   - GET /me → 301 redirect to / (legacy URL, folded into unified SPA in C1c)
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix as posixPath } from 'node:path'

import {
  HumanParticipant,
  Hub,
  Space,
  type GrowthReportSummary,
  type GrowthReportsAdminSurface,
  type Participant,
  type Task,
  type TaskResult,
} from '@gotong/core'
import { AUDIT_ACTIONS, openIdentityStore, type IdentityStore } from '@gotong/identity'

import {
  serveWeb,
  type WebServerHandle,
  type WorkflowSummary,
  type WorkflowSurface,
  type WorkflowRunSummary,
  type LlmKeyTestSurface,
  type LlmKeyTestResult,
} from '../src/server.js'
// ②TC-ME — the member quick-chat route's ownership gate is `MeAgentAdminSurface`;
// `server.ts` only imports these (doesn't re-export), so pull them straight from
// the route module where they're declared.
import type { MeAgentAdminSurface, MeButlerChatSurface, MeChatSessionSurface, MeChatStreamSurface, MeOwnedAgentView } from '../src/me-routes.js'

/**
 * ease-of-use ①TC-ME — a recording fake for the member key probe. Captures
 * exactly what the route forwarded to `testLlmKey()` (so the test can prove the
 * member path sends only `{provider, apiKey}` — never a baseURL/model — i.e.
 * zero arbitrary-endpoint surface) and returns a configurable verdict.
 */
class RecordingKeyTest implements LlmKeyTestSurface {
  readonly calls: Array<{ provider: string; apiKey: string; baseURL?: string; model?: string }> = []
  next: LlmKeyTestResult = { ok: true, model: 'claude-haiku-4-5-20251001', latencyMs: 42 }
  throwErr: Error | undefined
  async testLlmKey(input: {
    provider: string
    apiKey: string
    baseURL?: string
    model?: string
  }): Promise<LlmKeyTestResult> {
    this.calls.push({ ...input })
    if (this.throwErr) throw this.throwErr
    return this.next
  }
}

/**
 * ease-of-use ②TC-ME — a fake ownership gate for `/api/me/agents/:id/chat`.
 *
 * Only `read` is exercised by the chat route (it's the SOLE access decision):
 * ids in `owned` resolve to a stub view, anything else throws a `status: 404`
 * error — exactly the anti-enumeration shape the real host surface uses, which
 * `meAgentErrStatus` maps to HTTP 404. The other `MeAgentAdminSurface` methods
 * throw `unused` so a stray call surfaces loudly instead of silently passing.
 */
class StubMeAgentAdmin implements MeAgentAdminSurface {
  constructor(private readonly owned: Set<string>) {}
  private view(agentId: string): MeOwnedAgentView {
    return {
      id: agentId,
      label: agentId,
      capabilities: [],
      online: true,
      provider: 'mock',
      system: '',
      createdAt: '2026-06-01T00:00:00.000Z',
    }
  }
  async read(_userId: string, agentId: string): Promise<MeOwnedAgentView> {
    if (!this.owned.has(agentId)) {
      throw Object.assign(new Error('agent not found'), { status: 404 })
    }
    return this.view(agentId)
  }
  async availableProviders(): Promise<string[]> {
    throw new Error('unused')
  }
  async listOwned(): Promise<MeOwnedAgentView[]> {
    throw new Error('unused')
  }
  async create(): Promise<MeOwnedAgentView> {
    throw new Error('unused')
  }
  async update(): Promise<MeOwnedAgentView> {
    throw new Error('unused')
  }
  async remove(): Promise<boolean> {
    throw new Error('unused')
  }
}

/**
 * ②TC-ME — a minimal dispatchable participant so the real Hub resolves an
 * `explicit` dispatch and `hub.dispatch()` actually returns a result. It
 * records each task it received so a test can assert the per-user `origin`
 * attribution the route stamps (the quota-debit identity).
 */
class StubChatAgent implements Participant {
  readonly kind = 'agent' as const
  readonly capabilities: readonly string[] = []
  readonly received: Task[] = []
  constructor(
    readonly id: string,
    private readonly reply: (task: Task) => TaskResult,
  ) {}
  async onTask(task: Task): Promise<TaskResult> {
    this.received.push(task)
    return this.reply(task)
  }
}

interface BootResult {
  tmp: string
  hub: Hub
  space: Space
  identity: IdentityStore
  server: WebServerHandle
  baseUrl: string
  ownerUserId: string
  // member that the tests can log in as
  memberUserId: string
  memberCookie: string
  growthReports: StubGrowthReports
  /** Phase 19 P1-M2 — present when boot() was given `workflows`; seed runs here. */
  workflowSurface: StubWorkflowSurface | undefined
  /** Phase 19 P1-M4 — present when boot() was given `withUploads`. */
  uploads: StubUploads | undefined
  /** ease-of-use ①TC-ME — present when boot() was given `llmKeyTest`. */
  llmKeyTest: RecordingKeyTest | undefined
}

class StubGrowthReports implements GrowthReportsAdminSurface {
  // Pre-seeded by tests via push(). Each entry's path is the caseId-keyed
  // shape `reports/<caseId>/<file>.md`.
  readonly entries: GrowthReportSummary[] = []
  readonly markdownByPath = new Map<string, string>()

  async list(): Promise<ReadonlyArray<GrowthReportSummary>> {
    return this.entries
  }
  async read(path: string): Promise<{ readonly markdown: string }> {
    const md = this.markdownByPath.get(path)
    if (md === undefined) throw new Error(`stub: no markdown for ${path}`)
    return { markdown: md }
  }
}

/**
 * Minimal `WorkflowSurface` stub exposing a fixed list — enough to drive
 * the Phase 14 member-facing catalog (`/api/me/workflows`) without booting
 * a real WorkflowController. Write-side methods throw (unused here).
 */
class StubWorkflowSurface implements WorkflowSurface {
  /**
   * Phase 19 P1-M2 — seedable per-user run history. Tests push runs keyed by
   * the member's userId AFTER boot (the id is minted inside boot()), then hit
   * `/api/me/runs` / `/api/me/workflows` to verify scoping + catalog status.
   */
  readonly runsByUser: Record<string, WorkflowRunSummary[]> = {}
  constructor(private readonly summaries: WorkflowSummary[]) {}
  async list(): Promise<WorkflowSummary[]> {
    return this.summaries
  }
  async listAll(): Promise<WorkflowSummary[]> {
    return this.summaries
  }
  async importFromText(): Promise<WorkflowSummary> {
    throw new Error('stub: importFromText not supported')
  }
  async remove(): Promise<void> {
    throw new Error('stub: remove not supported')
  }
  async listRuns(): Promise<[]> {
    return []
  }
  async listRunsByUser(
    userId: string,
    opts?: { workflowId?: string; limit?: number },
  ): Promise<WorkflowRunSummary[]> {
    let rows = (this.runsByUser[userId] ?? []).slice().sort((a, b) => b.startedAt - a.startedAt)
    if (opts?.workflowId) rows = rows.filter((r) => r.workflowId === opts.workflowId)
    if (opts?.limit !== undefined) rows = rows.slice(0, opts.limit)
    return rows
  }
  async readRun(): Promise<null> {
    return null
  }
  // Phase 15 lifecycle methods — unused by /me (it only reads list()).
  async saveDraft(): Promise<WorkflowSummary> { throw new Error('stub: saveDraft') }
  async publish(): Promise<WorkflowSummary> { throw new Error('stub: publish') }
  async submitReview(): Promise<WorkflowSummary> { throw new Error('stub: submitReview') }
  async backToDraft(): Promise<WorkflowSummary> { throw new Error('stub: backToDraft') }
  async deprecate(): Promise<WorkflowSummary> { throw new Error('stub: deprecate') }
  async archive(): Promise<WorkflowSummary> { throw new Error('stub: archive') }
  async rollback(): Promise<WorkflowSummary> { throw new Error('stub: rollback') }
  async listRevisions(): Promise<[]> { return [] }
  async getState(): Promise<never> { throw new Error('stub: getState') }
}

/**
 * In-memory upload backing (Phase 19 P1-M4). Mirrors the host UploadSurface:
 * `put` writes the artifact under the optional `scope` prefix; `get` reads it
 * back or throws an ENOENT-shaped error the route maps to 404.
 */
class StubUploads {
  readonly store = new Map<string, { bytes: Uint8Array; mime: string }>()
  private seq = 0
  async put(params: { bytes: Uint8Array; declaredMime: string; filename?: string; by: string; scope?: string }) {
    const scopePart = params.scope ? `${params.scope}/` : ''
    const artifactId = `uploads/${scopePart}2026-06-01/${this.seq++}`
    this.store.set(artifactId, { bytes: params.bytes, mime: params.declaredMime })
    return { artifactId, mime: params.declaredMime, size: params.bytes.byteLength }
  }
  async get(artifactId: string): Promise<{ bytes: Uint8Array; mime: string }> {
    // Mirror the host artifact store, which `normalize`s the path (folding
    // `../`) before lookup. A traversal id must be refused by the ROUTE before
    // it reaches here — an exact-match Map would otherwise mask the IDOR by
    // missing on the un-normalised key.
    const hit = this.store.get(posixPath.normalize(artifactId))
    if (!hit) throw new Error('ENOENT: no such file')
    return hit
  }
}

/** Build a WorkflowSummary with sensible defaults; override what a test needs. */
function meWf(over: Partial<WorkflowSummary> & { id: string }): WorkflowSummary {
  return {
    participantId: `workflow:${over.id}`,
    triggerCapability: `cap-${over.id}`,
    stepCount: 1,
    file: null,
    ...over,
  }
}

async function boot(
  opts: {
    withGrowthReports?: boolean
    adminLoginRateLimit?: { max: number; windowSec: number }
    /** Phase 14 — member-facing workflow catalog source. */
    workflows?: WorkflowSummary[]
    /** Phase 19 P1-M3 — sanitized agent directory for /api/me/agents. */
    meAgents?: Array<{ id: string; label: string; capabilities: string[]; online: boolean; description?: string; isButler?: boolean }>
    /** Phase 19 P1-M4 — wire an in-memory upload backing for /api/me/uploads. */
    withUploads?: boolean
    /** ease-of-use ①TC-ME — wire a recording fake LLM key probe for /api/me/test-llm-key. */
    llmKeyTest?: RecordingKeyTest
    /** ease-of-use ②TC-ME — wire an ownership-gate fake for /api/me/agents/:id/chat. */
    meAgentAdmin?: MeAgentAdminSurface
    /** NA-M6b — wire a fake chunk-sink pair for quick-chat `stream:true`. */
    meChatStream?: MeChatStreamSurface
    /** SESS — wire a fake session window for quick-chat continuity. */
    meChatSession?: MeChatSessionSurface
    /** BUTLER-CHAT — wire a fake butler judgment for the chat-gate exemption. */
    meButlerChat?: MeButlerChatSurface
  } = {},
): Promise<BootResult> {
  const withGrowthReports = opts.withGrowthReports ?? true
  const tmp = await mkdtemp(join(tmpdir(), 'gotong-web-me-'))
  const init = await Space.init(tmp, { name: 'me-test' })
  const space = init.space
  const hub = new Hub({ space })
  await hub.start()
  // Register a stub participant claiming the PG trigger capability so
  // hub.dispatch finds a target. Without this, dispatch resolves to
  // 'no_participant' and returns an error — fine for the /me tests we
  // care about (we just want to verify the dispatch went through),
  // but easier to test if it succeeds quietly.
  hub.register(
    new HumanParticipant({
      id: 'pg-stub-participant',
      capabilities: ['plan-personal-growth'],
    }),
  )

  const { admin, token: adminToken } = await space.createAdmin('TestAdmin')
  const adminSid = 'a-me-sid-' + Math.random().toString(36).slice(2)
  await space.addAdminSession(adminSid, admin.id)
  const adminCookie = `gotong_admin=${adminSid}`

  const identity = openIdentityStore({ dbPath: join(tmp, 'identity.sqlite') })
  const ib = identity.bootstrap({
    adminToken,
    ownerEmail: 'admin@local',
    ownerDisplayName: 'TestAdmin',
  })
  const ownerUserId = ib.ownerUserId!

  // Create a member + set password directly via the store (skips the
  // owner-only POST /users round trip the identity-routes tests do).
  const member = identity.createUser({
    email: 'member@team.test',
    displayName: 'Test Member',
    password: 'member-strong-password',
    role: 'member',
  })
  const memberUserId = member.id

  const growthReports = new StubGrowthReports()
  const workflowSurface = opts.workflows ? new StubWorkflowSurface(opts.workflows) : undefined
  const uploads = opts.withUploads ? new StubUploads() : undefined

  const server = await serveWeb(hub, {
    host: '127.0.0.1',
    port: 0,
    identity,
    ...(withGrowthReports ? { growthReports } : {}),
    ...(workflowSurface ? { workflows: workflowSurface } : {}),
    ...(opts.meAgents ? { meAgents: { listForMembers: async () => opts.meAgents! } } : {}),
    ...(uploads ? { uploads } : {}),
    ...(opts.llmKeyTest ? { llmKeyTest: opts.llmKeyTest } : {}),
    ...(opts.meAgentAdmin ? { meAgentAdmin: opts.meAgentAdmin } : {}),
    ...(opts.meChatStream ? { meChatStream: opts.meChatStream } : {}),
    ...(opts.meChatSession ? { meChatSession: opts.meChatSession } : {}),
    ...(opts.meButlerChat ? { meButlerChat: opts.meButlerChat } : {}),
    ...(opts.adminLoginRateLimit
      ? { adminLoginRateLimit: opts.adminLoginRateLimit }
      : {}),
  })

  // Pre-cook the member's v4 session cookie via password login on the
  // running server so the cookie is correctly minted + persisted in
  // the store.
  const loginRes = await fetch(`${server.url}/api/admin/identity/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'member@team.test',
      password: 'member-strong-password',
    }),
  })
  if (loginRes.status !== 200) {
    throw new Error(`boot: member login failed status=${loginRes.status}`)
  }
  const setCookie = loginRes.headers.get('set-cookie')!
  const memberCookie = setCookie.split(';')[0]!

  // Silence unused-var lint — adminCookie is part of BootResult conceptually
  // (test scaffolding may use it later) but here we drop it to avoid an
  // unused field on the result shape.
  void adminCookie

  return {
    tmp,
    hub,
    space,
    identity,
    server,
    baseUrl: server.url,
    ownerUserId,
    memberUserId,
    memberCookie,
    growthReports,
    workflowSurface,
    uploads,
    llmKeyTest: opts.llmKeyTest,
  }
}

async function teardown(b: BootResult): Promise<void> {
  await b.server.close()
  await b.hub.stop()
  b.identity.close()
  await rm(b.tmp, { recursive: true, force: true })
}

describe('/me — page (C1c — legacy URL, now 301 redirect)', () => {
  let b: BootResult
  beforeEach(async () => { b = await boot() })
  afterEach(async () => { await teardown(b) })

  it('GET /me → 301 redirect to / (unified SPA)', async () => {
    const r = await fetch(`${b.baseUrl}/me`, { redirect: 'manual' })
    expect(r.status).toBe(301)
    expect(r.headers.get('location')).toBe('/')
  })

  it('GET /me/ (trailing slash) → 301 redirect to /', async () => {
    const r = await fetch(`${b.baseUrl}/me/`, { redirect: 'manual' })
    expect(r.status).toBe(301)
    expect(r.headers.get('location')).toBe('/')
  })
})

describe('/api/me/* — auth gate', () => {
  let b: BootResult
  beforeEach(async () => { b = await boot() })
  afterEach(async () => { await teardown(b) })

  it('anonymous request to /api/me/dispatch → 401', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflowId: 'personal-growth-flow', payload: {} }),
    })
    expect(r.status).toBe(401)
    const body = (await r.json()) as { code?: string }
    expect(body.code).toBe('authentication_required')
  })

  it('anonymous request to /api/me/growth-reports → 401', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/growth-reports`)
    expect(r.status).toBe(401)
  })

  it('v3-admin cookie alone (no v4 user) is NOT accepted by /api/me/*', async () => {
    // The v3 admin cookie has no v4 user id to scope by — /me intentionally
    // refuses it. This is the security contract we're verifying.
    const v3Admin = (await b.space.admins())[0]!
    const adminSid = 'a-test-2-' + Math.random().toString(36).slice(2)
    await b.space.addAdminSession(adminSid, v3Admin.id)
    const r = await fetch(`${b.baseUrl}/api/me/growth-reports`, {
      headers: { cookie: `gotong_admin=${adminSid}` },
    })
    expect(r.status).toBe(401)
  })
})

describe('/api/me/workflows — member-facing catalog (Phase 14)', () => {
  // A spread of summaries exercising every catalog gate: enabled +
  // default role (visible), disabled (hidden), role-restricted (hidden
  // from member), no surface.me at all (hidden), and an enabled one
  // whose input fields fall back to trigger.payloadSchema.
  const WORKFLOWS: WorkflowSummary[] = [
    meWf({
      id: 'open-flow',
      name: 'Open Flow',
      triggerCapability: 'cap-open',
      surfaceMe: {
        enabled: true,
        label: '开放流程',
        description: 'anyone signed in',
        inputSchema: [
          { id: 'topic', type: 'text', label: '主题' },
          { id: 'notes', type: 'textarea' },
        ],
        userScopeField: 'case_id',
      },
    }),
    meWf({
      id: 'disabled-flow',
      surfaceMe: { enabled: false, label: 'should never show' },
    }),
    meWf({
      id: 'admin-only',
      surfaceMe: { enabled: true, allowedRoles: ['owner', 'admin'] },
    }),
    meWf({ id: 'no-surface' }), // no surfaceMe block at all
    meWf({
      id: 'fallback-flow',
      name: 'Fallback Flow',
      surfaceMe: { enabled: true }, // no inputSchema → use payloadSchema
      payloadSchema: [{ id: 'q', type: 'text' }],
    }),
  ]

  let b: BootResult
  beforeEach(async () => { b = await boot({ workflows: WORKFLOWS }) })
  afterEach(async () => { await teardown(b) })

  it('lists only enabled, role-allowed workflows (member sees open + fallback)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/workflows`, {
      headers: { cookie: b.memberCookie },
    })
    expect(r.status).toBe(200)
    const body = (await r.json()) as {
      workflows: Array<{ id: string; label: string; description?: string; inputSchema: unknown[] }>
    }
    const ids = body.workflows.map((w) => w.id).sort()
    // disabled / admin-only / no-surface are all filtered out.
    expect(ids).toEqual(['fallback-flow', 'open-flow'])
  })

  it('exposes only public fields — never capability or userScopeField', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/workflows`, {
      headers: { cookie: b.memberCookie },
    })
    const body = (await r.json()) as { workflows: Array<Record<string, unknown>> }
    const open = body.workflows.find((w) => w.id === 'open-flow')!
    expect(open.label).toBe('开放流程')
    expect(open.description).toBe('anyone signed in')
    expect(open.inputSchema).toEqual([
      { id: 'topic', type: 'text', label: '主题' },
      { id: 'notes', type: 'textarea' },
    ])
    // Internal enforcement details must NOT leak to the client — exposing
    // them would hand a member the dispatch internals to probe.
    expect(open.capability).toBeUndefined()
    expect(open.userScopeField).toBeUndefined()
    expect(open.triggerCapability).toBeUndefined()
  })

  it('falls back to trigger.payloadSchema when surface.me omits inputSchema', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/workflows`, {
      headers: { cookie: b.memberCookie },
    })
    const body = (await r.json()) as {
      workflows: Array<{ id: string; label: string; inputSchema: unknown[] }>
    }
    const fb = body.workflows.find((w) => w.id === 'fallback-flow')!
    expect(fb.label).toBe('Fallback Flow') // me.label absent → workflow.name
    expect(fb.inputSchema).toEqual([{ id: 'q', type: 'text' }])
  })

  it('returns an empty catalog when the host wired no workflow surface', async () => {
    const b2 = await boot() // no workflows option → ctx.workflows undefined
    try {
      const r = await fetch(`${b2.baseUrl}/api/me/workflows`, {
        headers: { cookie: b2.memberCookie },
      })
      expect(r.status).toBe(200)
      const body = (await r.json()) as { workflows: unknown[] }
      expect(body.workflows).toEqual([])
    } finally {
      await teardown(b2)
    }
  })

  it('requires a v4 session (anonymous → 401)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/workflows`)
    expect(r.status).toBe(401)
  })
})

describe('/api/me/runs — member run history (Phase 19 P1-M2)', () => {
  const WORKFLOWS: WorkflowSummary[] = [
    meWf({ id: 'open-flow', name: 'Open Flow', triggerCapability: 'cap-open', surfaceMe: { enabled: true, label: '开放流程', inputSchema: [{ id: 'topic', type: 'text' }] } }),
  ]
  const run = (over: Partial<WorkflowRunSummary> & { runId: string; workflowId: string; startedAt: number }): WorkflowRunSummary => ({
    triggeredByTaskId: `t-${over.runId}`,
    status: 'done',
    stepCount: 1,
    ...over,
  })

  let b: BootResult
  beforeEach(async () => { b = await boot({ workflows: WORKFLOWS }) })
  afterEach(async () => { await teardown(b) })

  it('returns only the caller\'s own runs, newest first', async () => {
    b.workflowSurface!.runsByUser[b.memberUserId] = [
      run({ runId: 'r1', workflowId: 'open-flow', startedAt: 100, status: 'done' }),
      run({ runId: 'r2', workflowId: 'open-flow', startedAt: 300, status: 'running' }),
    ]
    // Another user's run must never leak into the member's view.
    b.workflowSurface!.runsByUser[b.ownerUserId] = [
      run({ runId: 'r-owner', workflowId: 'open-flow', startedAt: 999 }),
    ]
    const r = await fetch(`${b.baseUrl}/api/me/runs`, { headers: { cookie: b.memberCookie } })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { runs: Array<{ runId: string; status: string; triggeredByTaskId?: string }> }
    expect(body.runs.map((x) => x.runId)).toEqual(['r2', 'r1'])
    // Public projection only — internal correlation id is dropped.
    expect('triggeredByTaskId' in body.runs[0]!).toBe(false)
  })

  it('enriches the catalog with the caller\'s latestStatus + lastRunAt', async () => {
    b.workflowSurface!.runsByUser[b.memberUserId] = [
      run({ runId: 'r1', workflowId: 'open-flow', startedAt: 100, status: 'done' }),
      run({ runId: 'r2', workflowId: 'open-flow', startedAt: 300, status: 'failed', error: 'boom' }),
    ]
    const r = await fetch(`${b.baseUrl}/api/me/workflows`, { headers: { cookie: b.memberCookie } })
    const body = (await r.json()) as { workflows: Array<{ id: string; latestStatus?: string; lastRunAt?: number }> }
    const open = body.workflows.find((w) => w.id === 'open-flow')!
    expect(open.latestStatus).toBe('failed') // newest (startedAt 300) wins
    expect(open.lastRunAt).toBe(300)
  })

  it('omits run status when the caller has no runs', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/workflows`, { headers: { cookie: b.memberCookie } })
    const body = (await r.json()) as { workflows: Array<{ id: string; latestStatus?: string }> }
    expect(body.workflows.find((w) => w.id === 'open-flow')!.latestStatus).toBeUndefined()
  })

  it('empty list + anonymous 401', async () => {
    const empty = await fetch(`${b.baseUrl}/api/me/runs`, { headers: { cookie: b.memberCookie } })
    expect((await empty.json() as { runs: unknown[] }).runs).toEqual([])
    const anon = await fetch(`${b.baseUrl}/api/me/runs`)
    expect(anon.status).toBe(401)
  })

  it('returns an empty list when the host wired no workflow surface', async () => {
    const b2 = await boot() // no workflows → ctx.runs undefined
    try {
      const r = await fetch(`${b2.baseUrl}/api/me/runs`, { headers: { cookie: b2.memberCookie } })
      expect(r.status).toBe(200)
      expect((await r.json() as { runs: unknown[] }).runs).toEqual([])
    } finally {
      await teardown(b2)
    }
  })
})

describe('/api/me/agents — sanitized agent directory (Phase 19 P1-M3)', () => {
  const AGENTS = [
    { id: 'writer-zh', label: '中文写作助手', capabilities: ['write-zh', 'summarize'], online: true },
    { id: 'tester', label: 'tester', capabilities: ['run-tests'], online: false },
  ]

  let b: BootResult
  beforeEach(async () => { b = await boot({ meAgents: AGENTS }) })
  afterEach(async () => { await teardown(b) })

  it('lists the sanitized agents for a member (label + capabilities + online)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/agents`, { headers: { cookie: b.memberCookie } })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { agents: Array<Record<string, unknown>> }
    expect(body.agents.map((a) => a.id)).toEqual(['writer-zh', 'tester'])
    const w = body.agents[0]!
    expect(w.label).toBe('中文写作助手')
    expect(w.capabilities).toEqual(['write-zh', 'summarize'])
    expect(w.online).toBe(true)
    // Critical: no sensitive fields ever leak to a member.
    for (const key of ['managed', 'system', 'systemPrompt', 'apiKey', 'apiKeyHash', 'baseURL', 'model']) {
      expect(key in w).toBe(false)
    }
  })

  it('requires a v4 session (anonymous → 401)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/agents`)
    expect(r.status).toBe(401)
  })

  it('returns an empty list when the host wired no agent surface', async () => {
    const b2 = await boot() // no meAgents → ctx.meAgents undefined
    try {
      const r = await fetch(`${b2.baseUrl}/api/me/agents`, { headers: { cookie: b2.memberCookie } })
      expect(r.status).toBe(200)
      expect((await r.json() as { agents: unknown[] }).agents).toEqual([])
    } finally {
      await teardown(b2)
    }
  })

  // SDUI butler priority — the host computes `isButler` per row (its own
  // isButlerAgent gate, never a client guess); the route must pass the flag
  // through so clients can prefer the butler over "first chat-capable row".
  // Anti-rot against a future sanitizer silently stripping the field.
  it('passes the server-computed isButler flag through per row', async () => {
    const b2 = await boot({
      meAgents: [
        { id: 'expert', label: '专家', capabilities: ['chat'], online: true, isButler: false },
        { id: 'atong', label: '阿同', capabilities: ['chat'], online: true, isButler: true },
      ],
    })
    try {
      const r = await fetch(`${b2.baseUrl}/api/me/agents`, { headers: { cookie: b2.memberCookie } })
      expect(r.status).toBe(200)
      const body = (await r.json()) as { agents: Array<Record<string, unknown>> }
      expect(body.agents.map((a) => a.isButler)).toEqual([false, true])
    } finally {
      await teardown(b2)
    }
  })
})

describe('/api/me/uploads — member file uploads (Phase 19 P1-M4)', () => {
  let b: BootResult
  beforeEach(async () => { b = await boot({ withUploads: true }) })
  afterEach(async () => { await teardown(b) })

  async function upload(body: string, headers: Record<string, string> = {}) {
    return fetch(`${b.baseUrl}/api/me/uploads?filename=note.txt`, {
      method: 'POST',
      headers: { cookie: b.memberCookie, 'content-type': 'text/plain', ...headers },
      body,
    })
  }

  it('uploads under the caller\'s own scope and rounds-trips the download', async () => {
    const r = await upload('hello member')
    expect(r.status).toBe(200)
    const put = (await r.json()) as { artifactId: string; mime: string; size: number }
    // Scoped under the member's userId — not the flat admin namespace.
    expect(put.artifactId.startsWith(`uploads/me/${b.memberUserId}/`)).toBe(true)
    expect(put.size).toBe('hello member'.length)

    const dl = await fetch(`${b.baseUrl}/api/me/uploads?id=${encodeURIComponent(put.artifactId)}`, {
      headers: { cookie: b.memberCookie },
    })
    expect(dl.status).toBe(200)
    expect(await dl.text()).toBe('hello member')
  })

  it('refuses to download another user\'s artifact (isolation → 404)', async () => {
    // Seed an artifact under a DIFFERENT user's scope directly in the store.
    b.uploads!.store.set('uploads/me/someone-else/2026-06-01/0', {
      bytes: new TextEncoder().encode('secret'),
      mime: 'text/plain',
    })
    const dl = await fetch(`${b.baseUrl}/api/me/uploads?id=${encodeURIComponent('uploads/me/someone-else/2026-06-01/0')}`, {
      headers: { cookie: b.memberCookie },
    })
    expect(dl.status).toBe(404)
    // And the bytes never went out.
    expect(await dl.text()).not.toContain('secret')
  })

  it('refuses a `..` traversal id that startsWith() own scope but normalises into a sibling scope (IDOR)', async () => {
    // Victim file under a SIBLING member's (already-normalised) scope.
    b.uploads!.store.set('uploads/me/victim-user/2026-06-01/0', {
      bytes: new TextEncoder().encode('victim-secret'),
      mime: 'text/plain',
    })
    // Attacker id: startsWith(`uploads/me/<me>/`) is TRUE, yet the host store
    // folds `../` and would resolve into victim-user's scope. The route must
    // reject the `..` up front (before the prefix check + before get()).
    const evil = `uploads/me/${b.memberUserId}/../victim-user/2026-06-01/0`
    const dl = await fetch(`${b.baseUrl}/api/me/uploads?id=${encodeURIComponent(evil)}`, {
      headers: { cookie: b.memberCookie },
    })
    expect(dl.status).toBe(404)
    expect(await dl.text()).not.toContain('victim-secret')
  })

  it('rejects an empty body with 400', async () => {
    const r = await upload('')
    expect(r.status).toBe(400)
  })

  it('requires a v4 session (anonymous → 401)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/uploads`, { method: 'POST', body: 'x' })
    expect(r.status).toBe(401)
  })

  it('503 when the host wired no upload backing', async () => {
    const b2 = await boot() // no withUploads → ctx.uploads undefined
    try {
      const r = await fetch(`${b2.baseUrl}/api/me/uploads`, {
        method: 'POST', headers: { cookie: b2.memberCookie }, body: 'x',
      })
      expect(r.status).toBe(503)
    } finally {
      await teardown(b2)
    }
  })
})

describe('/api/me — Phase 15 published-only gate', () => {
  // All target the `plan-personal-growth` capability boot() registers a stub
  // participant for, so a published one can actually dispatch. Every one
  // declares surface.me.enabled — only `state` differs, isolating the gate.
  const me = (id: string, state?: string): WorkflowSummary =>
    meWf({
      id,
      triggerCapability: 'plan-personal-growth',
      ...(state !== undefined ? { state } : {}),
      surfaceMe: { enabled: true, label: id, inputSchema: [{ id: 'topic', type: 'text' }] },
    })
  const STATEFUL: WorkflowSummary[] = [
    me('pub', 'published'),
    me('draft', 'draft'),
    me('review', 'review'),
    me('dep', 'deprecated'),
    me('arc', 'archived'),
    me('legacy'), // no state → legacy compat (allowed)
  ]

  let b: BootResult
  beforeEach(async () => { b = await boot({ workflows: STATEFUL }) })
  afterEach(async () => { await teardown(b) })

  it('catalog lists only published (+ legacy no-state)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/workflows`, { headers: { cookie: b.memberCookie } })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { workflows: Array<{ id: string }> }
    expect(body.workflows.map((w) => w.id).sort()).toEqual(['legacy', 'pub'])
  })

  const dispatch = (b: BootResult, workflowId: string): Promise<Response> =>
    fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { cookie: b.memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ workflowId, payload: { topic: 'x' } }),
    })

  it('dispatch to draft / review / deprecated / archived is denied (403)', async () => {
    for (const id of ['draft', 'review', 'dep', 'arc']) {
      const r = await dispatch(b, id)
      expect(r.status, `dispatch to ${id} should be 403`).toBe(403)
    }
  })

  it('dispatch to a published workflow passes the gate (200)', async () => {
    const r = await dispatch(b, 'pub')
    expect(r.status).toBe(200)
  })
})

// Member-facing workflows for the dispatch tests. All target the
// `plan-personal-growth` capability that boot() registers a stub
// participant for, so dispatched tasks land in the hub transcript where
// the spoof tests can inspect the forced scope key.
const DISPATCH_WORKFLOWS: WorkflowSummary[] = [
  meWf({
    id: 'growth',
    name: 'Growth',
    triggerCapability: 'plan-personal-growth',
    surfaceMe: {
      enabled: true,
      label: 'Growth',
      inputSchema: [
        { id: 'present_state', type: 'textarea' },
        { id: 'aspirations', type: 'textarea' },
      ],
      // userScopeField omitted → defaults to case_id
    },
  }),
  meWf({
    id: 'owner-scoped',
    name: 'Owner Scoped',
    triggerCapability: 'plan-personal-growth',
    surfaceMe: {
      enabled: true,
      label: 'Owner Scoped',
      inputSchema: [{ id: 'topic', type: 'text' }],
      userScopeField: 'owner_user_id', // alternate scope key
    },
  }),
  meWf({
    id: 'disabled',
    triggerCapability: 'plan-personal-growth',
    surfaceMe: { enabled: false },
  }),
  meWf({
    id: 'admins-only',
    triggerCapability: 'plan-personal-growth',
    surfaceMe: { enabled: true, allowedRoles: ['owner', 'admin'] },
  }),
  // A real workflow that simply never opted into /me — must be unrunnable.
  meWf({ id: 'no-surface', triggerCapability: 'plan-personal-growth' }),
]

describe('/api/me/dispatch — security contract', () => {
  let b: BootResult
  beforeEach(async () => { b = await boot({ workflows: DISPATCH_WORKFLOWS }) })
  afterEach(async () => { await teardown(b) })

  it('dispatches a member-facing workflow; scope key forced to caller userId', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({
        workflowId: 'growth',
        payload: { present_state: 'a bit stuck', aspirations: 'next 12 weeks' },
      }),
    })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { ok: boolean; workflowId: string }
    expect(body.ok).toBe(true)
    expect(body.workflowId).toBe('growth')

    // The forced scope key (default case_id) lands on the dispatched task.
    const tasks = b.hub.tasks()
    const payload = tasks[tasks.length - 1]!.task.payload as Record<string, unknown>
    expect(payload.case_id).toBe(b.memberUserId) // <-- the security guarantee
    expect(payload.present_state).toBe('a bit stuck')
  })

  it('refuses a workflow that is not member-facing — disabled (403)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ workflowId: 'disabled', payload: {} }),
    })
    expect(r.status).toBe(403)
    const body = (await r.json()) as { code?: string }
    expect(body.code).toBe('workflow_not_allowed')
  })

  it('refuses a workflow with no surface.me declaration at all (403)', async () => {
    // The most important new invariant: opening to /me is opt-IN. A
    // workflow that never declared surface.me is unrunnable here, even
    // though it is otherwise a perfectly real, importable workflow.
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ workflowId: 'no-surface', payload: {} }),
    })
    expect(r.status).toBe(403)
  })

  it('refuses a workflow whose allowedRoles exclude the caller (403)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ workflowId: 'admins-only', payload: {} }),
    })
    expect(r.status).toBe(403)
    const body = (await r.json()) as { code?: string }
    expect(body.code).toBe('workflow_not_allowed')
  })

  it('refuses an unknown workflowId (403)', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ workflowId: 'does-not-exist', payload: {} }),
    })
    expect(r.status).toBe(403)
  })

  it('strips a spoofed case_id and undeclared fields (member cannot spoof)', async () => {
    const spoofed = 'someone-elses-case'
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({
        workflowId: 'growth',
        payload: {
          present_state: 'x',
          case_id: spoofed, // forced to userId regardless
          arbitrary_extra: 'should-not-survive', // not declared → dropped
        },
      }),
    })
    expect(r.status).toBe(200)

    // TaskView wraps the Task in `.task` — the payload lives there.
    const tasks = b.hub.tasks()
    const payload = tasks[tasks.length - 1]!.task.payload as Record<string, unknown>
    expect(payload.case_id).toBe(b.memberUserId)
    expect(payload.case_id).not.toBe(spoofed)
    expect(payload.arbitrary_extra).toBeUndefined()
    expect(payload.present_state).toBe('x')
  })

  it('forces an alternate scope key (owner_user_id) and ignores spoofing', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({
        workflowId: 'owner-scoped',
        payload: { topic: 'roadmap', owner_user_id: 'someone-else' },
      }),
    })
    expect(r.status).toBe(200)

    const tasks = b.hub.tasks()
    const payload = tasks[tasks.length - 1]!.task.payload as Record<string, unknown>
    expect(payload.owner_user_id).toBe(b.memberUserId) // forced on the declared key
    expect(payload.topic).toBe('roadmap')
    // The default case_id key is NOT set for a workflow using another scope key.
    expect(payload.case_id).toBeUndefined()
  })

  it('400 when workflowId is missing', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ payload: {} }),
    })
    expect(r.status).toBe(400)
  })
})

describe('/api/me/dispatch — fail-closed when no workflow surface', () => {
  let b: BootResult
  beforeEach(async () => { b = await boot() }) // no workflows wired
  afterEach(async () => { await teardown(b) })

  it('refuses every dispatch (403) when the host wired no workflow surface', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ workflowId: 'growth', payload: {} }),
    })
    expect(r.status).toBe(403)
  })
})

describe('/api/me/growth-reports — per-user filter + ACL', () => {
  let b: BootResult
  beforeEach(async () => { b = await boot() })
  afterEach(async () => { await teardown(b) })

  it('filters reports to caseId === userId', async () => {
    // Seed three reports: two for the member, one for another user.
    const otherUserId = 'some-other-user'
    b.growthReports.entries.push(
      { path: `reports/${b.memberUserId}/r1.md`, caseId: b.memberUserId, ts: 1, sizeBytes: 100 },
      { path: `reports/${b.memberUserId}/r2.md`, caseId: b.memberUserId, ts: 2, sizeBytes: 200 },
      { path: `reports/${otherUserId}/x.md`, caseId: otherUserId, ts: 3, sizeBytes: 300 },
    )
    const r = await fetch(`${b.baseUrl}/api/me/growth-reports`, {
      headers: { cookie: b.memberCookie },
    })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { reports: GrowthReportSummary[] }
    expect(body.reports.length).toBe(2)
    expect(body.reports.every((rep) => rep.caseId === b.memberUserId)).toBe(true)
  })

  it('download blocks cross-user path with 403 (cross_user_forbidden)', async () => {
    const otherUserId = 'some-other-user'
    b.growthReports.markdownByPath.set(
      `reports/${otherUserId}/secret.md`,
      'should-not-be-readable',
    )
    const r = await fetch(
      `${b.baseUrl}/api/me/growth-reports/download?path=${encodeURIComponent(
        `reports/${otherUserId}/secret.md`,
      )}`,
      { headers: { cookie: b.memberCookie } },
    )
    expect(r.status).toBe(403)
    const body = (await r.json()) as { code?: string }
    expect(body.code).toBe('cross_user_forbidden')
  })

  it("download serves the caller's own report as text/markdown", async () => {
    const ownPath = `reports/${b.memberUserId}/mine.md`
    b.growthReports.markdownByPath.set(ownPath, '# my growth report\n\nhello')
    const r = await fetch(
      `${b.baseUrl}/api/me/growth-reports/download?path=${encodeURIComponent(ownPath)}`,
      { headers: { cookie: b.memberCookie } },
    )
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toMatch(/text\/markdown/)
    expect(r.headers.get('content-disposition')).toContain('attachment')
    expect(await r.text()).toContain('# my growth report')
  })

  it('download rejects path-traversal attempts (400)', async () => {
    const r = await fetch(
      `${b.baseUrl}/api/me/growth-reports/download?path=${encodeURIComponent(
        '../../etc/passwd',
      )}`,
      { headers: { cookie: b.memberCookie } },
    )
    expect(r.status).toBe(400)
  })

  it('download with missing path query returns 400', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/growth-reports/download`, {
      headers: { cookie: b.memberCookie },
    })
    expect(r.status).toBe(400)
  })
})

describe('/api/me/growth-reports — host without growthReports surface', () => {
  let b: BootResult
  beforeEach(async () => { b = await boot({ withGrowthReports: false }) })
  afterEach(async () => { await teardown(b) })

  it('list returns 503 cleanly when surface is unwired', async () => {
    const r = await fetch(`${b.baseUrl}/api/me/growth-reports`, {
      headers: { cookie: b.memberCookie },
    })
    expect(r.status).toBe(503)
  })

  it('download returns 503 cleanly when surface is unwired', async () => {
    const r = await fetch(
      `${b.baseUrl}/api/me/growth-reports/download?path=reports/x/y.md`,
      { headers: { cookie: b.memberCookie } },
    )
    expect(r.status).toBe(503)
  })
})

// ---------------------------------------------------------------------------
// AUDIT-P3-01 / AUDIT-P3-02 — /me rate-limit coverage
// ---------------------------------------------------------------------------

describe('/api/me/dispatch — rate limit (AUDIT-P3-01)', () => {
  let b: BootResult
  beforeEach(async () => {
    // Tight budget so we can prove the cap with a small loop. 2 hits
    // allowed per minute; 3rd should 429.
    b = await boot({
      adminLoginRateLimit: { max: 2, windowSec: 60 },
      workflows: DISPATCH_WORKFLOWS,
    })
  })
  afterEach(async () => {
    await teardown(b)
  })

  it('returns 429 after the per-user budget is exhausted', async () => {
    const dispatch = () =>
      fetch(`${b.baseUrl}/api/me/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: b.memberCookie },
        body: JSON.stringify({
          workflowId: 'growth',
          payload: { present_state: 'p', aspirations: 'a' },
        }),
      })
    expect((await dispatch()).status).toBe(200)
    expect((await dispatch()).status).toBe(200)
    // Route B P1-M2 — the two allowed dispatches must NOT have written a
    // rate_limited row (only a reject does).
    expect(
      b.identity.listAuditLog!({ action: AUDIT_ACTIONS.RATE_LIMITED }).length,
    ).toBe(0)
    const r3 = await dispatch()
    expect(r3.status).toBe(429)
    expect(r3.headers.get('retry-after')).toBe('60')
    // P1-M2 — the reject is now typed + observable, not a bare text 429.
    expect((await r3.json()).code).toBe('rate_limited')
    const denied = b.identity.listAuditLog!({ action: AUDIT_ACTIONS.RATE_LIMITED })
    expect(denied.length).toBeGreaterThanOrEqual(1)
    expect(denied[0]).toMatchObject({
      actorUserId: b.memberUserId,
      success: false,
      metadata: { action: 'me-dispatch', scope: 'me' },
    })
  })
})

describe('/api/me/growth-reports — rate limit (AUDIT-P3-02)', () => {
  let b: BootResult
  beforeEach(async () => {
    b = await boot({
      adminLoginRateLimit: { max: 2, windowSec: 60 },
      workflows: DISPATCH_WORKFLOWS,
    })
  })
  afterEach(async () => {
    await teardown(b)
  })

  it('returns 429 after the per-user budget is exhausted', async () => {
    const list = () =>
      fetch(`${b.baseUrl}/api/me/growth-reports`, {
        headers: { cookie: b.memberCookie },
      })
    expect((await list()).status).toBe(200)
    expect((await list()).status).toBe(200)
    // Route B P1-M2b — the two allowed reads must NOT have written a
    // rate_limited row (only a reject does).
    expect(
      b.identity.listAuditLog!({ action: AUDIT_ACTIONS.RATE_LIMITED }).length,
    ).toBe(0)
    const r3 = await list()
    expect(r3.status).toBe(429)
    expect(r3.headers.get('retry-after')).toBe('60')
    // P1-M2b — growth-reports routes through the SAME shared helper as
    // dispatch, so its reject is typed + observable too (not a bare text 429),
    // and the audit row carries this site's own action key.
    expect((await r3.json()).code).toBe('rate_limited')
    const denied = b.identity.listAuditLog!({ action: AUDIT_ACTIONS.RATE_LIMITED })
    expect(denied.length).toBeGreaterThanOrEqual(1)
    expect(denied[0]).toMatchObject({
      actorUserId: b.memberUserId,
      success: false,
      metadata: { action: 'me-reports', scope: 'me' },
    })
  })

  it('dispatch budget and reports budget are independent buckets', async () => {
    // Exhaust dispatch budget (2 hits).
    const dispatch = () =>
      fetch(`${b.baseUrl}/api/me/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: b.memberCookie },
        body: JSON.stringify({
          workflowId: 'growth',
          payload: { present_state: 'p', aspirations: 'a' },
        }),
      })
    expect((await dispatch()).status).toBe(200)
    expect((await dispatch()).status).toBe(200)
    expect((await dispatch()).status).toBe(429)
    // Reports should still have full budget — different namespace key.
    const r = await fetch(`${b.baseUrl}/api/me/growth-reports`, {
      headers: { cookie: b.memberCookie },
    })
    expect(r.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// ease-of-use ①TC-ME — member BYO-key "test connection"
// ---------------------------------------------------------------------------

describe('POST /api/me/test-llm-key — member key probe (①TC-ME)', () => {
  let b: BootResult
  let probe: RecordingKeyTest

  beforeEach(async () => {
    probe = new RecordingKeyTest()
    b = await boot({ llmKeyTest: probe })
  })
  afterEach(async () => {
    await teardown(b)
  })

  const post = (body: unknown, cookie: string | undefined = b.memberCookie) =>
    fetch(`${b.baseUrl}/api/me/test-llm-key`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    })

  it('rejects an unauthenticated caller with 401 (no member session)', async () => {
    // Inline fetch with NO cookie header — the `post` helper's default param
    // would substitute the member cookie for an explicit `undefined`, which
    // would defeat the point of this test (mirrors the 503 test below).
    const r = await fetch(`${b.baseUrl}/api/me/test-llm-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-x' }),
    })
    expect(r.status).toBe(401)
    // The probe must never run for an anonymous caller.
    expect(probe.calls.length).toBe(0)
  })

  it('probes the typed key and echoes only the structured verdict (no key)', async () => {
    probe.next = { ok: true, model: 'claude-haiku-4-5-20251001', latencyMs: 88 }
    const r = await post({ provider: 'anthropic', apiKey: 'sk-secret-123' })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j).toEqual({ ok: true, model: 'claude-haiku-4-5-20251001', latencyMs: 88 })
    // The response NEVER carries the key back.
    expect(JSON.stringify(j)).not.toContain('sk-secret-123')
    // The route forwarded exactly { provider, apiKey } — never a baseURL or
    // model. That's the SSRF-safety contract: members can't aim the probe at
    // an arbitrary endpoint (the host service picks a fixed provider endpoint).
    expect(probe.calls).toEqual([{ provider: 'anthropic', apiKey: 'sk-secret-123' }])
  })

  it('forwards the stable failure code so the UI can render friendly words', async () => {
    probe.next = { ok: false, model: 'gpt-4o-mini', latencyMs: 120, code: 'invalid_key', message: 'unauthorized' }
    const r = await post({ provider: 'openai', apiKey: 'sk-bad' })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j).toMatchObject({ ok: false, code: 'invalid_key' })
    // The scrubbed diagnostic `message` is an internal field — not echoed.
    expect(j).not.toHaveProperty('message')
  })

  it('rejects a provider outside the member allow-list (anthropic|openai) with 400', async () => {
    const r = await post({ provider: 'deepseek', apiKey: 'sk-x' })
    expect(r.status).toBe(400)
    expect(probe.calls.length).toBe(0)
  })

  it('lowercases/trims the provider before the allow-list check', async () => {
    const r = await post({ provider: '  Anthropic  ', apiKey: 'sk-x' })
    expect(r.status).toBe(200)
    expect(probe.calls[0]?.provider).toBe('anthropic')
  })

  it('requires a non-empty apiKey with 400', async () => {
    const r = await post({ provider: 'anthropic', apiKey: '   ' })
    expect(r.status).toBe(400)
    expect(probe.calls.length).toBe(0)
  })

  it('returns 503 when no key-test surface is wired', async () => {
    // Re-boot WITHOUT the probe → ctx.llmKeyTest is undefined.
    const noProbe = await boot()
    try {
      const r = await fetch(`${noProbe.baseUrl}/api/me/test-llm-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: noProbe.memberCookie },
        body: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-x' }),
      })
      expect(r.status).toBe(503)
    } finally {
      await teardown(noProbe)
    }
  })
})

describe('POST /api/me/test-llm-key — rate limit (①TC-ME)', () => {
  let b: BootResult
  let probe: RecordingKeyTest

  beforeEach(async () => {
    probe = new RecordingKeyTest()
    // Tight budget so we can prove the cap with a small loop. The member
    // key probe shares the per-user limiter under its own action bucket.
    b = await boot({ adminLoginRateLimit: { max: 2, windowSec: 60 }, llmKeyTest: probe })
  })
  afterEach(async () => {
    await teardown(b)
  })

  it('returns 429 after the per-user budget is exhausted', async () => {
    const test = () =>
      fetch(`${b.baseUrl}/api/me/test-llm-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: b.memberCookie },
        body: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-x' }),
      })
    expect((await test()).status).toBe(200)
    expect((await test()).status).toBe(200)
    const r3 = await test()
    expect(r3.status).toBe(429)
    expect(r3.headers.get('retry-after')).toBe('60')
    expect((await r3.json()).code).toBe('rate_limited')
    // The rate-limit check fires BEFORE the probe, so the rejected hit never
    // reached the upstream provider (only 2 calls landed, not 3).
    expect(probe.calls.length).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// ease-of-use ②TC-ME — member quick-chat to their OWN agent
//
// The payoff of "打造我的助手": after a member builds an agent + tests the key,
// they can actually talk to it from /me. A thin wrapper over hub.dispatch
// (explicit, by id) gated by the SAME ownership read() as the rest of the agent
// surface, with the per-user quota origin stamped so a chat debits the member —
// no new spend path. Mirrors the admin post-create quick-chat.
// ---------------------------------------------------------------------------

const OWNED_AGENT_ID = 'owned-agent'

/** An 'ok' reply the StubChatAgent can hand back for a dispatched task. */
function okChatReply(text: string): (task: Task) => TaskResult {
  return (task) => ({
    kind: 'ok',
    taskId: task.id,
    by: OWNED_AGENT_ID,
    output: { text, stopReason: 'end_turn' },
    ts: 0,
  })
}

describe('POST /api/me/agents/:id/chat — member quick-chat (②TC-ME)', () => {
  let b: BootResult
  let stub: StubChatAgent

  beforeEach(async () => {
    b = await boot({ meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])) })
    // A dispatchable participant under the owned id so the real Hub resolves
    // the explicit dispatch and returns an 'ok' result the route can echo.
    stub = new StubChatAgent(OWNED_AGENT_ID, okChatReply('hi from your assistant'))
    b.hub.register(stub)
  })
  afterEach(async () => {
    await teardown(b)
  })

  const post = (
    agentId: string,
    body: unknown,
    cookie: string | undefined = b.memberCookie,
  ) =>
    fetch(`${b.baseUrl}/api/me/agents/${agentId}/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    })

  it('rejects an unauthenticated caller with 401 (no member session)', async () => {
    // Inline cookie-less fetch — the `post` helper's default param would
    // substitute the member cookie for an explicit `undefined`.
    const r = await fetch(`${b.baseUrl}/api/me/agents/${OWNED_AGENT_ID}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' }),
    })
    expect(r.status).toBe(401)
    // The dispatch never ran for an anonymous caller.
    expect(stub.received.length).toBe(0)
  })

  it("marks the prompt as the member's own words only for a signed-in browser, not for an API key", async () => {
    const { key } = b.identity.issueApiKey({ userId: b.memberUserId, label: 'script' })
    const viaKey = await fetch(`${b.baseUrl}/api/me/agents/${OWNED_AGENT_ID}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      // The body cannot claim it either.
      body: JSON.stringify({ prompt: 'composed by a program', userUtterance: true }),
    })
    expect(viaKey.status).toBe(200)
    expect((await post(OWNED_AGENT_ID, { prompt: 'typed by me' })).status).toBe(200)
    expect(stub.received.map((t) => t.userUtterance)).toEqual([undefined, true])
  })

  it('dispatches to the owned agent and echoes { ok, result } with the per-user origin', async () => {
    const r = await post(OWNED_AGENT_ID, { prompt: 'summarise my day' })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j.ok).toBe(true)
    expect(j.result?.kind).toBe('ok')
    expect(j.result?.output?.text).toBe('hi from your assistant')
    // The agent saw exactly one task...
    expect(stub.received.length).toBe(1)
    // ...stamped with the member's per-user origin — the quota-debit identity,
    // the SAME attribution as /me/dispatch. A chat opens no new spend path.
    expect(stub.received[0]?.origin?.userId).toBe(b.memberUserId)
    expect(stub.received[0]?.origin?.orgId).toBe('local')
    // The prompt rode through as the task payload.
    expect((stub.received[0]?.payload as { prompt?: string })?.prompt).toBe('summarise my day')
  })

  it('returns 404 for an agent the member does not own (no enumeration)', async () => {
    const r = await post('someone-elses-agent', { prompt: 'hi' })
    expect(r.status).toBe(404)
    // The ownership gate fires BEFORE dispatch — even a real agent is never
    // reached without at least a viewer grant.
    expect(stub.received.length).toBe(0)
  })

  it('requires a non-empty prompt with 400', async () => {
    const r = await post(OWNED_AGENT_ID, { prompt: '   ' })
    expect(r.status).toBe(400)
    expect(stub.received.length).toBe(0)
  })

  it('returns 503 when no agent surface is wired', async () => {
    // Re-boot WITHOUT meAgentAdmin → ctx.meAgentAdmin is undefined.
    const noSurface = await boot()
    try {
      const r = await fetch(`${noSurface.baseUrl}/api/me/agents/${OWNED_AGENT_ID}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: noSurface.memberCookie },
        body: JSON.stringify({ prompt: 'hi' }),
      })
      expect(r.status).toBe(503)
    } finally {
      await teardown(noSurface)
    }
  })
})

// ---------------------------------------------------------------------------
// BUTLER-CHAT — butler-row exemption from the quick-chat grant gate
//
// The resident butler is every member's interface: the IM bridge's free-text
// case dispatches for any bound member with no grant row, into the SAME
// session window web quick-chat shares. Only the row's CREATOR is ever seeded
// a grant, so without the exemption every other member's panel chat card is a
// permanent 404 red bubble against a butler the directory openly lists to
// them. The exemption is host-judged (fail-closed) and chat-verb-only.
// ---------------------------------------------------------------------------

const BUTLER_AGENT_ID = 'resident-butler'

/** BUTLER-CHAT — a fake butler judgment: ids in `butlers` are butler rows;
 * a configured error makes the probe throw (the fail-closed case). */
class StubButlerChat implements MeButlerChatSurface {
  throwErr: Error | undefined
  constructor(private readonly butlers: Set<string>) {}
  async isButlerAgent(agentId: string): Promise<boolean> {
    if (this.throwErr) throw this.throwErr
    return this.butlers.has(agentId)
  }
}

describe('POST /api/me/agents/:id/chat — butler-row grant-gate exemption (BUTLER-CHAT)', () => {
  let b: BootResult
  let butlerStub: StubChatAgent
  let butlerCheck: StubButlerChat

  beforeEach(async () => {
    // The member owns NOTHING — every id 404s at the grant gate, so any reply
    // that gets through below got through on the butler exemption alone.
    butlerCheck = new StubButlerChat(new Set([BUTLER_AGENT_ID]))
    b = await boot({
      meAgentAdmin: new StubMeAgentAdmin(new Set()),
      meButlerChat: butlerCheck,
    })
    butlerStub = new StubChatAgent(BUTLER_AGENT_ID, okChatReply('hello from the butler'))
    b.hub.register(butlerStub)
  })
  afterEach(async () => {
    await teardown(b)
  })

  const post = (agentId: string) =>
    fetch(`${b.baseUrl}/api/me/agents/${agentId}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ prompt: 'hi' }),
    })

  it('lets a grant-less member chat with the butler row, per-user origin intact', async () => {
    const r = await post(BUTLER_AGENT_ID)
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j.ok).toBe(true)
    expect(j.result?.output?.text).toBe('hello from the butler')
    // The exemption skips the GATE, not the attribution: the dispatch still
    // carries the member's per-user origin (quota debits the caller).
    expect(butlerStub.received.length).toBe(1)
    expect(butlerStub.received[0]?.origin?.userId).toBe(b.memberUserId)
    expect(butlerStub.received[0]?.origin?.orgId).toBe('local')
  })

  it('keeps the 404 gate for a non-butler row the member holds no grant on', async () => {
    const other = new StubChatAgent('expert-agent', okChatReply('should never run'))
    b.hub.register(other)
    const r = await post('expert-agent')
    expect(r.status).toBe(404)
    expect(other.received.length).toBe(0)
  })

  it('fails closed when the butler probe throws — gate applies, 404', async () => {
    butlerCheck.throwErr = new Error('agents.json unreadable')
    const r = await post(BUTLER_AGENT_ID)
    expect(r.status).toBe(404)
    expect(butlerStub.received.length).toBe(0)
  })

  it('keeps the 404 gate when no butler surface is wired (old hosts)', async () => {
    // Re-boot WITHOUT meButlerChat → the exemption never consults anything.
    const noSurface = await boot({ meAgentAdmin: new StubMeAgentAdmin(new Set()) })
    try {
      const r = await fetch(`${noSurface.baseUrl}/api/me/agents/${BUTLER_AGENT_ID}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: noSurface.memberCookie },
        body: JSON.stringify({ prompt: 'hi' }),
      })
      expect(r.status).toBe(404)
    } finally {
      await teardown(noSurface)
    }
  })
})

describe('POST /api/me/agents/:id/chat — rate limit (②TC-ME)', () => {
  let b: BootResult
  let stub: StubChatAgent

  beforeEach(async () => {
    // Tight budget so we can prove the cap with a small loop. Chat shares the
    // per-user limiter under its own 'me-chat' bucket.
    b = await boot({
      adminLoginRateLimit: { max: 2, windowSec: 60 },
      meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])),
    })
    stub = new StubChatAgent(OWNED_AGENT_ID, okChatReply('ok'))
    b.hub.register(stub)
  })
  afterEach(async () => {
    await teardown(b)
  })

  it('returns 429 after the per-user budget is exhausted', async () => {
    const chat = () =>
      fetch(`${b.baseUrl}/api/me/agents/${OWNED_AGENT_ID}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: b.memberCookie },
        body: JSON.stringify({ prompt: 'hi' }),
      })
    expect((await chat()).status).toBe(200)
    expect((await chat()).status).toBe(200)
    const r3 = await chat()
    expect(r3.status).toBe(429)
    expect(r3.headers.get('retry-after')).toBe('60')
    expect((await r3.json()).code).toBe('rate_limited')
    // The rate-limit check fires BEFORE dispatch, so the rejected hit never
    // reached the agent (only 2 dispatches landed, not 3).
    expect(stub.received.length).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// NA-M6b — quick-chat `stream:true` (NDJSON typing preview)
//
// The fake sink pair mirrors the pool surface: register() hands out a key and
// keeps the sink; the stub agent — like the real pool's stream hook — looks up
// `payload.__streamSinkKey` and feeds chunks DURING the dispatch, so the route
// sees them between headers-out and the terminal result line.
// ---------------------------------------------------------------------------

class FakeChatStreamSinks implements MeChatStreamSurface {
  readonly sinks = new Map<string, (text: string) => void>()
  readonly registered: string[] = []
  readonly released: string[] = []
  private n = 0
  register(sink: (text: string) => void): string {
    const key = `sink-${++this.n}`
    this.sinks.set(key, sink)
    this.registered.push(key)
    return key
  }
  release(key: string): void {
    this.sinks.delete(key)
    this.released.push(key)
  }
}

/** Parse an NDJSON body into its per-line JSON objects. */
function ndjsonLines(text: string): Array<Record<string, unknown>> {
  return text
    .trim()
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

describe('POST /api/me/agents/:id/chat — stream: true (NA-M6b)', () => {
  let b: BootResult
  let sinks: FakeChatStreamSinks
  let stub: StubChatAgent

  beforeEach(async () => {
    sinks = new FakeChatStreamSinks()
    b = await boot({
      // 'slow-agent' is owned too — the timeout case below needs to get past
      // the ownership gate to reach the dispatch race.
      meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID, 'slow-agent'])),
      meChatStream: sinks,
    })
    // Mirror the pool's stream hook: feed the registered sink for the task's
    // own key while the dispatch is in flight, then return the final reply.
    stub = new StubChatAgent(OWNED_AGENT_ID, (task) => {
      const key = (task.payload as { __streamSinkKey?: string }).__streamSinkKey
      if (key) for (const c of ['阿', '同', '在']) sinks.sinks.get(key)?.(c)
      return okChatReply('阿同在。有什么可以帮你?')(task)
    })
    b.hub.register(stub)
  })
  afterEach(async () => {
    await teardown(b)
  })

  const post = (body: unknown) =>
    fetch(`${b.baseUrl}/api/me/agents/${OWNED_AGENT_ID}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify(body),
    })

  it('streams NDJSON chunk lines then a terminal ok result line', async () => {
    const r = await post({ prompt: '你好', stream: true })
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('application/x-ndjson')
    const lines = ndjsonLines(await r.text())
    expect(lines.map((l) => l.kind)).toEqual(['chunk', 'chunk', 'chunk', 'result'])
    expect(lines.slice(0, 3).map((l) => l.text)).toEqual(['阿', '同', '在'])
    const result = lines[3]!
    expect(result.ok).toBe(true)
    const out = (result.result as { output?: { text?: string } }).output
    expect(out?.text).toBe('阿同在。有什么可以帮你?')
    // The sink key rode inside the dispatched payload, and register/release
    // paired up exactly once around the call.
    expect(sinks.registered.length).toBe(1)
    expect(sinks.released).toEqual(sinks.registered)
    expect(
      (stub.received[0]?.payload as { __streamSinkKey?: string }).__streamSinkKey,
    ).toBe(sinks.registered[0])
  })

  it('carries a timeout failure in the result line (headers already 200) and still releases', async () => {
    // Agent slower than the (clamped-to-1s) timeout → dispatchChat rejects
    // after headers went out; the failure must ride the terminal line.
    stub = new StubChatAgent(OWNED_AGENT_ID, okChatReply('unused'))
    const slow = new (class implements Participant {
      readonly kind = 'agent' as const
      readonly capabilities: readonly string[] = []
      constructor(readonly id: string) {}
      async onTask(task: Task): Promise<TaskResult> {
        await new Promise((resolve) => setTimeout(resolve, 1400))
        return okChatReply('too late')(task)
      }
    })('slow-agent')
    b.hub.register(slow)
    const r = await fetch(`${b.baseUrl}/api/me/agents/slow-agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify({ prompt: 'hi', stream: true, timeoutMs: 5 }),
    })
    expect(r.status).toBe(200)
    const lines = ndjsonLines(await r.text())
    const last = lines[lines.length - 1]!
    expect(last.kind).toBe('result')
    expect(last.ok).toBe(false)
    expect(last.code).toBe('chat_failed')
    // finally released the sink even on the failure path.
    expect(sinks.released).toEqual(sinks.registered)
  }, 10_000)

  it('stays plain JSON without stream:true — and never touches the sinks', async () => {
    const r = await post({ prompt: '你好' })
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('application/json')
    const j = await r.json()
    expect(j.ok).toBe(true)
    expect(sinks.registered.length).toBe(0)
    // No key was stamped into the payload on the non-stream path.
    expect('__streamSinkKey' in (stub.received[0]?.payload as Record<string, unknown>)).toBe(false)
  })

  it('falls back to plain JSON when the host wired no meChatStream surface', async () => {
    const noSurface = await boot({
      meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])),
    })
    try {
      noSurface.hub.register(new StubChatAgent(OWNED_AGENT_ID, okChatReply('plain')))
      const r = await fetch(`${noSurface.baseUrl}/api/me/agents/${OWNED_AGENT_ID}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: noSurface.memberCookie },
        body: JSON.stringify({ prompt: 'hi', stream: true }),
      })
      expect(r.status).toBe(200)
      expect(r.headers.get('content-type')).toContain('application/json')
      const j = await r.json()
      expect(j.ok).toBe(true)
      expect(j.result?.output?.text).toBe('plain')
    } finally {
      await teardown(noSurface)
    }
  })
})

// ---------------------------------------------------------------------------
// SESS — quick-chat session window (conversation continuity)
//
// The route's contract is deliberately thin: (a) a NON-EMPTY history from the
// surface rides the payload verbatim (empty is omitted, not sent as []);
// (b) the member's words are recorded BEFORE dispatch (said is said, even if
// the model then fails); (c) the reply is appended ONLY for an ok-result with
// text — a failed/parked result is never fabricated into "the butler said".
// Butler-gating (non-butler agents get []/no-op) lives in the HOST adapter,
// not here — the web trusts the injected surface, same duck discipline as
// every other *Surface.
// ---------------------------------------------------------------------------

class FakeChatSession implements MeChatSessionSurface {
  readonly appended: Array<{ userId: string; agentId: string; role: 'user' | 'assistant'; text: string }> = []
  readonly historyCalls: Array<{ userId: string; agentId: string }> = []
  constructor(private readonly prior: Array<{ role: 'user' | 'assistant'; content: string }> = []) {}
  async history(userId: string, agentId: string): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
    this.historyCalls.push({ userId, agentId })
    return this.prior
  }
  async append(userId: string, agentId: string, role: 'user' | 'assistant', text: string): Promise<void> {
    this.appended.push({ userId, agentId, role, text })
  }
}

describe('POST /api/me/agents/:id/chat — session window (SESS)', () => {
  const post = (b: BootResult, body: unknown) =>
    fetch(`${b.baseUrl}/api/me/agents/${OWNED_AGENT_ID}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: b.memberCookie },
      body: JSON.stringify(body),
    })

  it('no surface wired → payload is {prompt} only, no history key (byte-identical)', async () => {
    const b = await boot({ meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])) })
    try {
      const stub = new StubChatAgent(OWNED_AGENT_ID, okChatReply('hi'))
      b.hub.register(stub)
      expect((await post(b, { prompt: '你好' })).status).toBe(200)
      expect(Object.keys(stub.received[0]!.payload as object)).toEqual(['prompt'])
    } finally {
      await teardown(b)
    }
  })

  it('empty history omitted; user turn recorded before dispatch; ok reply appended after', async () => {
    const session = new FakeChatSession()
    const b = await boot({
      meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])),
      meChatSession: session,
    })
    try {
      const stub = new StubChatAgent(OWNED_AGENT_ID, okChatReply('答复在此'))
      b.hub.register(stub)
      expect((await post(b, { prompt: '查一下' })).status).toBe(200)
      // Empty history is OMITTED — the dispatched payload stays {prompt}.
      expect('history' in (stub.received[0]!.payload as object)).toBe(false)
      // Both sides of the turn were recorded, keyed by user AND agent (the
      // host adapter needs the agentId to butler-gate).
      expect(session.appended).toEqual([
        { userId: b.memberUserId, agentId: OWNED_AGENT_ID, role: 'user', text: '查一下' },
        { userId: b.memberUserId, agentId: OWNED_AGENT_ID, role: 'assistant', text: '答复在此' },
      ])
      expect(session.historyCalls).toEqual([{ userId: b.memberUserId, agentId: OWNED_AGENT_ID }])
    } finally {
      await teardown(b)
    }
  })

  it('prior turns from the surface ride payload.history verbatim', async () => {
    const prior = [
      { role: 'user' as const, content: '明天天气如何?' },
      { role: 'assistant' as const, content: '要我帮你查天气预报吗?' },
    ]
    const session = new FakeChatSession(prior)
    const b = await boot({
      meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])),
      meChatSession: session,
    })
    try {
      const stub = new StubChatAgent(OWNED_AGENT_ID, okChatReply('好的,晴天。'))
      b.hub.register(stub)
      expect((await post(b, { prompt: '查一下' })).status).toBe(200)
      const payload = stub.received[0]!.payload as { prompt?: string; history?: unknown }
      // The model now SEES its own question — the "查一下 → 查什么?" fix on
      // the web leg; the current sentence stays OUT of history.
      expect(payload.prompt).toBe('查一下')
      expect(payload.history).toEqual(prior)
    } finally {
      await teardown(b)
    }
  })

  it('a failed result records the user turn but NOT an assistant turn', async () => {
    const session = new FakeChatSession()
    const b = await boot({
      meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])),
      meChatSession: session,
    })
    try {
      b.hub.register(
        new StubChatAgent(OWNED_AGENT_ID, (task) => ({
          kind: 'failed',
          taskId: task.id,
          by: OWNED_AGENT_ID,
          error: 'model exploded',
          ts: 0,
        })),
      )
      expect((await post(b, { prompt: '你好' })).status).toBe(200)
      // Said is said — the member's words landed…
      expect(session.appended.map((a) => a.role)).toEqual(['user'])
      // …but no reply was fabricated from a failed result.
      expect(session.appended.some((a) => a.role === 'assistant')).toBe(false)
    } finally {
      await teardown(b)
    }
  })

  it('stream:true records the reply too (recordReply runs before the result line)', async () => {
    const session = new FakeChatSession()
    const sinks = new FakeChatStreamSinks()
    const b = await boot({
      meAgentAdmin: new StubMeAgentAdmin(new Set([OWNED_AGENT_ID])),
      meChatStream: sinks,
      meChatSession: session,
    })
    try {
      b.hub.register(new StubChatAgent(OWNED_AGENT_ID, okChatReply('流式答复')))
      const r = await post(b, { prompt: '你好', stream: true })
      expect(r.status).toBe(200)
      const lines = ndjsonLines(await r.text())
      expect(lines[lines.length - 1]!.kind).toBe('result')
      expect(session.appended).toEqual([
        { userId: b.memberUserId, agentId: OWNED_AGENT_ID, role: 'user', text: '你好' },
        { userId: b.memberUserId, agentId: OWNED_AGENT_ID, role: 'assistant', text: '流式答复' },
      ])
    } finally {
      await teardown(b)
    }
  })
})

// ---------------------------------------------------------------------------
// AUDIT-P3-07 — security headers on static assets
// ---------------------------------------------------------------------------

describe('static asset security headers (AUDIT-P3-07)', () => {
  let b: BootResult
  beforeEach(async () => {
    b = await boot()
  })
  afterEach(async () => {
    await teardown(b)
  })

  it('GET /me ships X-Frame-Options, X-Content-Type-Options, Referrer-Policy', async () => {
    const r = await fetch(`${b.baseUrl}/me`)
    expect(r.status).toBe(200)
    expect(r.headers.get('x-frame-options')).toBe('DENY')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    expect(r.headers.get('referrer-policy')).toBe('no-referrer')
  })

  it('GET /invite ships the same baseline headers', async () => {
    const r = await fetch(`${b.baseUrl}/invite/inv_anything`)
    expect(r.status).toBe(200)
    expect(r.headers.get('x-frame-options')).toBe('DENY')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    expect(r.headers.get('referrer-policy')).toBe('no-referrer')
  })
})

// ---------------------------------------------------------------------------
// AUDIT-P3-05 — invite.html has the referrer no-referrer meta
// ---------------------------------------------------------------------------

describe('/invite — referrer meta (AUDIT-P3-05)', () => {
  let b: BootResult
  beforeEach(async () => {
    b = await boot()
  })
  afterEach(async () => {
    await teardown(b)
  })

  it('invite.html includes <meta name="referrer" content="no-referrer">', async () => {
    const r = await fetch(`${b.baseUrl}/invite/inv_anything`)
    const html = await r.text()
    expect(html).toMatch(/meta\s+name=["']referrer["']\s+content=["']no-referrer["']/)
  })
})
