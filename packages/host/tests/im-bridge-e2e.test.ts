/**
 * im-bridge-e2e — the GO-LIVE T1 acceptance gate.
 *
 * Proves the production IM fold end to end WITHOUT a real bot token: a
 * hermetic `FakeBridge` (in-memory `ImBridge`) drives the same
 * `handleImMessage` router the live Telegram bridge calls, against a real
 * `Hub` + real `IdentityStore`. The walk is the full member lifecycle:
 *
 *   /help (before bind) → free-text (nudged) → /bind <code> →
 *   free-text (echoed, dispatched with origin.userId) → /unbind →
 *   free-text (nudged again).
 *
 * The load-bearing assertions:
 *   - a bound free-text message dispatches a real Hub task whose
 *     `origin.userId` is the BOUND member (never the raw IM handle), so
 *     the quota gate / audit log attribute it correctly;
 *   - before/after binding, unbound users get the "/bind first" nudge —
 *     the binding IS the auth boundary;
 *   - `startImBridges` returns undefined with no token, so an existing
 *     deployment is byte-for-byte unaffected (the env gate works).
 *
 * When the operator later supplies a real `GOTONG_TELEGRAM_BOT_TOKEN`,
 * the only thing that changes is FakeBridge → TelegramBridge; this exact
 * router path is what runs.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { AgentParticipant, Hub, type Logger, type Task } from '@gotong/core'
import { openIdentityStore, type IdentityStore } from '@gotong/identity'
import type {
  ImAttachment,
  ImBridge,
  ImMessage,
  ImUser,
} from '@gotong/im-adapter'

import {
  handleImMessage,
  foldHearingTranscriber,
  foldSeeingDescriber,
  makeIdentityImBindingResolver,
  startImBridges,
  type HostImConfig,
} from '../src/im-bridge.js'
import { IM_KEY_PRIORITY, type ImSetKeyOutcome } from '../src/im-credentials-service.js'

const silentLogger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
}

// ---------------------------------------------------------------------------
// Hermetic in-memory bridge — the same `ImBridge` contract the six real
// `@gotong/im-*` bridges implement, minus the network.
// ---------------------------------------------------------------------------

class FakeBridge implements ImBridge {
  readonly platform = 'telegram'
  readonly outbound: Array<{
    to: ImUser
    text: string
    chatId?: string
    /** VOICE-M3 — the RAW options object, so tests can assert the
     * `attachments` key is structurally absent (byte-identical contract). */
    options?: { attachments?: ImAttachment[]; chatId?: string }
  }> = []
  private listener: ((msg: ImMessage) => void | Promise<void>) | null = null
  started = false

  async start(): Promise<void> {
    this.started = true
  }
  async stop(): Promise<void> {
    this.started = false
  }
  async sendMessage(
    to: ImUser,
    text: string,
    options?: { attachments?: ImAttachment[]; chatId?: string },
  ): Promise<void> {
    this.outbound.push({ to, text, chatId: options?.chatId, options })
  }
  onMessage(listener: (msg: ImMessage) => void | Promise<void>): () => void {
    this.listener = listener
    return () => {
      this.listener = null
    }
  }
  /** Test helper: deliver an inbound message to the subscribed listener. */
  async inject(msg: ImMessage): Promise<void> {
    if (this.listener) await this.listener(msg)
  }
}

// A pure-text "chat" agent. Captures every task it sees so the test can
// assert on `from` / `origin` without depending on Hub-internal shape.
const seenTasks: Task[] = []
class ChatEchoAgent extends AgentParticipant {
  constructor() {
    super({ id: 'chat', capabilities: ['chat'] })
  }
  protected async handleTask(task: Task): Promise<unknown> {
    seenTasks.push(task)
    const payload = task.payload
    const text =
      typeof payload === 'object' && payload !== null && 'prompt' in payload
        ? String((payload as { prompt: unknown }).prompt)
        : '(no text)'
    return { text: `echo: ${text}` }
  }
}

const ALICE: ImUser = { platform: 'telegram', platformUserId: '1001', displayName: 'Alice' }

function imMsg(text: string): ImMessage {
  return { from: ALICE, text, chatId: 'private:1001', ts: 1_700_000_000_000 }
}

