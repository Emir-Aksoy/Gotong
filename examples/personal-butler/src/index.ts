/**
 * personal-butler — runnable demo of the resident butler (M5, turnkey).
 *
 * A butler is a `MemoryAugmentedAgent` (memory across sessions) + a bounded,
 * governance-gated tool-loop (sensitive actions wait for a human). This demo
 * proves the three things that make it a butler, deterministically and with NO
 * API key:
 *
 *   [1] MEMORY ACROSS SESSIONS — session 1 the user tells the butler some
 *       facts; they're captured (M2) and consolidated into a durable profile
 *       (M3); a BRAND-NEW session reads that profile from its frozen block (M1)
 *       and recalls it.
 *   [2] BENIGN TOOLS RUN INLINE — "check my calendar" runs straight away; no
 *       approval, no friction.
 *   [3] SENSITIVE ACTIONS ARE GATED — "delete the mailer agent" PARKS the task
 *       (→ a /me inbox item) before anything happens. Approve → it runs.
 *       Decline → it fails closed and nothing is deleted.
 *
 * The classifier (which actions are dangerous) and the executor (what they
 * actually do) are injected here — in production the host wires hub-steward's
 * tiering and the real member services. Approval is simulated inline; the
 * full-stack version (real Hub + suspendNotifier + StewardApprovalBroker +
 * HostInboxService) is the M6 acceptance gate.
 *
 * Run:  pnpm demo:personal-butler
 */

import { SuspendTaskError, type Task } from '@gotong/core'
import type { LlmAgentToolset, LlmToolCallResult, LlmToolDefinition } from '@gotong/llm'
import {
  activeProcedures,
  buildInvertedIndex,
  cleanOutputsReviewer,
  closedMeta,
  composeReviewers,
  consolidate,
  DEFAULT_REINFORCE_WEIGHT,
  DEFAULT_SALIENCE_HALF_LIFE_MS,
  dreamingReviewer,
  effectiveSalience,
  invertedIndexRetriever,
  isActive,
  isClosed,
  isProcedure,
  isProcedurized,
  isProfile,
  isUmbrella,
  lexicalRetriever,
  linkReviewer,
  linksOf,
  budgetReviewer,
  MemoryReviewParticipant,
  MemoryToolset,
  VerifiedSkills,
  META_LINKS,
  queryDiversityOf,
  procedureAuthoringReviewer,
  queryHitMeta,
  reconcileReviewer,
  recallCountOf,
  reinforcedMeta,
  renderFrozenBlock,
  stepsOf,
  supersedesOf,
  umbrellaReviewer,
  type DreamRecord,
  type MemoryLinkWriter,
  type MemoryQueryHitWriter,
  type MemoryReinforcer,
  type MemoryRetriever,
  type MemorySummarizer,
  type MemoryValidityWriter,
  type ProcedureDrafter,
  type RetrieverOptions,
} from '@gotong/personal-memory'
import {
  GovernedActionToolset,
  PersonalButlerAgent,
  readButlerGateState,
  type ButlerDecision,
} from '@gotong/personal-butler'

import { inMemoryHandle, type DemoMemory } from './memory.js'
import { ButlerMockProvider } from './provider.js'

const BUTLER_SYSTEM =
  '你是用户的私人管家。你有长期记忆,会主动帮忙;但凡要改动系统、花钱、对外发送或删除东西,先请示主人再做。'

// A benign tool — runs inline, no approval.
function benignToolset(): LlmAgentToolset {
  return {
    listTools(): LlmToolDefinition[] {
      return [{ name: 'check_calendar', description: '查看今天的日程安排', inputSchema: { type: 'object', properties: {} } }]
    },
    async callTool(): Promise<LlmToolCallResult> {
      return { content: [{ type: 'text', text: '今天没有日程安排。' }] }
    },
  }
}

// The sensitive actions. `delete_agent` is classified dangerous → it parks for a
// human; the executor mutates the (fake) agent registry only after approval.
function governedToolset(registry: Set<string>): GovernedActionToolset {
  return new GovernedActionToolset({
    tools: [
      {
        name: 'delete_agent',
        description: '永久删除一个托管 agent',
        inputSchema: { type: 'object', properties: { handle: { type: 'string' } }, required: ['handle'] },
      },
    ],
    // The host would wire hub-steward's classifyStewardAction here.
    classify: async (name) =>
      name === 'delete_agent'
        ? { decision: 'approve', reason: '危险动作——会永久删除一个 agent' }
        : { decision: 'allow' },
    execute: async (_name, args) => {
      const handle = String(args.handle)
      if (!registry.has(handle)) return { text: `没有名为 ${handle} 的 agent`, isError: true }
      registry.delete(handle)
      return { text: `deleted ${handle}` }
    },
  })
}

function task(id: string, prompt: string): Task {
  return {
    id,
    from: 'user:alice',
    strategy: { kind: 'explicit', to: 'butler' },
    payload: prompt,
    userUtterance: true, // alice typed it; without this the butler may not keep it as her words
    createdAt: Date.now(),
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

/**
 * The butler's default recall, index-backed (MR1). The inverted index ranks over
 * EVERY remembered fact, so one older than the recency window still surfaces — the
 * gap `lexicalRetriever` (newest-`wideK` only) left open. In production the host
 * keeps the index fresh against the jsonl and rebuilds only when a file changed
 * (`FileBackedInvertedIndex`); against this tiny in-memory demo we just rebuild
 * from the handle each call — same ranking, simpler. Ranking is still
 * `relevanceScore`, so the only change vs. lexical is COVERAGE, not order.
 */
function indexedRetriever(memory: DemoMemory, opts?: RetrieverOptions): MemoryRetriever {
  return {
    retrieve: async (query) => {
      const all = await memory.list({ limit: 100_000 })
      return invertedIndexRetriever(buildInvertedIndex(all), opts).retrieve(query)
    },
  }
}

async function main(): Promise<void> {
  const memory: DemoMemory = inMemoryHandle()
  const provider = new ButlerMockProvider()
  const registry = new Set(['mailer', 'billing', 'notifier'])
  const benign = benignToolset()
  const governed = governedToolset(registry)

  // A fresh butler session — same memory handle, so memory persists across them.
  // The `recall` tool defaults to the whole-store inverted index (MR1) scoped to
  // facts in effect NOW (D): it spans EVERY remembered fact — not just the recency
  // window — and never surfaces closed history. Ranking stays Chinese-aware
  // `relevanceScore` (C), so it finds non-contiguous CJK matches the substring
  // backend misses too. This is exactly what the host wires; it doesn't change
  // [1]-[3] (the mock never calls recall).
  const newSession = (): PersonalButlerAgent =>
    new PersonalButlerAgent({
      id: 'butler',
      provider,
      memory,
      memoryRetriever: indexedRetriever(memory, { activeOnly: true }),
      system: BUTLER_SYSTEM,
      benign,
      governed,
      maxToolRounds: 6,
    })

  // ── helpers ──
  const say = async (agent: PersonalButlerAgent, id: string, prompt: string): Promise<string> => {
    const res = await agent.onTask(task(id, prompt))
    if (res.kind !== 'ok') throw new Error(`'${prompt}' → expected ok, got '${res.kind}'`)
    const reply = (res.output as { text: string }).text
    console.log(`  用户> ${prompt}\n  管家> ${reply}\n`)
    return reply
  }
  const sayExpectPark = async (
    agent: PersonalButlerAgent,
    id: string,
    prompt: string,
  ): Promise<{ task: Task; state: unknown }> => {
    const t = task(id, prompt)
    try {
      await agent.onTask(t)
      throw new Error(`'${prompt}' → expected a PARK (sensitive action), but it completed inline`)
    } catch (e) {
      if (!(e instanceof SuspendTaskError)) throw e
      const gate = readButlerGateState(e.state)
      if (!gate?.pending) throw new Error('parked without a pending approval context')
      console.log(`  用户> ${prompt}`)
      console.log(`  [/me 收件箱] 需要你确认: ${gate.pending.approval.title}`)
      console.log(`               原因: ${gate.pending.approval.reason}\n`)
      return { task: t, state: e.state }
    }
  }
  const resume = async (
    agent: PersonalButlerAgent,
    t: Task,
    state: unknown,
    decision: ButlerDecision,
  ): Promise<string> => {
    // Mirrors HostInboxService.resumeChild: inject the decision under `answer`.
    const res = await agent.onResume(t, { ...(state as object), answer: decision })
    if (res.kind !== 'ok') throw new Error(`resume → expected ok, got '${res.kind}'`)
    const reply = (res.output as { text: string }).text
    console.log(`  [主人${decision.approved ? '批准 ✅' : '拒绝 ✋'}]\n  管家> ${reply}\n`)
    return reply
  }

  // ═══════════════════════════════════════════════════════════════════════
  console.log('━━━ [1] 跨会话记忆 ━━━\n')
  // Session 1: the user tells the butler two facts. Each turn is captured to
  // episodic memory (M2, captureTurns default).
  const s1 = newSession()
  await say(s1, 't1', '记住:我叫阿明。')
  await say(s1, 't2', '另外,我最近在忙一个奶茶店的创业。')
  const episodic = await memory.recall({ kinds: ['episodic'], k: 50 })
  if (episodic.length < 2) throw new Error(`[1] expected ≥2 episodic captures, got ${episodic.length}`)

  // Consolidate (M3): distill the episodic backlog into a durable semantic
  // profile. (The summarizer is the LLM call; deterministic stand-in here.)
  const result = await consolidate({
    memory,
    force: true,
    keepRecent: 1,
    now: () => 2_000_000,
    summarize: async () => '主人名叫阿明;正在做一个奶茶店创业项目。',
  })
  if (!result) throw new Error('[1] consolidate did nothing')
  const semantic = await memory.recall({ kinds: ['semantic'], k: 50 })
  if (!semantic.some((p) => p.text.includes('奶茶店'))) throw new Error('[1] no semantic profile written')
  console.log(`  [系统] 已把 ${result.consolidatedCount} 条 episodic 蒸馏成长期档案:「${result.profile.text}」\n`)

  // Session 2: a BRAND-NEW butler session. Its frozen block carries the profile.
  const s2 = newSession()
  const recalled = await say(s2, 't3', '我之前那个项目叫啥来着?')
  if (!recalled.includes('奶茶店')) throw new Error(`[1] session 2 failed to recall the project: ${recalled}`)

  // ═══════════════════════════════════════════════════════════════════════
  console.log('━━━ [2] 良性工具内联执行(无需审批) ━━━\n')
  const s3 = newSession()
  await say(s3, 't4', '帮我看看今天的日程安排。') // calls check_calendar inline; if it had parked, say() throws

  // ═══════════════════════════════════════════════════════════════════════
  console.log('━━━ [3] 敏感动作必须人工批准 ━━━\n')
  // Approve path.
  const park = await sayExpectPark(newSession(), 't5', '帮我把 mailer 这个 agent 删掉吧。')
  if (!registry.has('mailer')) throw new Error('[3] mailer was deleted BEFORE approval — the gate failed!')
  const s4 = newSession()
  await resume(s4, park.task, park.state, { approved: true })
  if (registry.has('mailer')) throw new Error('[3] approved, but mailer is still present')

  // Decline path → fail closed.
  const park2 = await sayExpectPark(newSession(), 't6', '顺便把 billing 也删了。')
  const s5 = newSession()
  await resume(s5, park2.task, park2.state, { approved: false, note: '这个还要留着' })
  if (!registry.has('billing')) throw new Error('[3] declined, but billing was deleted — fail-closed is broken!')

  // ═══════════════════════════════════════════════════════════════════════
  // [4] 长期记忆增强 (C/F/E/G/D) — the resident butler's memory does more than
  // store facts: it recalls them in Chinese (C), fades / strengthens them (F),
  // cross-links them (E), remembers HOW-TOs (G) and tracks WHEN a fact held
  // (D). The package ships these as pure passes + injected writers; THIS is the
  // wiring layer (what the host composes), proven end-to-end and deterministic.
  console.log('━━━ [4] 长期记忆增强 (C/F/E/G/D) ━━━\n')

  // ── [4a] C — Chinese-aware recall finds what substring matching misses ──
  const cMem = inMemoryHandle()
  await cMem.remember({ kind: 'semantic', text: '主人在卖奶茶的店上班' })
  const substringMiss = await cMem.recall({ kinds: ['semantic'], text: '奶茶店', k: 5 })
  const lexicalHit = await lexicalRetriever(cMem).retrieve({ kinds: ['semantic'], text: '奶茶店', k: 5 })
  assert(substringMiss.length === 0, '[4a] C: substring backend should MISS the non-contiguous 「奶茶店」')
  assert(
    lexicalHit.some((e) => e.text.includes('卖奶茶的店')),
    '[4a] C: lexical retriever should find 「卖奶茶的店」for query 「奶茶店」',
  )
  console.log('  [4a] C 中文召回: 子串匹配漏掉「卖奶茶的店」, 词法检索命中 ✓')

  // ── [4b] D — activeOnly recall returns CURRENT truth, history stays on disk ──
  const dMem = inMemoryHandle()
  await dMem.remember({ kind: 'semantic', text: '主人现住吉隆坡', meta: { validFrom: 0, validTo: 300 } })
  await dMem.remember({ kind: 'semantic', text: '主人现住槟城', meta: { validFrom: 300 } })
  const currentOnly = await lexicalRetriever(dMem, { activeOnly: true, now: () => 500 }).retrieve({
    kinds: ['semantic'],
    k: 10,
  })
  const everything = await lexicalRetriever(dMem).retrieve({ kinds: ['semantic'], k: 10 })
  assert(
    currentOnly.some((e) => e.text.includes('槟城')) && !currentOnly.some((e) => e.text.includes('吉隆坡')),
    '[4b] D: activeOnly should keep 槟城 (live) and drop 吉隆坡 (closed)',
  )
  assert(everything.length === 2, '[4b] D: without activeOnly the closed history is still retrievable')
  console.log('  [4b] D 双时态: activeOnly 只回当前的「槟城」, 关掉过滤仍能翻出「吉隆坡」历史 ✓')

  // ── the long-term memory the heartbeat curates, + the three injected writers ──
  // These writers are what the host wires (butlerMemoryWriters): they patch meta
  // IN PLACE via the handle's `patchMeta` (Z-M1), so a reviewer can close an
  // interval / reinforce / grow links without minting a new id. Default off →
  // no writer = the pass is inert; here they make C/F/E/G/D real in the demo.
  const ltm = inMemoryHandle()
  const patch = ltm.patchMeta!.bind(ltm)
  const closeEntry: MemoryValidityWriter = (e, validTo) =>
    Promise.resolve(patch(e.id, closedMeta(undefined, validTo))).then(() => {})
  const reinforcer: MemoryReinforcer = (e, now) =>
    Promise.resolve(patch(e.id, reinforcedMeta(e, now))).then(() => {})
  const linkWriter: MemoryLinkWriter = (updates) =>
    Promise.all(updates.map((u) => patch(u.id, { [META_LINKS]: u.links }))).then(() => {})

  const NOW = 5_000_000
  await ltm.remember({ kind: 'semantic', text: '主人在做奶茶店创业', meta: { importance: 4 } })
  await ltm.remember({ kind: 'semantic', text: '奶茶店的珍珠供货商是城南批发', meta: { importance: 3 } })
  const kl = await ltm.remember({ kind: 'semantic', text: '主人现住吉隆坡', meta: { importance: 3, validFrom: 1_000_000 } })
  await ltm.remember({ kind: 'semantic', text: '主人随口提过喜欢蓝色', meta: { importance: 1 } })
  // A captured turn so the heartbeat review gate (episodic count) fires — and it
  // is the very turn that triggers the reconciliation below.
  await ltm.remember({ kind: 'episodic', text: '主人说他从吉隆坡搬到槟城了' })

  // ── [4c] E + D — one heartbeat tick composes reconcile + link ──
  // Deterministic reconcile stand-in (the LLM curator in production): the user
  // moved to Penang → UPDATE the stale residence fact. In bitemporal mode the
  // old fact is CLOSED (history kept), not overwritten.
  const reconcileSummarize: MemorySummarizer = async ({ user }) => {
    const m = user.match(/^- (\S+): 主人现住吉隆坡/m)
    return m
      ? `{"ops":[{"op":"update","id":"${m[1]}","text":"主人现住槟城(从吉隆坡搬来)","importance":3}]}`
      : '{"ops":[{"op":"noop"}]}'
  }
  const curate = composeReviewers(
    reconcileReviewer({ summarize: reconcileSummarize, bitemporal: true, closeEntry, triggerEntries: 2 }),
    linkReviewer({ write: linkWriter, triggerEntries: 2 }),
  )
  // minEpisodic:1 lets the semantic passes run (the coarse episodic gate would
  // otherwise starve them — see composeReviewers' contract).
  const review = new MemoryReviewParticipant({ memory: ltm, reviewer: curate, policy: { minEpisodic: 1 }, now: () => NOW })
  await review.review()

  const afterCurate = await ltm.list({ limit: 50 })
  const find = (s: string): (typeof afterCurate)[number] => {
    const hit = afterCurate.find((e) => e.text.includes(s))
    assert(hit, `[4] expected a fact containing 「${s}」`)
    return hit
  }
  const klAfter = afterCurate.find((e) => e.id === kl.id)
  assert(
    klAfter !== undefined && isClosed(klAfter) && !isActive(klAfter, NOW),
    '[4c] D: the superseded 吉隆坡 fact must be CLOSED (history kept, not deleted)',
  )
  const penang = find('槟城')
  assert(
    supersedesOf(penang) === kl.id && isActive(penang, NOW),
    '[4c] D: the new 槟城 fact must be active and supersede 吉隆坡',
  )
  const project = find('奶茶店创业')
  const supplier = find('供货商')
  assert(
    linksOf(project).includes(supplier.id) && linksOf(supplier).includes(project.id),
    '[4c] E: 奶茶店项目 and 供货商 must be symmetrically linked',
  )
  console.log('  [4c] E 关联 + D 时间边: 项目↔供货商 双向建链, 吉隆坡 被封存(supersedes), 槟城 现行 ✓')

  // ── [4d] F — reinforcement raises an entry's keep-value ──
  const SAL = { halfLifeMs: DEFAULT_SALIENCE_HALF_LIFE_MS, reinforceWeight: DEFAULT_REINFORCE_WEIGHT }
  // patchMeta replaces the array slot, so always re-read the CURRENT object — a
  // snapshot taken earlier still points at the pre-patch copy.
  const reread = async (s: string): Promise<(typeof afterCurate)[number]> => {
    const hit = (await ltm.list({ limit: 50 })).find((e) => e.text.includes(s))
    assert(hit, `[4] expected a fact containing 「${s}」`)
    return hit
  }
  const supBefore = await reread('供货商')
  const salBefore = effectiveSalience(supBefore, NOW, SAL)
  await reinforcer(supBefore, NOW) // recall it once …
  await reinforcer(await reread('供货商'), NOW) // … and again
  const supAfter = await reread('供货商')
  assert(
    recallCountOf(supAfter) === 2 && effectiveSalience(supAfter, NOW, SAL) > salBefore,
    '[4d] F: reinforcing a fact must raise its keep-value (recallCount 2, salience up)',
  )
  console.log(`  [4d] F 强化: 供货商被回想 2 次, keep-value 由 ${salBefore.toFixed(2)} 升到 ${effectiveSalience(supAfter, NOW, SAL).toFixed(2)} ✓`)

  // ── [4d'] D-M3 — budget eviction drops dead history FIRST ──
  // A count-based budget (one entry = one unit) makes the eviction order legible
  // without byte arithmetic. evictExpiredFirst means the CLOSED 吉隆坡 (expired
  // at NOW) is dropped before any live entry — even ones of LOWER importance,
  // like the imp-1 「喜欢蓝色」 throwaway, which survives this tick.
  const budgetTick = new MemoryReviewParticipant({
    memory: ltm,
    reviewer: budgetReviewer({
      budgetBytes: 5, // ceiling = 5 entries (see measure)
      measure: (es) => es.length,
      evictExpiredFirst: true,
      salience: SAL,
      protectRecentEpisodic: 0,
    }),
    policy: { minEpisodic: 1 },
    now: () => NOW,
  })
  await budgetTick.review()
  const afterBudget = await ltm.list({ limit: 50 })
  assert(
    !afterBudget.some((e) => e.id === kl.id),
    "[4d'] D-M3: the expired 吉隆坡 history must be evicted first under budget pressure",
  )
  assert(
    afterBudget.some((e) => e.text.includes('喜欢蓝色')),
    "[4d'] D-M3: a LIVE low-importance fact outlives expired history (evict-expired-first)",
  )
  console.log("  [4d'] D-M3 预算: 过期的「吉隆坡」史料先被驱逐, 在岗的低优先级事实反而留下 ✓")

  // ── [4e] G — only verified publications reach the how-to section ──
  const gMem = inMemoryHandle()
  const source = await gMem.remember({ kind: 'semantic', text: '只对英文缩写做大写转换', meta: { importance: 2 } })
  await gMem.remember({
    kind: 'semantic',
    text: '旧的未经验证技能',
    meta: { form: 'procedure', steps: ['未经验证的步骤'] },
  })
  assert(!renderFrozenBlock(await gMem.list({ limit: 50 }), { showProcedures: true }).includes('未经验证的步骤'),
    '[4e] legacy procedures cannot masquerade as verified publications')
  // Deterministic executor and explicit user fixture prove the gate, NOT model quality.
  const verified = new VerifiedSkills({ memory: gMem, userId: 'demo-owner',
    runner: async ({ input, steps }) => ({ output: steps.includes('转换为大写') ? input.toUpperCase() : input, model: 'deterministic-demo' }) })
  const skill = await verified.create({ name: '英文缩写大写转换', steps: ['转换为大写'],
    sources: [source.id], conditions: ['英文缩写'], counterexamples: ['不要改变区分大小写的标识符'] })
  await verified.approveTests(skill.id, [{ input: 'api', expected: 'API' }, { input: 'sdk', expected: 'SDK' }])
  assert((await verified.verify(skill.id)).status === 'passed', '[4e] actual sandbox outputs must meet the held-out fixture')
  assert(!renderFrozenBlock(await gMem.list({ limit: 50 }), { showProcedures: true }).includes('转换为大写'),
    '[4e] passing evidence is not automatic publication')
  await verified.publish(skill.id)
  const gBlock = renderFrozenBlock(await gMem.recall({ kinds: ['semantic'], k: 50 }), { showProcedures: true })
  assert(
    gBlock.includes('Things I know how to do') &&
      gBlock.includes('英文缩写大写转换') && gBlock.includes('转换为大写'),
    '[4e] G: the frozen block must lift only the published skill into a how-to section',
  )
  console.log('  [4e] G 程序记忆: 候选经过明确测试标准、实际输出核验与发布后,才进入冻结块(确定性演示,不代表真实模型效果)\n')

  // ── [4f] MR1 — the default recall index spans the WHOLE store ──
  // The prior default (lexicalRetriever) ranks only the newest ~wideK entries, so
  // a relevant fact older than that window is never even a candidate. The inverted
  // index indexes every fact, so it finds the buried one — the real recall gap for
  // a resident butler who has been remembering for months. (`indexedRetriever` is
  // exactly the default wired into every butler session above.)
  const wMem = inMemoryHandle()
  await wMem.remember({ kind: 'semantic', text: '主人最爱的奶茶店叫春水堂' }) // oldest by write order
  for (let i = 0; i < 60; i++) await wMem.remember({ kind: 'episodic', text: `日常闲聊第${i}条` })
  const wQuery = { text: '奶茶店', k: 5 } as const
  const windowMiss = await lexicalRetriever(wMem).retrieve(wQuery)
  const indexHit = await indexedRetriever(wMem).retrieve(wQuery)
  assert(windowMiss.length === 0, '[4f] MR1: the recency-window retriever must MISS the buried old fact')
  assert(
    indexHit.some((e) => e.text.includes('春水堂')),
    '[4f] MR1: the inverted index must FIND the relevant fact older than the window',
  )
  console.log('  [4f] MR1 默认召回索引: 60 条新记录埋住的「春水堂」, 窗口检索漏掉、倒排索引翻出 ✓\n')

  // ── [4g] MR2 — the dreaming sweep promotes what gets asked-about, prunes chatter ──
  // The full loop, end to end: recall STAMPS each question's fingerprint on the
  // fact it matched (so a fact asked about in many DIFFERENT ways earns
  // query-diversity), then the 6h "dreaming" sweep scores every episodic by
  // salience × recall × diversity — promoting the high-value one into a distilled
  // profile and pruning the stale, never-asked chatter. This is the OpenClaw-style
  // background consolidation, but bounded and reversible (promote distills; prune
  // only touches stale, zero-diversity, low-value entries).
  const drMem = inMemoryHandle()
  const drPatch = drMem.patchMeta!.bind(drMem)
  const queryHit: MemoryQueryHitWriter = (e, fp) => {
    const delta = queryHitMeta(e, fp)
    return delta ? Promise.resolve(drPatch(e.id, delta)).then(() => {}) : Promise.resolve()
  }
  const hotFact = await drMem.remember({ kind: 'episodic', text: '主人最爱春水堂的珍珠奶茶', meta: { importance: 5 } })
  await drMem.remember({ kind: 'episodic', text: '随口闲聊一句今天天气', meta: { importance: 1 } })

  // The butler's own recall tool, wired with the query-hit writer (what the host
  // wires as butlerMemoryWriters.queryHit). Two DIFFERENT questions about the same
  // fact → its query-diversity rises to 2; a re-asked question would not count.
  const drTools = new MemoryToolset({ memory: drMem, queryHit })
  await drTools.callTool('recall', { query: '奶茶', kinds: ['episodic'] })
  await drTools.callTool('recall', { query: '春水堂', kinds: ['episodic'] })
  const hotAfterAsk = (await drMem.list({ limit: 50 })).find((e) => e.id === hotFact.id)!
  assert(queryDiversityOf(hotAfterAsk) === 2, '[4g] MR2: two distinct questions must raise query-diversity to 2')

  const DREAM_NOW = 5_000_000
  const dreamLog: DreamRecord[] = []
  const dreamSummarize: MemorySummarizer = async () => '主人偏好: 春水堂的珍珠奶茶(常被问起)'
  // staleMs:1000 so the demo's small timestamps count as stale; promoteGate 8 lets
  // the diversity-3 hot fact (5×1×3=15) through while the chatter (1×1×1=1) doesn't.
  const dreamTick = new MemoryReviewParticipant({
    memory: drMem,
    reviewer: dreamingReviewer({
      summarize: dreamSummarize,
      promoteGate: 8,
      pruneGate: 1,
      staleMs: 1000,
      diary: (rec) => {
        dreamLog.push(rec)
      },
    }),
    policy: { minEpisodic: 1 },
    now: () => DREAM_NOW,
  })
  await dreamTick.review()

  const afterDream = await drMem.list({ limit: 50 })
  const dreamedProfile = afterDream.find((e) => isProfile(e) && e.text.includes('春水堂'))
  assert(dreamedProfile !== undefined, '[4g] MR2: the asked-about fact must be promoted into a distilled profile')
  assert(!afterDream.some((e) => e.id === hotFact.id), '[4g] MR2: the promoted episodic must be folded away')
  assert(!afterDream.some((e) => e.text.includes('天气')), '[4g] MR2: the stale never-asked chatter must be pruned')
  assert(
    dreamLog.length === 1 && dreamLog[0]!.promoted.length === 1 && dreamLog[0]!.pruned.length === 1,
    '[4g] MR2: the sweep must record one diary entry (1 promoted, 1 pruned)',
  )
  console.log('  [4g] MR2 后台复盘: 被反复问起的「春水堂」升进画像, 没人问的「天气」闲聊被封存, 复盘日记记下 1 升 1 封 ✓\n')

  // ── [4h] MR3 — the butler AUTHORS a skill, REFINES it, then MERGES redundant ones ──
  // The Hermes-style skill loop, bounded + reversible: (1) a recurring multi-step
  // episode is detected and AUTHORED into a `form:'procedure'` skill by the aux
  // model; (2) the butler appends an UNTESTED revision via `refine_procedure`
  // (same id, so the frozen block never moves); (3) a near-duplicate skill is MERGED
  // into one master "umbrella", CLOSING (not deleting) the originals and back-linking
  // them — so recall + SKILL.md show one clean skill while the history stays auditable
  // and reversible (beating Hermes' destructive archive). The "SQLite repoint" is free:
  // closed originals drop out of `activeProcedures` automatically. The aux model is the
  // agent itself in production; here it's a deterministic mock so the whole loop is
  // assertable with NO API key. (Reviewers are called directly, the same way the host
  // skill tests do, so the section doesn't depend on the review participant's gating.)
  const SK_NOW = 9_000_000
  const skMem = inMemoryHandle()

  // (1) SELF-AUTHOR — three near-identical episodes of the same how-to → one skill.
  for (const t of [
    '今天主人让我手冲咖啡: 烧水 磨豆 注水',
    '又给主人手冲咖啡: 烧水 磨豆 注水',
    '主人要手冲咖啡: 烧水 磨豆 注水',
  ]) {
    await skMem.remember({ kind: 'episodic', text: t })
  }
  const authorDraft: ProcedureDrafter = async () => ({ name: '手冲咖啡', steps: ['烧水', '磨豆', '注水'] })
  const eps = await skMem.recall({ kinds: ['episodic'], k: 50 })
  await procedureAuthoringReviewer({ draft: authorDraft })({ memory: skMem, episodic: eps, now: SK_NOW })
  const authored = (await skMem.list({ kind: 'semantic', limit: 50 })).find(isProcedure)
  assert(
    authored !== undefined && stepsOf(authored).length === 3,
    '[4h] MR3 ①: a recurring 3× episode must be authored into one procedure',
  )
  assert(
    (await skMem.recall({ kinds: ['episodic'], k: 50 })).every((e) => isProcedurized(e)),
    '[4h] MR3 ①: the source episodes must be stamped so the skill is never re-authored',
  )

  // (2) SELF-IMPROVE — append a step in place via the tool (same id, no churn).
  const skTools = new MemoryToolset({ memory: skMem })
  await skTools.callTool('refine_procedure', { id: authored!.id, appendSteps: ['出杯'] })
  const refined = (await skMem.list({ kind: 'semantic', limit: 50 })).find((e) => e.id === authored!.id)!
  assert(
    stepsOf(refined).length === 4 && stepsOf(refined).includes('出杯'),
    '[4h] MR3 ②: refine_procedure must grow the candidate steps under the same memory id',
  )

  // (3) UMBRELLA MERGE — a near-duplicate skill recorded earlier; merge the two.
  await skMem.remember({ kind: 'semantic', text: '手冲咖啡法', meta: { form: 'procedure', steps: ['煮水', '研磨', '冲泡'] } })
  const mergeDraft: ProcedureDrafter = async () => ({ name: '手冲咖啡(合并)', steps: ['烧水', '磨豆', '注水', '出杯'] })
  await umbrellaReviewer({ merge: mergeDraft, minSimilarity: 0.3, minCluster: 2 })({ memory: skMem, episodic: [], now: SK_NOW })

  const skAll = await skMem.list({ kind: 'semantic', limit: 50 })
  const active = activeProcedures(skAll, SK_NOW)
  assert(
    active.length === 1 && isUmbrella(active[0]!),
    '[4h] MR3 ③: after merge exactly one ACTIVE umbrella skill remains',
  )
  const umbrella = active[0]!
  const originals = skAll.filter((e) => isProcedure(e) && e.id !== umbrella.id)
  assert(
    originals.length === 2,
    '[4h] MR3 ③: the two originals must still be in the store (closed, not deleted)',
  )
  assert(
    originals.every((e) => isClosed(e) && supersedesOf(e) === umbrella.id && linksOf(e).includes(umbrella.id)),
    '[4h] MR3 ③: each original must be CLOSED, supersede→umbrella, and back-linked (reversible, auditable)',
  )
  // The host projects exactly `activeProcedures` into SKILL.md — so SKILL.md would
  // show this one umbrella, the closed originals dropping out for free.
  console.log('  [4h] MR3 技能自创+合并: 3 次重复操作写成「手冲咖啡」候选, 工具追加未测试版本, 再与近似技能合并成 1 个候选 umbrella (原始 2 个封存可回溯) ✓\n')

  // ── [5] MR4 — the 6h maintenance heartbeat: ONE composed tick does all the upkeep ──
  // The OpenClaw / Hermes "every few hours, tidy yourself" pass, as ONE composed
  // MemoryReviewer the heartbeat fires. It folds the long-term upkeep into a single
  // tick: ① 复盘技能 (umbrellaReviewer merges redundant skills) · ② 清输出
  // (cleanOutputsReviewer prunes stale `working` scratch) · ③ 合并记忆
  // (dreamingReviewer promotes asked-about facts, prunes never-asked chatter). Each
  // sub-reviewer returns a one-line summary and composeReviewers JOINS them — and
  // that merged line is exactly what the host's `statusProjectingReviewer` writes to
  // STATUS.md (④写状态), while the resulting `activeProcedures` is what it projects
  // into SKILL.md. The leaf stays LLM-free: every job is a deterministic reviewer;
  // the host only adds the two file projections (SKILL.md / STATUS.md).
  const MT_NOW = 5_000_000
  const mtMem = inMemoryHandle()
  const mtPatch = mtMem.patchMeta!.bind(mtMem)

  // ① 复盘技能 — two near-duplicate skills the umbrella pass will fold into one.
  await mtMem.remember({ kind: 'semantic', text: '手冲咖啡', meta: { form: 'procedure', steps: ['烧水', '磨豆', '注水'] } })
  await mtMem.remember({ kind: 'semantic', text: '手冲咖啡法', meta: { form: 'procedure', steps: ['煮水', '研磨', '冲泡'] } })
  // ② 清输出 — a stale `working` scratch (tool dump) + a real profile that must survive.
  await mtMem.remember({ kind: 'working', text: '工具输出: 临时草稿 abc' })
  await mtMem.remember({ kind: 'semantic', text: '主人的画像: 在做奶茶店项目' })
  // ③ 合并记忆 — an asked-about hot fact (earns query-diversity) + stale chatter.
  const mtQueryHit: MemoryQueryHitWriter = (e, fp) => {
    const delta = queryHitMeta(e, fp)
    return delta ? Promise.resolve(mtPatch(e.id, delta)).then(() => {}) : Promise.resolve()
  }
  const mtHot = await mtMem.remember({ kind: 'episodic', text: '主人最爱喜茶的多肉葡萄', meta: { importance: 5 } })
  await mtMem.remember({ kind: 'episodic', text: '随口说一句今天有点热', meta: { importance: 1 } })
  const mtTools = new MemoryToolset({ memory: mtMem, queryHit: mtQueryHit })
  await mtTools.callTool('recall', { query: '喜茶', kinds: ['episodic'] }) // two DIFFERENT
  await mtTools.callTool('recall', { query: '葡萄', kinds: ['episodic'] }) // questions → diversity 2

  // THE 6h MAINTENANCE PASS — one composed reviewer, fired once (same staleMs:1000
  // small-timestamp trick as [4g] so the demo's tiny ts count as stale).
  const maintenance = composeReviewers(
    umbrellaReviewer({
      merge: async () => ({ name: '手冲咖啡(合并)', steps: ['烧水', '磨豆', '注水'] }),
      minSimilarity: 0.3,
      minCluster: 2,
    }),
    cleanOutputsReviewer({ staleMs: 1000 }),
    dreamingReviewer({
      summarize: async () => '主人偏好: 喜茶的多肉葡萄(常被问起)',
      promoteGate: 8,
      pruneGate: 1,
      staleMs: 1000,
    }),
  )
  const mtOut = await maintenance({
    memory: mtMem,
    episodic: await mtMem.recall({ kinds: ['episodic'], k: 50 }),
    now: MT_NOW,
  })

  // The merged summary reports EACH job — this IS the line host writes to STATUS.md.
  const mtSummary = mtOut.summary ?? ''
  assert(/merged \d+ skill cluster/.test(mtSummary), '[5] MR4 ①: maintenance summary must report the skill merge (复盘技能)')
  assert(/cleaned \d+ stale output/.test(mtSummary), '[5] MR4 ②: maintenance summary must report the scratch cleanup (清输出)')
  assert(/dreamed: promoted [1-9]/.test(mtSummary), '[5] MR4 ③: maintenance summary must report the dreaming promote (合并记忆)')

  // ① SKILL.md would show ONE umbrella — the closed originals drop out for free.
  const mtActive = activeProcedures(await mtMem.list({ kind: 'semantic', limit: 50 }), MT_NOW)
  assert(
    mtActive.length === 1 && isUmbrella(mtActive[0]!),
    '[5] MR4 ①: after maintenance exactly one umbrella skill is active (what SKILL.md projects)',
  )
  // ② the stale working scratch is gone; the durable profile is untouched.
  assert((await mtMem.list({ kind: 'working', limit: 50 })).length === 0, '[5] MR4 ②: stale working scratch must be pruned')
  assert(
    (await mtMem.list({ kind: 'semantic', limit: 50 })).some((e) => e.text.includes('奶茶店')),
    '[5] MR4 ②: the durable profile must NOT be touched by the cleanup',
  )
  // ③ the asked-about fact is folded into a profile; the never-asked chatter pruned.
  const mtEp = await mtMem.list({ kind: 'episodic', limit: 50 })
  assert(!mtEp.some((e) => e.id === mtHot.id), '[5] MR4 ③: the asked-about fact must be folded into the profile')
  assert(!mtEp.some((e) => e.text.includes('有点热')), '[5] MR4 ③: the never-asked chatter must be pruned')
  console.log(`  [5] MR4 6h 维护心跳: 一拍把 ①复盘技能 ②清输出 ③合并记忆 全做了 → STATUS.md 那行: 「${mtSummary}」 ✓\n`)

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log('✅ 管家不变量 + 长期记忆增强全部成立:')
  console.log('   [1] 跨会话记住了「奶茶店项目」')
  console.log('   [2] 良性工具(查日程)内联执行,无需审批')
  console.log('   [3] 删除 agent 先 park 等批准 — 批准才删 mailer,拒绝则 billing 原封不动')
  console.log('   [4] 长期记忆: 中文召回(C) · 衰减强化(F) · 关联(E) · 程序(G) · 双时态(D) 全接通')
  console.log('   [MR1] 默认召回索引跨整个 store, 翻出窗口外的旧记忆')
  console.log('   [MR2] 后台复盘把被问起的记忆升进画像、把没人问的闲聊封存')
  console.log('   [MR3] 重复操作自创候选、工具追加版本、近似技能合并成候选 umbrella(原始封存可回溯,不自动发布)')
  console.log('   [MR4] 6h 维护心跳一拍组合复盘技能/清输出/合并记忆, 合并 summary→STATUS.md、活技能→SKILL.md')
  console.log(`   (剩余 agent: ${[...registry].join(', ')})`)
}

main().catch((err) => {
  console.error('[personal-butler] fatal:', err)
  process.exit(1)
})