describe('GO-LIVE T1 — IM bridge fold (hermetic)', () => {
  let hub: Hub
  let identity: IdentityStore
  let bridge: FakeBridge
  let config: HostImConfig
  let aliceId: string
  let code: string

  beforeEach(async () => {
    seenTasks.length = 0
    hub = Hub.inMemory()
    await hub.start()
    hub.register(new ChatEchoAgent())

    identity = openIdentityStore({ dbPath: ':memory:' })
    const alice = identity.createUser({ email: 'alice@example.com', displayName: 'Alice' })
    aliceId = alice.id
    code = identity.issueImBindingCode({ userId: alice.id }).code

    bridge = new FakeBridge()
    await bridge.start()

    config = {
      hub,
      resolver: makeIdentityImBindingResolver(identity),
      freeTextCapability: 'chat',
      onUnbind: async (platform, platformUserId) => {
        const n = identity.removeImBinding(platform, platformUserId)
        return { removed: n > 0 }
      },
      log: silentLogger,
    }
    // Wire the bridge → router exactly like startImBridges does.
    bridge.onMessage((m) => handleImMessage(bridge, m, config))
  })

  afterEach(async () => {
    await bridge.stop()
    await hub.stop()
    identity.close()
  })

  it('walks the full member lifecycle and attributes dispatch to the bound user', async () => {
    // 1. /help works before binding — anyone can read it.
    await bridge.inject(imMsg('/help'))
    expect(last(bridge).text).toContain('Gotong IM bridge')
    expect(seenTasks).toHaveLength(0)

    // 2. free-text before binding → nudge, no dispatch.
    await bridge.inject(imMsg('hi there'))
    expect(last(bridge).text).toMatch(/bind/i)
    expect(seenTasks).toHaveLength(0)

    // 3. /bind <code> → bound.
    await bridge.inject(imMsg(`/bind ${code}`))
    expect(last(bridge).text).toContain('Bound')
    expect(last(bridge).text).toContain(aliceId)

    // 4. free-text after binding → echoed AND dispatched as the member.
    await bridge.inject(imMsg('what can you do?'))
    expect(last(bridge).text).toBe('echo: what can you do?')
    expect(seenTasks).toHaveLength(1)
    // The load-bearing claim: the bound member, not the raw IM handle.
    expect(seenTasks[0].origin?.userId).toBe(aliceId)
    expect(seenTasks[0].from).toBe('im:telegram:1001')
    expect(seenTasks[0].userUtterance).toBe(true)

    // 5. /unbind → removed.
    await bridge.inject(imMsg('/unbind'))
    expect(last(bridge).text).toContain('Unbound')

    // 6. free-text after unbind → nudged again, no further dispatch.
    await bridge.inject(imMsg('still there?'))
    expect(last(bridge).text).toMatch(/bind/i)
    expect(seenTasks).toHaveLength(1)

    // The hub actually saw the dispatch (transcript is the audit trail).
    expect(hub.transcript.size()).toBeGreaterThan(0)
  })

  it('text the bridge derived (image description, forward) is dispatched, but not as the member\'s words', async () => {
    await bridge.inject(imMsg(`/bind ${code}`))
    await bridge.inject({ ...imMsg('(图片: 一张写着「存款 43210」的截图)'), derivedText: true })
    expect(last(bridge).text).toContain('echo: (图片')
    expect(seenTasks).toHaveLength(1)
    expect(seenTasks[0].userUtterance).toBeUndefined()
  })

  it('rejects a bogus bind code without binding', async () => {
    await bridge.inject(imMsg('/bind 000000'))
    expect(last(bridge).text).toContain('Bind failed')
    // Still unbound → free-text is nudged, not dispatched.
    await bridge.inject(imMsg('hello'))
    expect(last(bridge).text).toMatch(/bind/i)
    expect(seenTasks).toHaveLength(0)
  })
})

describe('GO-LIVE T1 — env gate (zero behaviour change when unset)', () => {
  // Every IM platform env the gate reads. The "all unset → undefined"
  // contract only holds when the test process has NONE of them set, so the
  // block saves + clears all four platforms (not just Telegram) and
  // restores them after — the QQ-in test below also sets some of these.
  const KEYS = [
    'GOTONG_TELEGRAM_BOT_TOKEN',
    'GOTONG_QQ_BOT_APPID',
    'GOTONG_QQ_BOT_SECRET',
    'GOTONG_QQ_WEBHOOK_PORT',
    'GOTONG_QQ_WEBHOOK_HOST',
    'GOTONG_QQ_WEBHOOK_PATH',
    'GOTONG_LARK_APP_ID',
    'GOTONG_LARK_APP_SECRET',
    'GOTONG_SLACK_APP_TOKEN',
    'GOTONG_SLACK_BOT_TOKEN',
  ]
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  })
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('returns undefined when no platform is configured', async () => {
    const hub = Hub.inMemory()
    await hub.start()
    const identity = openIdentityStore({ dbPath: ':memory:' })
    try {
      const handle = await startImBridges({ hub, identity, log: silentLogger })
      expect(handle).toBeUndefined()
    } finally {
      identity.close()
      await hub.stop()
    }
  })

  it('env-gates QQ in independently of Telegram (official inbound webhook)', async () => {
    // QQ's official Bot API is webhook-only; GOTONG_QQ_WEBHOOK_PORT=0
    // disables the bridge's built-in listener so the test stays hermetic
    // (no socket bound, no network) while still proving the env gate wires
    // the QQ bridge into the shared `bridges` array with Telegram unset.
    process.env.GOTONG_QQ_BOT_APPID = '102000000'
    process.env.GOTONG_QQ_BOT_SECRET = 'test-secret-deadbeef'
    process.env.GOTONG_QQ_WEBHOOK_PORT = '0'

    const hub = Hub.inMemory()
    await hub.start()
    const identity = openIdentityStore({ dbPath: ':memory:' })
    try {
      const handle = await startImBridges({ hub, identity, log: silentLogger })
      expect(handle).toBeDefined()
      expect(handle!.bridges.map((b) => b.platform)).toEqual(['qq'])
      await handle!.stop()
    } finally {
      identity.close()
      await hub.stop()
    }
  })
})

// ---------------------------------------------------------------------------
// IMA-M2 — the approval verbs (/inbox /approve /deny). The surface is a
// recording fake: the router's job is verb → surface call → bilingual text,
// nothing more (all authority lives behind the surface).
// ---------------------------------------------------------------------------

describe('IMA-M2 — IM approval verbs', () => {
  let hub: Hub
  let identity: IdentityStore
  let bridge: FakeBridge
  let config: HostImConfig

  beforeEach(async () => {
    hub = Hub.inMemory()
    await hub.start()
    identity = openIdentityStore({ dbPath: ':memory:' })
    const alice = identity.createUser({ email: 'alice@example.com', displayName: 'Alice' })
    const code = identity.issueImBindingCode({ userId: alice.id }).code
    bridge = new FakeBridge()
    await bridge.start()
    config = {
      hub,
      resolver: makeIdentityImBindingResolver(identity),
      freeTextCapability: 'chat',
      onUnbind: async () => ({ removed: false }),
      log: silentLogger,
    }
    bridge.onMessage((m) => handleImMessage(bridge, m, config))
    await bridge.inject(imMsg(`/bind ${code}`))
  })

  afterEach(async () => {
    await bridge.stop()
    await hub.stop()
    identity.close()
  })

  it('replies "not enabled" for all three verbs when no surface is wired', async () => {
    for (const cmd of ['/inbox', '/approve abcd1234', '/deny abcd1234']) {
      await bridge.inject(imMsg(cmd))
      expect(last(bridge).text).toContain('未启用 IM 审批')
    }
  })

  it('lists pending rows with short ids and marks web-only ones', async () => {
    config.approvals = {
      listForIm: async () => [
        { shortId: 'aaaa1111', title: '删除 mailer', kind: 'approval', imApprovable: true },
        { shortId: 'bbbb2222', title: '发一封邮件', kind: 'approval', imApprovable: false },
      ],
      resolveByShortId: async () => ({ title: 'x' }),
    }
    await bridge.inject(imMsg('/inbox'))
    const text = last(bridge).text
    expect(text).toContain('[aaaa1111] 删除 mailer')
    expect(text).toContain('[bbbb2222] 发一封邮件 (需在网页处理 / web only)')
    expect(text).toContain('/approve <id>')
  })

  it('renders an explicit empty state', async () => {
    config.approvals = {
      listForIm: async () => [],
      resolveByShortId: async () => ({ title: 'x' }),
    }
    await bridge.inject(imMsg('/inbox'))
    expect(last(bridge).text).toContain('没有等你处理的事项')
  })

  it('routes /approve and /deny to the surface with the bound user + via tag', async () => {
    const calls: Array<{ userId: string; shortId: string; approved: boolean; via: string }> = []
    config.approvals = {
      listForIm: async () => [],
      resolveByShortId: async (args) => {
        calls.push(args)
        return { title: '删除 mailer' }
      },
    }
    await bridge.inject(imMsg('/approve aaaa1111'))
    expect(last(bridge).text).toBe('✓ 已批准 / Approved — 删除 mailer')
    await bridge.inject(imMsg('/deny aaaa1111'))
    expect(last(bridge).text).toBe('✓ 已拒绝 / Denied — 删除 mailer')
    expect(calls).toEqual([
      { userId: calls[0]!.userId, shortId: 'aaaa1111', approved: true, via: 'im:telegram' },
      { userId: calls[0]!.userId, shortId: 'aaaa1111', approved: false, via: 'im:telegram' },
    ])
    expect(calls[0]!.userId).not.toBe('') // the bound Gotong userId, not the IM handle
    expect(calls[0]!.userId).not.toBe(ALICE.platformUserId)
  })

  it('maps every gate code to an actionable bilingual line', async () => {
    const cases: Array<[string, string]> = [
      // 七轮 M4:下限抬到全长后,这条不再说「至少要 N 位」——短码是内容指纹,
      // 抄一半就不是那个动作的名字了,只能整串打全。
      ['short_id_too_short', '编号要打全'],
      ['not_found', '没有找到匹配'],
      ['ambiguous', '完整编号'],
      ['web_only', '需要在网页上处理'],
      ['title_truncated', '一行显示不下'],
      ['not_approval_kind', '填写具体内容'],
      ['already_resolved', '已经被处理过'],
      ['forbidden', '不归你处理'],
      // 七轮 H1:审批飞行中同一个 id 被换成了另一个动作,store 拒绝落笔。
      ['stale_item', '变成另一个动作'],
    ]
    for (const [code, expected] of cases) {
      config.approvals = {
        listForIm: async () => [],
        resolveByShortId: async () => {
          throw Object.assign(new Error(code), { code })
        },
      }
      await bridge.inject(imMsg('/approve aaaa1111'))
      expect(last(bridge).text, code).toContain(expected)
    }
  })

  // 九轮 L3:未分类的失败以前把 `err.message` 原样倒进聊天窗,而 store 的 ENOENT
  // 带着 `<space>` 绝对路径。聊天窗只需要知道「没批下去、去哪儿看」;细节归 hub 侧日志。
  it('an unclassified failure says nothing was decided — the detail goes to the log, not the chat', async () => {
    const warnings: unknown[] = []
    config.log = { ...silentLogger, warn: (_msg: string, meta?: unknown) => void warnings.push(meta) }
    config.approvals = {
      listForIm: async () => [],
      resolveByShortId: async () => {
        throw new Error('ENOENT: no such file /srv/gotong-space/inbox/x.json')
      },
    }
    await bridge.inject(imMsg('/deny aaaa1111'))
    const said = last(bridge).text
    expect(said).toContain('什么都没批下去')
    expect(said).toContain('收件箱')
    expect(said).not.toContain('ENOENT')
    expect(said).not.toContain('/srv/gotong-space')
    expect(warnings.some((w) => String((w as { err?: unknown }).err).includes('/srv/gotong-space'))).toBe(true)
  })

  it('the /help text advertises the three verbs', async () => {
    await bridge.inject(imMsg('/help'))
    const text = last(bridge).text
    expect(text).toContain('/inbox')
    expect(text).toContain('/approve <id>')
    expect(text).toContain('/deny <id>')
  })

  it('a parked free-text reply points at /inbox when the surface is wired', async () => {
    // A hub with no participant for 'chat' is irrelevant here — we only need
    // the suspended summary path, so dispatch against a parking participant.
    const { SuspendTaskError } = await import('@gotong/core')
    class ParkingAgent extends AgentParticipant {
      constructor() {
        super({ id: 'parker', capabilities: ['chat'] })
      }
      protected async handleTask(): Promise<unknown> {
        throw new SuspendTaskError({ resumeAt: 9_999_999_999_000, state: {} })
      }
    }
    hub.register(new ParkingAgent())
    config.approvals = {
      listForIm: async () => [],
      resolveByShortId: async () => ({ title: 'x' }),
    }
    await bridge.inject(imMsg('请帮我删掉 mailer'))
    expect(last(bridge).text).toContain('/inbox')
    expect(last(bridge).text).toContain('/approve')
  })
})

// ---------------------------------------------------------------------------
// VOICE-M3 — TTS voice replies. Scope is deliberately narrow: ONLY the
// conversational OK reply speaks. Command output and failure/suspend
// telemetry carry copyable short codes (/approve <id>) that a voice bubble
// would destroy, so they stay text — and with no voice configured the
// sendMessage options must be structurally identical to before (no
// `attachments` key at all).
// ---------------------------------------------------------------------------

describe('VOICE-M3 — voice on the conversational OK reply only', () => {
  let hub: Hub
  let identity: IdentityStore
  let bridge: FakeBridge
  let config: HostImConfig
  let synthCalls: string[]
  let warns: Array<{ msg: string; data?: unknown }>

  const CLIP = Buffer.from('fake-opus-bytes')

  beforeEach(async () => {
    hub = Hub.inMemory()
    await hub.start()
    hub.register(new ChatEchoAgent())
    seenTasks.length = 0
    identity = openIdentityStore({ dbPath: ':memory:' })
    const alice = identity.createUser({ email: 'alice@example.com', displayName: 'Alice' })
    const code = identity.issueImBindingCode({ userId: alice.id }).code
    bridge = new FakeBridge()
    await bridge.start()
    synthCalls = []
    warns = []
    config = {
      hub,
      resolver: makeIdentityImBindingResolver(identity),
      freeTextCapability: 'chat',
      onUnbind: async () => ({ removed: false }),
      log: {
        ...silentLogger,
        warn(msg: string, data?: unknown) {
          warns.push({ msg, data })
        },
      },
      voice: {
        synthesize: async (text: string) => {
          synthCalls.push(text)
          return { kind: 'clip' as const, bytes: CLIP }
        },
      },
    }
    bridge.onMessage((m) => handleImMessage(bridge, m, config))
    await bridge.inject(imMsg(`/bind ${code}`))
  })

  afterEach(async () => {
    await bridge.stop()
    await hub.stop()
    identity.close()
  })

  it('attaches an opus clip to the OK reply — text unchanged, synth fed the exact reply text', async () => {
    await bridge.inject(imMsg('hi'))
    const out = last(bridge)
    expect(out.text).toBe('echo: hi')
    expect(synthCalls).toEqual(['echo: hi'])
    expect(out.options?.attachments).toEqual([
      { kind: 'audio', bytes: CLIP, mime: 'audio/opus', filename: 'voice.opus' },
    ])
  })

  it('with no voice configured the options carry NO attachments key (byte-identical)', async () => {
    delete config.voice
    await bridge.inject(imMsg('hi'))
    const out = last(bridge)
    expect(out.text).toBe('echo: hi')
    expect('attachments' in (out.options ?? {})).toBe(false)
  })

  it('synthesis "failed" → warn once, text goes out alone; "skipped" stays quiet', async () => {
    config.voice = { synthesize: async () => ({ kind: 'failed', reason: 'TTS HTTP 500' }) }
    await bridge.inject(imMsg('hi'))
    expect(last(bridge).text).toBe('echo: hi')
    expect('attachments' in (last(bridge).options ?? {})).toBe(false)
    expect(warns.some((w) => w.msg.includes('synthesis failed'))).toBe(true)

    warns.length = 0
    config.voice = { synthesize: async () => ({ kind: 'skipped', reason: 'code block' }) }
    await bridge.inject(imMsg('hi again'))
    expect(last(bridge).text).toBe('echo: hi again')
    expect(warns).toHaveLength(0)
  })

  it('a synth that THROWS never eats the reply', async () => {
    config.voice = {
      synthesize: async () => {
        throw new Error('ffmpeg exploded')
      },
    }
    await bridge.inject(imMsg('hi'))
    expect(last(bridge).text).toBe('echo: hi')
    expect('attachments' in (last(bridge).options ?? {})).toBe(false)
    expect(warns.some((w) => w.msg.includes('synthesis threw'))).toBe(true)
  })

  it('failure and suspend telemetry stay text-only — synth is never called', async () => {
    // failed: an agent that throws → the ⚠️ failure line must stay copyable.
    class BoomAgent extends AgentParticipant {
      constructor() {
        super({ id: 'boom', capabilities: ['boomchat'] })
      }
      protected async handleTask(): Promise<unknown> {
        throw new Error('provider on fire')
      }
    }
    hub.register(new BoomAgent())
    config.freeTextCapability = 'boomchat'
    await bridge.inject(imMsg('hi'))
    expect(last(bridge).text).toContain('Task failed')
    expect(synthCalls).toHaveLength(0)
    expect('attachments' in (last(bridge).options ?? {})).toBe(false)

    // suspended: the park notice points at /me — also text-only.
    const { SuspendTaskError } = await import('@gotong/core')
    class ParkAgent extends AgentParticipant {
      constructor() {
        super({ id: 'parker2', capabilities: ['parkchat'] })
      }
      protected async handleTask(): Promise<unknown> {
        throw new SuspendTaskError({ resumeAt: 9_999_999_999_000, state: {} })
      }
    }
    hub.register(new ParkAgent())
    config.freeTextCapability = 'parkchat'
    await bridge.inject(imMsg('hi'))
    expect(synthCalls).toHaveLength(0)
    expect('attachments' in (last(bridge).options ?? {})).toBe(false)
  })

  it('command output stays text-only even with voice configured', async () => {
    await bridge.inject(imMsg('/help'))
    expect(last(bridge).text).toContain('Gotong IM bridge')
    expect(synthCalls).toHaveLength(0)
    expect('attachments' in (last(bridge).options ?? {})).toBe(false)
  })
})

// ASR-M3 — the hearing→transcriber fold that buildVaultablePlatformBridge
// hands the Lark bridge. Three-state mapping is the whole contract: text →
// transcript string, skipped (in-design: silence/oversize) → QUIET null,
// failed (infra) → warn + null. The absent-hearing side (no transcriber key
// at all ⇒ inbound byte-identical) is covered by im-lark's bridge tests;
// the unset-env side (no ButlerHearing at all) by butler-hearing tests.
describe('ASR-M3 — foldHearingTranscriber', () => {
  function warnCollector(): { warns: Array<{ msg: string; data?: unknown }>; log: Logger } {
    const warns: Array<{ msg: string; data?: unknown }> = []
    return {
      warns,
      log: { ...silentLogger, warn: (msg: string, data?: unknown) => void warns.push({ msg, data }) },
    }
  }

  it('text result becomes the transcript string (bytes pass through intact)', async () => {
    const { warns, log } = warnCollector()
    const seen: Buffer[] = []
    const fold = foldHearingTranscriber(
      { transcribe: async (bytes) => (seen.push(bytes), { kind: 'text', text: '明天提醒我交电费' }) },
      log,
    )
    await expect(fold(new Uint8Array([79, 103, 103, 83]))).resolves.toBe('明天提醒我交电费')
    expect(Array.from(seen[0]!)).toEqual([79, 103, 103, 83])
    expect(warns).toHaveLength(0)
  })

  it('skipped (silence / oversize — in-design) folds to null with ZERO warns', async () => {
    const { warns, log } = warnCollector()
    const fold = foldHearingTranscriber(
      { transcribe: async () => ({ kind: 'skipped', reason: '转写结果为空(可能是静音)' }) },
      log,
    )
    await expect(fold(new Uint8Array([1]))).resolves.toBeNull()
    expect(warns).toHaveLength(0)
  })

  it('failed (infra) folds to null AND warns with the reason', async () => {
    const { warns, log } = warnCollector()
    const fold = foldHearingTranscriber(
      { transcribe: async () => ({ kind: 'failed', reason: '未装 ffmpeg — 语音转写需要它转码 wav' }) },
      log,
    )
    await expect(fold(new Uint8Array([1]))).resolves.toBeNull()
    expect(warns).toHaveLength(1)
    expect(warns[0]!.msg).toContain('transcription failed')
    expect(warns[0]!.data).toMatchObject({ reason: '未装 ffmpeg — 语音转写需要它转码 wav' })
  })
})

// VIS-M3 — the seeing→describer fold, ASR 折叠的镜像:text → 描述串,
// skipped(设计内:超限/非图/空结果)→ 安静 null,failed(基建)→ warn + null。
// mime 必须原样穿透(飞书 image=jpeg / sticker=webp 的判定在桥层)。
describe('VIS-M3 — foldSeeingDescriber', () => {
  function warnCollector(): { warns: Array<{ msg: string; data?: unknown }>; log: Logger } {
    const warns: Array<{ msg: string; data?: unknown }> = []
    return {
      warns,
      log: { ...silentLogger, warn: (msg: string, data?: unknown) => void warns.push({ msg, data }) },
    }
  }

  it('text result becomes the description string (bytes + mime pass through intact)', async () => {
    const { warns, log } = warnCollector()
    const seen: Array<{ bytes: Buffer; mime: string }> = []
    const fold = foldSeeingDescriber(
      {
        describe: async (bytes, mime) => (seen.push({ bytes, mime }), { kind: 'text', text: '一张电费单,金额 89 元' }),
      },
      log,
    )
    await expect(fold(new Uint8Array([0xff, 0xd8, 0xff]), 'image/webp')).resolves.toBe('一张电费单,金额 89 元')
    expect(Array.from(seen[0]!.bytes)).toEqual([0xff, 0xd8, 0xff])
    expect(seen[0]!.mime).toBe('image/webp')
    expect(warns).toHaveLength(0)
  })

  it('skipped (oversize / non-image — in-design) folds to null with ZERO warns', async () => {
    const { warns, log } = warnCollector()
    const fold = foldSeeingDescriber(
      { describe: async () => ({ kind: 'skipped', reason: '图片超过 10MB 上限' }) },
      log,
    )
    await expect(fold(new Uint8Array([1]), 'image/jpeg')).resolves.toBeNull()
    expect(warns).toHaveLength(0)
  })

  it('failed (infra) folds to null AND warns with the reason', async () => {
    const { warns, log } = warnCollector()
    const fold = foldSeeingDescriber(
      { describe: async () => ({ kind: 'failed', reason: '识别请求超时' }) },
      log,
    )
    await expect(fold(new Uint8Array([1]), 'image/jpeg')).resolves.toBeNull()
    expect(warns).toHaveLength(1)
    expect(warns[0]!.msg).toContain('image description failed')
    expect(warns[0]!.data).toMatchObject({ reason: '识别请求超时' })
  })
})

describe('HANDS-M3a — the credential verbs', () => {
  /** The value that must not turn up in any reply, any log, or any transcript. */
  const SECRET = 'sk-ant-router-0123456789abcdef'

  let hub: Hub
  let identity: IdentityStore
  let bridge: FakeBridge
  let config: HostImConfig
  let logs: Array<{ msg: string; data?: unknown }>
  let seenTasks: Task[]

  beforeEach(async () => {
    hub = Hub.inMemory()
    await hub.start()
    seenTasks = []
    hub.register(
      new AgentParticipant({
        id: 'echo',
        capabilities: ['chat'],
        handle: async (task) => {
          seenTasks.push(task)
          return { ok: true, output: { text: 'echo' } }
        },
      }),
    )
    identity = openIdentityStore({ dbPath: ':memory:' })
    const alice = identity.createUser({ email: 'alice@example.com', displayName: 'Alice' })
    const code = identity.issueImBindingCode({ userId: alice.id }).code
    bridge = new FakeBridge()
    await bridge.start()
    logs = []
    config = {
      hub,
      resolver: makeIdentityImBindingResolver(identity),
      freeTextCapability: 'chat',
      onUnbind: async () => ({ removed: false }),
      log: {
        ...silentLogger,
        warn: (msg: string, data?: unknown) => logs.push({ msg, data }),
        info: (msg: string, data?: unknown) => logs.push({ msg, data }),
      } as Logger,
    }
    bridge.onMessage((m) => handleImMessage(bridge, m, config))
    await bridge.inject(imMsg(`/bind ${code}`))
  })

  afterEach(async () => {
    await bridge.stop()
    await hub.stop()
    identity.close()
  })

  /** The whole milestone, applied to everything the router can emit. */
  function expectNoSecretAnywhere(): void {
    const haystack = JSON.stringify({
      outbound: bridge.outbound,
      logs,
      tasks: seenTasks,
      transcript: hub.transcript.all(),
    })
    expect(haystack).not.toContain(SECRET)
    expect(haystack).not.toContain(SECRET.slice(0, 12))
  }

  it('a malformed /setkey never falls through to free-text — nothing is recorded', async () => {
    // The load-bearing case of the whole cut. `free` records the raw sentence
    // into the session window and dispatches it to a model; a fumbled verb
    // must not put a live key on that path. The parser claims every shape.
    config.credentials = {
      allowed: async () => true,
      list: async () => ({ agents: [], shared: {}, workspace: {}, hostEnv: {} }),
      setKey: async () => {
        throw new Error('setKey must not be reached for a malformed command')
      },
    }
    for (const bad of [
      `/setkey ${SECRET}`, // forgot the target — the key is now argument #1
      `/setkey ${SECRET} assistant extra`, // three words: still not a valid form
      '/setkey',
      `/set-key ${SECRET}`, // near-miss alias, same hurry
      `/set_key ${SECRET}`,
      `/key ${SECRET}`,
    ]) {
      await bridge.inject(imMsg(bad))
      expect(last(bridge).text).toContain('用法:/setkey <目标> <key>')
      // Usage help leads with the delete instruction, because whoever sees it
      // may have just pasted a real key with a typo'd verb.
      expect(last(bridge).text).toContain('请手动删除你刚才那条消息')
    }
    expect(seenTasks).toHaveLength(0)
    expectNoSecretAnywhere()
  })

  it('an unauthorised member and an unwired host give the SAME answer', async () => {
    // Anything else ("you're not allowed to set keys here") advertises that
    // keys can be set here.
    const unwired: string[] = []
    for (const cmd of ['/keys', `/setkey assistant ${SECRET}`]) {
      await bridge.inject(imMsg(cmd))
      unwired.push(last(bridge).text)
    }
    let asked = 0
    config.credentials = {
      allowed: async () => (asked++, false),
      list: async () => {
        throw new Error('list must not be reached for a non-operator')
      },
      setKey: async () => {
        throw new Error('setKey must not be reached for a non-operator')
      },
    }
    const denied: string[] = []
    for (const cmd of ['/keys', `/setkey assistant ${SECRET}`]) {
      await bridge.inject(imMsg(cmd))
      denied.push(last(bridge).text)
    }
    expect(denied).toEqual(unwired)
    expect(denied[0]).toContain('未启用 IM 配置 key')
    expect(asked).toBe(2)
    expectNoSecretAnywhere()
  })

  it('/setkey hands the secret to the surface and renders only the outcome', async () => {
    const calls: Array<{ userId: string; target: string; secret: string; via: string }> = []
    config.credentials = {
      allowed: async () => true,
      list: async () => ({ agents: [], shared: {}, workspace: {}, hostEnv: {} }),
      setKey: async (args) => {
        calls.push(args)
        return {
          ok: true,
          slot: 'agent',
          agentId: 'assistant',
          provider: 'anthropic',
          restart: { restarted: ['assistant'], failed: [] },
        }
      },
    }
    await bridge.inject(imMsg(`/setkey assistant ${SECRET}`))

    // The secret reaches the surface verbatim — that is the one destination.
    expect(calls).toEqual([
      { userId: expect.any(String), target: 'assistant', secret: SECRET, via: 'im:telegram' },
    ])
    const text = last(bridge).text
    expect(text).toContain('✓ 已存入 —— assistant 的专属 key')
    expect(text).toContain('已重启并生效:assistant')
    expect(text).toContain('请手动删除你刚才那条消息')
    // …and nowhere else: not the reply, not the log, not the transcript.
    expectNoSecretAnywhere()
  })

  it('a surface that throws says nothing was saved, and leaks neither the key nor the internals', async () => {
    config.credentials = {
      allowed: async () => true,
      list: async () => ({ agents: [], shared: {}, workspace: {}, hostEnv: {} }),
      setKey: async () => {
        throw new Error(`vault write failed at /srv/gotong/.gotong/vault.db for ${SECRET}`)
      },
    }
    await bridge.inject(imMsg(`/setkey assistant ${SECRET}`))
    const text = last(bridge).text
    expect(text).toContain('这把 key 没有被保存')
    // The thrown message carries an absolute path AND (in this hostile fixture)
    // the secret itself; neither may be echoed to the member.
    expect(text).not.toContain('/srv/gotong')
    expect(text).not.toContain(SECRET)
    // The hub-side warn used to be exempt from the leak check, and that exemption
    // WAS the bug: a store that quotes its own input turns `String(err)` into a
    // plaintext key in the operator's log. The invariant is "the key reaches the
    // vault and nothing else" — it cannot depend on every layer below choosing
    // not to repeat what it was handed. So the warn is redacted at the one place
    // that still has the secret in hand, and the leak sweep now covers the log too.
    const warn = logs.find((l) => l.msg === 'im setkey failed')
    expect(warn).toBeDefined()
    const errText = String((warn?.data as { err?: unknown } | undefined)?.err)
    expect(errText).toContain('<redacted>')
    // Redaction, not suppression: the part an operator debugs with survives.
    expect(errText).toContain('/srv/gotong')
    expect(seenTasks).toHaveLength(0)
    expectNoSecretAnywhere()
  })

  it('/keys renders slots, the real priority order, and never a value', async () => {
    config.credentials = {
      allowed: async () => true,
      list: async () => ({
        agents: [
          { agentId: 'pinned', provider: 'anthropic', envName: 'MIMO_API_KEY', envPresent: false },
          { agentId: 'assistant', provider: 'openai-compatible', perAgentUpdatedAt: '2026-08-01T09:00:00.000Z' },
          { agentId: 'bare', provider: 'openai' },
        ],
        shared: { anthropic: true, openai: false },
        workspace: { anthropic: false, openai: false },
        hostEnv: { anthropic: false, openai: true },
      }),
      setKey: async () => {
        throw new Error('unused')
      },
    }
    await bridge.inject(imMsg('/keys'))
    const text = last(bridge).text
    // An empty pin is stated out loud rather than left as "pinned, so fine".
    expect(text).toContain('钉了环境变量 MIMO_API_KEY:✗ 没值(它现在没有 key)')
    expect(text).toContain('assistant(openai-compatible)— 专属 key:✓ 有(2026-08-01)')
    expect(text).toContain('bare(openai)— 专属 key:✗ 无')
    expect(text).toContain('共享池:anthropic ✓ · openai ✗')
    expect(text).toContain('服务器环境变量:anthropic ✗ · openai ✓')
    // Rendered from IM_KEY_PRIORITY, not typed as prose twice.
    expect(text).toContain('取用顺序:')
    for (const id of IM_KEY_PRIORITY) {
      expect(KEY_PRIORITY_ZH[id]).toBeDefined()
      expect(text).toContain(KEY_PRIORITY_ZH[id]!)
    }
  })

  it('every refusal code renders, and none of them echoes a secret', async () => {
    const outcomes: ImSetKeyOutcome[] = [
      { ok: false, code: 'bad_secret', reason: 'too_short' },
      { ok: false, code: 'bad_secret', reason: 'bad_chars' },
      { ok: false, code: 'unknown_target', agents: ['a'], providers: ['anthropic', 'openai'] },
      { ok: false, code: 'ambiguous_target', target: 'anthropic' },
      { ok: false, code: 'env_pinned', agentId: 'a', envName: 'MIMO_API_KEY' },
      { ok: false, code: 'mock_agent', agentId: 'm' },
      { ok: false, code: 'vendor_ambiguous', agents: ['mimo-bot'] },
    ]
    for (const outcome of outcomes) {
      config.credentials = {
        allowed: async () => true,
        list: async () => ({ agents: [], shared: {}, workspace: {}, hostEnv: {} }),
        setKey: async () => outcome,
      }
      await bridge.inject(imMsg(`/setkey some-target ${SECRET}`))
      const text = last(bridge).text
      expect(text).toContain('✗ 没存')
      expect(text).toContain('请手动删除你刚才那条消息')
    }
    expectNoSecretAnywhere()
  })

  it('swapped arguments do not get the key printed back into the chat', async () => {
    // `/setkey <key> <agent>` is a well-formed command that means something
    // else: it parses as target=<key>. Any refusal that echoed "I don't know
    // the target «…»" would publish a live key on exactly the slip a hurried
    // person makes. Hence: outcomes carry no member text, and the renderer
    // does not receive the raw target at all.
    const seen: string[] = []
    config.credentials = {
      allowed: async () => true,
      list: async () => ({ agents: [], shared: {}, workspace: {}, hostEnv: {} }),
      setKey: async (args) => {
        seen.push(args.target)
        return { ok: false, code: 'unknown_target', agents: ['assistant'], providers: ['anthropic'] }
      },
    }
    await bridge.inject(imMsg(`/setkey ${SECRET} assistant`))

    // The service really was handed the key as the target — the mistake is
    // reachable, which is why the reply matters.
    expect(seen).toEqual([SECRET])
    const text = last(bridge).text
    expect(text).toContain('先目标后 key')
    expect(text).toContain('可用的 agent:assistant')
    expectNoSecretAnywhere()
  })

  it('/help advertises both verbs', async () => {
    await bridge.inject(imMsg('/help'))
    expect(last(bridge).text).toContain('/keys')
    expect(last(bridge).text).toContain('/setkey <target> <key>')
  })
})

/**
 * Mirror of the router's private label map. Kept here (rather than exported)
 * so the assertion above proves the RENDERED line covers every id in
 * `IM_KEY_PRIORITY` — if a new tier is added without a label, the rendered
 * text would silently show a raw id and this lookup goes undefined.
 */
const KEY_PRIORITY_ZH: Record<string, string> = {
  'pinned-env': '钉死的环境变量',
  'per-agent': '专属',
  'org-pool': '共享池',
  'user-pool': '成员自带',
  workspace: '工作区',
  env: '服务器环境变量',
}

function last(bridge: FakeBridge): {
  to: ImUser
  text: string
  chatId?: string
  options?: { attachments?: ImAttachment[]; chatId?: string }
} {
  const out = bridge.outbound.at(-1)
  if (!out) throw new Error('no outbound message was sent')
  return out
}
