/**
 * 记忆出口的服务层,用真实的文件存储跑(记忆 jsonl、知识库、任务本、生活档案都是真的)。
 *
 * 钉住的事:
 *   - 没有规则 = 全部拒绝,而且根本不去碰记忆文件;
 *   - 规则在召回之前生效:拒绝的来源搜不到、读不到、不影响别的命中;读不到时的回话与
 *     「条目不存在」是同一句;
 *   - 全部放行时,与阿同自己的 search_memory 命中一致;
 *   - 限量(每分钟次数、每日字节,重启不清零);每次调用一行记录,记录写不进去就不交内容;
 *   - 登记在共享的用户活动登记器里:隔离后拒绝,排空会等正在进行的读取;
 *   - 对成员的记忆目录零写入。
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Logger } from '@gotong/core'
import { buildTurnCapture, consolidateTiered, promoteCluster } from '@gotong/personal-memory'
import {
  MemoryAccessToolset,
  egressMemoryEntry,
  enumerateLifeSearchNodes,
  openKnowledgeLibrary,
  openLifeArchive,
  openLongRunDossierStore,
  openTaskNotebook,
} from '@gotong/personal-butler'

import { openButlerRecallIndex } from '../src/butler-recall-index.js'
import { butlerLongRunRoot } from '../src/butler-space-dirs.js'
import { ButlerUserActivity } from '../src/butler-user-activity.js'
import { FileButlerUserIsolation } from '../src/butler-user-isolation.js'
import {
  EGRESS_CALLS_PER_MINUTE,
  EGRESS_DAILY_BYTES,
  EGRESS_MIN_CALL_BYTES,
  EGRESS_REFUSAL_LOG_INTERVAL_MS,
  MemoryEgressService,
  type EgressCaller,
  type EgressResult,
} from '../src/memory-egress-service.js'
import { EGRESS_LOG_ID_CHARS, EGRESS_LOG_ROTATE_BYTES, EgressStore, type EgressLogRow } from '../src/memory-egress-store.js'
import { buildButlerMemoryNetProvider } from '../src/personal-butler-memory-net.js'
import { openButlerMemory } from '../src/personal-butler-memory.js'
import { quoted } from './memory-egress-fixtures.js'

const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger
  },
}

const user = { kind: 'user' } as const
/** 一轮对话的原文:成员问了财务,阿同照着财务档案答了。 */
const TURN_TEXT = '用户:我这个月信用卡欠款多少\n阿同:财务档案里记的是信用卡欠款三万,下月五号还'
const START = Date.parse('2026-12-30T04:00:00.000Z')

type Hit = { id: string; revision: string; store: string; excerpt: string; dossier?: string }
type SearchPayload = { hits: Hit[]; more: boolean; sources: { available: string[]; requestable: string[] } }

const ok = (r: EgressResult): Record<string, unknown> => {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.message}`)
  return r.payload
}
const hits = (r: EgressResult): Hit[] => (ok(r) as unknown as SearchPayload).hits

/** 一个目录下所有文件的「相对路径 → 内容哈希」。 */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string): void => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name)
      const r = rel ? `${rel}/${name}` : name
      if (statSync(full).isDirectory()) walk(full, r)
      else out[r] = createHash('sha256').update(readFileSync(full)).digest('hex')
    }
  }
  if (existsSync(dir)) walk(dir, '')
  return out
}

describe('MemoryEgressService', () => {
  let tmp: string
  let memoryRoot: string
  let egressRoot: string
  let clock: number
  let activity: ButlerUserActivity
  let svc: MemoryEgressService
  const now = (): number => clock
  const alice: EgressCaller = { userId: 'alice', credentialId: 'key-a', label: 'Claude' }

  const userDir = (id: string): string => join(memoryRoot, 'user', id)
  const newService = (): MemoryEgressService =>
    new MemoryEgressService({ memoryRoot, userActivity: activity, logger: silentLogger, now })
  const allow = (userId: string, sources: Record<string, string>): Promise<unknown> =>
    svc.savePolicy(userId, { enabled: true, sources })
  const log = (userId = 'alice'): EgressLogRow[] => {
    const file = join(egressRoot, 'user', userId, 'access.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as EgressLogRow) : []
  }

  /**
   * 给一位成员种下四类内容:两条长期记忆加一轮对话原文、两篇知识库、一条任务、健康 / 事业 / 心境
   * 三本档案。对话原文那条与生产上每轮结束时自动捕获的形状相同(`episodic` + `meta.turn`)。
   */
  async function seed(userId: string, opts: { knowledge?: boolean } = {}): Promise<void> {
    const memory = openButlerMemory({ rootDir: memoryRoot, userId, logger: silentLogger })
    await memory.remember(quoted('咖啡机出水慢,上次是滤网堵了'))
    await memory.remember(quoted('店里的租金每月八千'))
    await memory.remember({ kind: 'episodic', text: TURN_TEXT, meta: { turn: true } })
    if (opts.knowledge !== false) {
      const kb = openKnowledgeLibrary({ dir: join(userDir(userId), 'knowledge'), logger: silentLogger })
      await kb.write('coffee.md', `# 咖啡机保养\n\n咖啡机出水慢多半是水垢。${'先检查滤网和水垢,再看水泵压力。'.repeat(220)}`)
      await kb.write('rent.md', '# 租约\n\n租金按季度付,合同到明年六月。')
    }
    const tasks = openTaskNotebook({ file: join(userDir(userId), 'tasks.json'), logger: silentLogger })
    await tasks.openNote({ title: '修咖啡机出水慢', steps: ['买除垢剂', '清滤网'] })
    const life = openLifeArchive({ dir: join(userDir(userId), 'life'), logger: silentLogger })
    await life.ensureRegistry()
    await life.appendRecord({ stream: 'health.condition', fields: { kind: '伤病', detail: '右膝疼,搬咖啡机扭到的' }, source: user })
    await life.appendRecord({ stream: 'career.project', fields: { name: '咖啡店二号店选址', status: '进行' }, source: user })
    await life.appendRecord({ stream: 'mind.mood', fields: { mood: 2, note: '咖啡店的事让人焦虑' }, source: user })
  }

  /** 阿同自己搜一次(管家工厂里 memoryNet + memoryAccess 的接法),只接记忆这一个店。 */
  async function butlerSearch(query: string, entryFilter?: (e: { kind?: unknown; meta?: unknown }) => boolean): Promise<Hit[]> {
    const index = openButlerRecallIndex({ rootDir: memoryRoot, userId: 'alice', logger: silentLogger, fusion: {} })
    const butler = new MemoryAccessToolset({
      net: buildButlerMemoryNetProvider({
        userId: 'alice',
        recallIndex: entryFilter
          ? { allEntries: async () => (await index.allEntries()).filter(entryFilter), assertUsable: () => index.assertUsable() }
          : index,
        logger: silentLogger,
      }),
    })
    const r = await butler.callTool('search_memory', { query })
    return (JSON.parse((r.content[0] as { text: string }).text) as { hits: Hit[] }).hits
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'egress-svc-'))
    memoryRoot = join(tmp, 'butler', 'memory')
    egressRoot = join(tmp, 'butler', 'egress')
    mkdirSync(memoryRoot, { recursive: true })
    clock = START
    activity = new ButlerUserActivity(new FileButlerUserIsolation(memoryRoot))
    svc = newService()
  })

  afterEach(() => {
    chmodSync(tmp, 0o700)
    rmSync(tmp, { recursive: true, force: true })
  })

  describe('默认关闭', () => {
    it('没有规则时什么都搜不到,而且没有去打开记忆', async () => {
      await seed('alice')
      const before = fingerprint(memoryRoot)
      const res = ok(await svc.search(alice, { query: '咖啡机' })) as unknown as SearchPayload
      expect(res.hits).toEqual([])
      expect(res.sources).toEqual({ available: [], requestable: [] })
      expect(ok(await svc.search(alice, { query: '咖啡机', stores: ['memory', 'life'] }))).toMatchObject({ hits: [] })
      // 读也一样:拿不到,而且没有建过只读栈。
      expect(await svc.read(alice, { id: 'memory:whatever', revision: 'a'.repeat(64) })).toMatchObject({ ok: false, code: 'not_found' })
      expect((svc as unknown as { stacks: Map<string, unknown> }).stacks.size).toBe(0)
      expect(fingerprint(memoryRoot)).toEqual(before)
    })

    it('规则里每项都放行、但总开关关着:同样什么都搜不到', async () => {
      await seed('alice')
      await svc.savePolicy('alice', { enabled: false, sources: { memory: 'allow', knowledge: 'allow', 'life:health': 'allow' } })
      expect(hits(await svc.search(alice, { query: '咖啡机' }))).toEqual([])
    })

    it('规则文件坏了按没开启算', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      expect(hits(await svc.search(alice, { query: '咖啡机' })).length).toBeGreaterThan(0)
      writeFileSync(join(egressRoot, 'user', 'alice', 'policy.json'), '{ not json')
      expect(hits(await svc.search(alice, { query: '咖啡机' }))).toEqual([])
    })
  })

  describe('规则在召回之前生效', () => {
    it('放行的来源搜得到,结果带可搜与可申请两张清单', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow', knowledge: 'allow', 'life:health': 'ask', task: 'deny' })
      const res = ok(await svc.search(alice, { query: '咖啡机出水慢' })) as unknown as SearchPayload
      expect(new Set(res.hits.map((h) => h.store))).toEqual(new Set(['memory', 'knowledge']))
      expect(res.sources).toEqual({ available: ['memory', 'knowledge'], requestable: ['life:health'] })
      for (const h of res.hits) expect(Buffer.byteLength(h.excerpt)).toBeLessThanOrEqual(240)
    })

    it('拒绝的来源:命中里没有;拿它真实的 id 和版本去读,回话与条目不存在时相同', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow', knowledge: 'allow' })
      const kb = hits(await svc.search(alice, { query: '咖啡机出水慢' })).find((h) => h.store === 'knowledge')!
      // 阳性对照:放行时这条读得到,所以下面读不到是规则挡的,不是 id 或版本不对。
      expect(ok(await svc.read(alice, { id: kb.id, revision: kb.revision }))).toMatchObject({ id: kb.id })

      await allow('alice', { memory: 'allow', knowledge: 'deny' })
      expect(hits(await svc.search(alice, { query: '咖啡机出水慢' })).map((h) => h.store)).not.toContain('knowledge')
      expect(hits(await svc.search(alice, { query: '咖啡机出水慢', stores: ['knowledge'] }))).toEqual([])
      const denied = await svc.read(alice, { id: kb.id, revision: kb.revision })
      const absent = await svc.read(alice, { id: 'knowledge:no-such.md', revision: 'b'.repeat(64) })
      expect(denied).toEqual(absent)
      expect(denied).toMatchObject({ ok: false, code: 'not_found' })
      // 记录里也不写被拒来源的名字(那是对面猜的 id,不该变成一条「它问过知识库」的事实)。
      expect(log().at(-2)).toMatchObject({ tool: 'read_memory', sources: [], outcome: 'not_found', bytes: 0 })
    })

    it('拒绝的来源不影响别的命中:与那个来源还没有内容时逐条相同', async () => {
      // 同一位成员前后对比(条目 id 不变,排序才可比):先在没有知识库时搜一遍,再写入知识库、
      // 把它设成拒绝,结果必须一条不差。
      await seed('alice', { knowledge: false })
      const memory = openButlerMemory({ rootDir: memoryRoot, userId: 'alice', logger: silentLogger })
      for (const detail of ['换过一次水泵', '除垢后好了两周', '师傅说要换密封圈']) {
        await memory.remember(quoted(`咖啡机出水慢:${detail}`))
      }
      await allow('alice', { memory: 'allow', task: 'allow', knowledge: 'allow' })
      const queries = ['咖啡机出水慢', '租金', '滤网 水垢']
      const before: string[][] = []
      for (const query of queries) before.push(hits(await svc.search(alice, { query })).map((h) => h.id))
      expect(before.flat().length).toBeGreaterThan(3)

      const kb = openKnowledgeLibrary({ dir: join(userDir('alice'), 'knowledge'), logger: silentLogger })
      // 写够多、够相关的知识库:如果过滤发生在召回**之后**,这些文档会先占掉种子和名额,
      // 筛掉它们之后剩下的命中就比原来少——「先召回再筛结果」和「先过滤再召回」在这里分得出来。
      for (let i = 0; i < 8; i++) await kb.write(`coffee-${i}.md`, `# 咖啡机出水慢 排查 ${i}\n\n咖啡机出水慢,滤网 水垢 都要查。`)
      await kb.write('rent.md', '# 租约\n\n租金按季度付。')
      clock = START + 61_000
      // 夹具自检:知识库放行时它确实会改变结果,否则这条用例什么都没测到。
      const withKb: string[][] = []
      for (const query of queries) withKb.push(hits(await svc.search(alice, { query })).map((h) => h.id))
      expect(withKb.flat().some((id) => id.startsWith('knowledge:'))).toBe(true)
      expect(withKb).not.toEqual(before)

      await allow('alice', { memory: 'allow', task: 'allow', knowledge: 'deny' })
      const after: string[][] = []
      for (const query of queries) after.push(hits(await svc.search(alice, { query })).map((h) => h.id))
      expect(after).toEqual(before)
    })

    // root 读得了 000 的文件,阳性对照不成立,所以 root 下跳过(本机和服务器都不是 root 跑测试)。
    it.skipIf(process.getuid?.() === 0)('拒绝的来源连读都不读:它的文件读不了也不影响别的来源', async () => {
      await seed('alice')
      // 让一份知识库文件读不出来:任何去读知识库正文的代码都会出错。
      chmodSync(join(userDir('alice'), 'knowledge', 'coffee.md'), 0o000)
      // 阳性对照:知识库放行时,这个故障确实让建网失败。
      await allow('alice', { memory: 'allow', knowledge: 'allow' })
      expect(await svc.search(alice, { query: '租金' })).toMatchObject({ ok: false, code: 'unavailable' })
      // 知识库拒绝时根本不去碰它,记忆照常搜得到。
      await allow('alice', { memory: 'allow', knowledge: 'deny' })
      const stores = hits(await svc.search(alice, { query: '租金' })).map((h) => h.store)
      expect(stores.length).toBeGreaterThan(0)
      expect(new Set(stores)).toEqual(new Set(['memory']))
    })

    it('放行记忆只给长期记忆里的成员原话:逐轮对话记录搜不到、读不到', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      // 阳性对照:这轮对话原文确实在记忆里,阿同自己搜得到。
      const turn = (await butlerSearch('信用卡 欠款')).find((h) => h.excerpt.includes('信用卡'))!
      expect(turn).toBeDefined()
      const res = ok(await svc.search(alice, { query: '信用卡 欠款' })) as unknown as SearchPayload
      expect(JSON.stringify(res)).not.toContain('信用卡')
      // 拿它真实的 id 和版本去读,回话与条目不存在时相同。
      const gone = await svc.read(alice, { id: 'memory:does-not-exist', revision: 'a'.repeat(64) })
      expect(await svc.read(alice, { id: turn.id, revision: turn.revision })).toEqual(gone)
      // 长期记忆照常给。
      expect(hits(await svc.search(alice, { query: '租金' })).map((h) => h.store)).toContain('memory')
    })

    it('走真实的整理流程:新对话整理出的原话给;证据保全上线前的旧对话整理出的条目不给', async () => {
      const memory = openButlerMemory({ rootDir: memoryRoot, userId: 'alice', logger: silentLogger })
      // 旧格式:没有记下成员原话的位置。整理时模型看得到阿同的回复;模型输出读不懂时还会直接拼原文。
      for (let i = 0; i < 12; i++) {
        await memory.remember({ kind: 'episodic', text: `User: 我还有多少存款 ${i}\nAssistant: 你的存款是 43210 元`, meta: { turn: true } })
      }
      const legacy = await consolidateTiered({ memory, force: true, keepRecent: 0, summarize: async () => '成员的存款是 43210 元' })
      // 夹具自检:旧对话确实整理出了一条带着阿同回复内容的长期记忆,阿同自己搜得到。
      expect(legacy!.digests.some((d) => d.entry.kind === 'semantic' && d.entry.text.includes('43210'))).toBe(true)
      expect((await butlerSearch('存款')).some((h) => h.excerpt.includes('43210'))).toBe(true)

      // 新格式:捕获时记下了成员原话的位置,整理只保留原话。
      for (let i = 0; i < 12; i++) {
        await memory.remember(buildTurnCapture({ userUtterance: true, userText: `二号店想开在河边 ${i}`, replyText: '河边那间月租 98765 元' })!)
      }
      const fresh = await consolidateTiered({ memory, force: true, keepRecent: 0, summarize: async () => '不该被用到的摘要' })
      expect(fresh!.digests.length).toBeGreaterThan(0)

      await allow('alice', { memory: 'allow' })
      const old = ok(await svc.search(alice, { query: '存款' })) as unknown as SearchPayload
      expect(JSON.stringify(old)).not.toContain('43210')
      const recent = hits(await svc.search(alice, { query: '二号店 河边' }))
      expect(recent.length).toBeGreaterThan(0)
      for (const h of recent) {
        const page = JSON.stringify(ok(await svc.read(alice, { id: h.id, revision: h.revision })))
        expect(page).toContain('二号店想开在河边')
        expect(page).not.toContain('98765')
      }
    })

    it('整理把新话并进含旧句子的同一条档案:外部只看到标明「直接说的」那几句', async () => {
      const memory = openButlerMemory({ rootDir: memoryRoot, userId: 'alice', logger: silentLogger })
      const fold = async (): Promise<void> => {
        // 最近一条整理时总会留着,所以先垫一条无关的。
        await memory.remember({ kind: 'episodic', text: 'Butler: 早', meta: { turn: true } })
        const d = await consolidateTiered({ memory, force: true, keepRecent: 1, summarize: async () => '不该被用到的摘要' })
        for (const { tier } of d!.digests) await promoteCluster({ memory, tier, force: true, summarize: async () => '不该被用到的摘要' })
      }
      // 标记上线之前捕获的一轮:位置记着,但没有 `direct`(阿同转派时自己写的话那时也长这样)。
      const text = 'User: 河边那间的存款证明写 43210 元\nButler: 好'
      await memory.remember({ kind: 'episodic', text, meta: { turn: true, userSpan: { v: 1, start: 6, end: text.indexOf('\n') } } })
      await fold()
      await memory.remember(buildTurnCapture({ userUtterance: true, userText: '河边那间的门头想刷成蓝色', replyText: '好' })!)
      await fold()
      // 夹具自检:两句确实并进了同一条,阿同自己搜得到旧的那句。
      const profile = (await memory.list({ limit: 50 })).find((e) => e.text.includes('蓝色'))!
      expect(profile.text).toContain('43210')
      expect((await butlerSearch('存款证明')).some((h) => h.excerpt.includes('43210'))).toBe(true)

      await allow('alice', { memory: 'allow' })
      const found = hits(await svc.search(alice, { query: '河边 门头' }))
      expect(found.map((h) => h.id)).toEqual([`memory:${profile.id}`])
      const page = JSON.stringify(ok(await svc.read(alice, { id: found[0]!.id, revision: found[0]!.revision })))
      expect(page).toContain('蓝色')
      expect(page + JSON.stringify(found)).not.toContain('43210')
      expect(JSON.stringify(ok(await svc.search(alice, { query: '存款证明 43210' })))).not.toContain('43210')
    })

    it('排队期间成员改成拒绝:还没开始的读取不再交出内容', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow', knowledge: 'allow' })
      const found = hits(await svc.search(alice, { query: '咖啡机出水慢 租金' }))
      let saved = false
      const finished: { afterSave: boolean; code: string }[] = []
      const reads = Array.from({ length: 20 }, (_, i) => {
        const h = found[i % found.length]!
        return svc.read(alice, { id: h.id, revision: h.revision }).then((r) => finished.push({ afterSave: saved, code: r.ok ? 'ok' : r.code }))
      })
      // 等第一次读取真的交出了内容再改规则,这样改的时候队伍里一定还有没开始的。
      await Promise.race(reads)
      await allow('alice', { memory: 'deny', knowledge: 'deny' })
      saved = true
      await Promise.all(reads)
      expect(finished[0]).toEqual({ afterSave: false, code: 'ok' })
      const after = finished.filter((f) => f.afterSave)
      expect(after.length).toBeGreaterThan(5)
      expect(after.filter((f) => f.code === 'ok')).toEqual([])
    })

    it('内容已经读出来、还在等着写记录时成员改成拒绝:也不交出,记录如实写成没给', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow', knowledge: 'allow' })
      let waiting = 0
      class CountingStore extends EgressStore {
        override appendLog(...args: Parameters<EgressStore['appendLog']>): Promise<boolean> {
          waiting++
          return super.appendLog(...args)
        }
      }
      const store = new CountingStore({ rootDir: egressRoot, logger: silentLogger, now })
      svc = new MemoryEgressService({ memoryRoot, userActivity: activity, logger: silentLogger, now, store })
      const query = '咖啡机出水慢 租金'
      const found = hits(await svc.search(alice, { query }))
      const memory = found.find((h) => h.store === 'memory')!
      const knowledge = found.find((h) => h.store === 'knowledge')!

      // 占住写记录和存规则共用的那条队,再让「拒绝」排在三次读取的记录前面。
      let release!: () => void
      const held = store.updateState('alice', async () => {
        await new Promise<void>((resolve) => { release = resolve })
        return { write: false, result: undefined }
      })
      const saved = allow('alice', { memory: 'deny', knowledge: 'allow' })
      waiting = 0
      const calls = [
        svc.read(alice, { id: memory.id, revision: memory.revision }),
        svc.search(alice, { query }),
        svc.read(alice, { id: knowledge.id, revision: knowledge.revision }),
      ]
      // 三次都已经读完内容,只差写记录。
      await vi.waitFor(() => expect(waiting).toBe(3), { timeout: 10_000 })
      release()
      await Promise.all([held, saved])
      const [readMemory, search, readKnowledge] = await Promise.all(calls)
      expect(readMemory).toMatchObject({ ok: false, code: 'not_found' })
      expect(search).toMatchObject({ ok: false, code: 'not_found' })
      // 没被收回的来源照常交出。
      expect(readKnowledge).toMatchObject({ ok: true })
      expect(log().slice(-3).map((r) => [r.tool, r.outcome, r.bytes > 0])).toEqual([
        ['read_memory', 'not_found', false],
        ['search_memory', 'not_found', false],
        ['read_memory', 'ok', true],
      ])
    })

    it('逐轮对话记录不影响别的命中:与记忆里根本没有它们时逐条相同', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      const memory = openButlerMemory({ rootDir: memoryRoot, userId: 'alice', logger: silentLogger })
      for (const detail of ['换过一次水泵', '除垢后好了两周', '师傅说要换密封圈']) {
        await memory.remember(quoted(`咖啡机出水慢:${detail}`))
      }
      const queries = ['咖啡机出水慢', '租金', '滤网 水垢']
      const before: string[][] = []
      for (const query of queries) before.push(hits(await svc.search(alice, { query })).map((h) => h.id))
      expect(before.flat().length).toBeGreaterThan(3)
      // 再来八轮够相关的对话:如果它们进了网,会占掉种子和连边的名额。
      for (let i = 0; i < 8; i++) {
        await memory.remember({ kind: 'episodic', text: `用户:咖啡机出水慢怎么办 ${i}\n阿同:先查滤网和水垢`, meta: { turn: true } })
      }
      clock = START + 61_000
      // 夹具自检:这些对话在阿同自己的搜索里确实会改变结果。
      const own = (await butlerSearch('咖啡机出水慢')).map((h) => h.id)
      expect(own).not.toEqual(before[0])
      const after: string[][] = []
      for (const query of queries) after.push(hits(await svc.search(alice, { query })).map((h) => h.id))
      expect(after).toEqual(before)
    })

    it.skipIf(process.getuid?.() === 0)('没放行的生活档案连读都不读:它读不出来也不影响放行的那本', async () => {
      await seed('alice')
      chmodSync(join(userDir('alice'), 'life', 'career', 'project.jsonl'), 0o000)
      // 阳性对照:事业档案放行时,这个故障确实让档案这一路报错。
      await allow('alice', { 'life:health': 'allow', 'life:career': 'allow' })
      expect(ok(await svc.search(alice, { query: '右膝疼' }))).toMatchObject({ hits: [], unavailable: ['life'] })
      // 只放行健康:事业档案的文件根本不打开,健康照常搜得到,对方也看不出异常。
      await allow('alice', { 'life:health': 'allow' })
      const res = ok(await svc.search(alice, { query: '右膝疼' })) as unknown as SearchPayload
      expect(res.hits.map((h) => h.dossier)).toEqual(['health'])
      expect(res).not.toHaveProperty('unavailable')
    })

    it('并行读几条命中、同时再搜一次:每一个都成功,不会互相打断', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow', knowledge: 'allow', task: 'allow' })
      const found = hits(await svc.search(alice, { query: '咖啡机出水慢 租金' }))
      expect(found.length).toBeGreaterThanOrEqual(3)
      const results = await Promise.all([
        ...found.map((h) => svc.read(alice, { id: h.id, revision: h.revision })),
        svc.search(alice, { query: '租金' }),
        ...found.map((h) => svc.read(alice, { id: h.id, revision: h.revision })),
      ])
      expect(results.map((r) => (r.ok ? 'ok' : r.code))).toEqual(results.map(() => 'ok'))
    })

    it('记忆不放行时不读记忆文件,别的来源照常', async () => {
      await seed('alice')
      await allow('alice', { knowledge: 'allow' })
      const res = hits(await svc.search(alice, { query: '租金' }))
      expect(res.length).toBeGreaterThan(0)
      expect(new Set(res.map((h) => h.store))).toEqual(new Set(['knowledge']))
      expect((svc as unknown as { stacks: Map<string, { index: { size: number } }> }).stacks.get('alice')!.index.size).toBe(0)
    })

    it('生活档案按本放行;心境手改规则文件也放不出来', async () => {
      await seed('alice')
      await allow('alice', { 'life:career': 'allow' })
      const career = hits(await svc.search(alice, { query: '咖啡' }))
      expect(career.map((h) => h.dossier)).toEqual(['career'])
      expect(hits(await svc.search(alice, { query: '右膝疼' }))).toEqual([])

      // 保存入口拒绝敏感档案。
      expect(await svc.savePolicy('alice', { enabled: true, sources: { 'life:mind': 'allow' } })).toMatchObject({ ok: false })
      // 绕过保存入口,直接改盘上的文件。
      writeFileSync(
        join(egressRoot, 'user', 'alice', 'policy.json'),
        JSON.stringify({ version: 1, enabled: true, sources: { 'life:mind': 'allow', 'life:finance': 'allow', 'life:health': 'allow' } }),
      )
      const res = ok(await svc.search(alice, { query: '焦虑 咖啡店 右膝疼' })) as unknown as SearchPayload
      expect(res.sources.available).toEqual(['life:health'])
      expect(res.hits.map((h) => h.dossier)).toEqual(['health'])
      expect(JSON.stringify(res)).not.toContain('焦虑')
    })

    it('窗口:只对这把钥匙、这个来源、到期之前有效', async () => {
      await seed('alice')
      await allow('alice', { 'life:health': 'ask' })
      expect(hits(await svc.search(alice, { query: '右膝疼' }))).toEqual([])
      await svc.store.updateState('alice', (s) => {
        s.windows['key-a'] = { 'life:health': START + 30 * 60_000 }
        return { write: true, result: null }
      })
      const res = ok(await svc.search(alice, { query: '右膝疼' })) as unknown as SearchPayload
      expect(res.hits.map((h) => h.dossier)).toEqual(['health'])
      expect(res.sources).toEqual({ available: ['life:health'], requestable: [] })
      // 另一把钥匙没有这个窗口。
      expect(hits(await svc.search({ ...alice, credentialId: 'key-other' }, { query: '右膝疼' }))).toEqual([])
      // 到点失效,重新变成可申请。
      clock = START + 30 * 60_000
      const after = ok(await svc.search(alice, { query: '右膝疼' })) as unknown as SearchPayload
      expect(after.hits).toEqual([])
      expect(after.sources).toEqual({ available: [], requestable: ['life:health'] })
    })

    it('钥匙只读得到它主人的内容', async () => {
      await seed('alice')
      const bobMemory = openButlerMemory({ rootDir: memoryRoot, userId: 'bob', logger: silentLogger })
      await bobMemory.remember(quoted('鲍勃的保险箱密码提示是猫的名字'))
      await allow('alice', { memory: 'allow' })
      await allow('bob', { memory: 'allow' })
      expect(hits(await svc.search(alice, { query: '保险箱密码' }))).toEqual([])
      const bobHit = hits(await svc.search({ userId: 'bob', credentialId: 'key-b', label: 'x' }, { query: '保险箱密码' }))[0]!
      // 拿别人条目的真实 id 和版本来读,也读不到。
      expect(await svc.read(alice, { id: bobHit.id, revision: bobHit.revision })).toMatchObject({ ok: false, code: 'not_found' })
    })
  })

  it('全部放行时,命中与阿同自己在同一批内容(「记忆」只含成员原话)上的 search_memory 一致', async () => {
    await seed('alice')
    await allow('alice', Object.fromEntries(['memory', 'knowledge', 'task', 'dossier', 'life:health', 'life:career', 'life:decisions'].map((s) => [s, 'allow'])))
    const queries = ['咖啡机出水慢', '租金', '右膝疼', '二号店选址', '滤网']
    const viaEgress: string[][] = []
    for (const query of queries) viaEgress.push(hits(await svc.search(alice, { query })).map((h) => h.id))

    // 管家工厂里的那一套接法(personal-butler-factory.ts 的 memoryNet + memoryAccess)。
    const dir = userDir('alice')
    const index = openButlerRecallIndex({ rootDir: memoryRoot, userId: 'alice', logger: silentLogger, fusion: {} })
    const butler = new MemoryAccessToolset({
      net: buildButlerMemoryNetProvider({
        userId: 'alice',
        // 出口的「记忆」只给成员原话,对照组也用同一条过滤;「确实被拿掉了」由上面单独的用例守。
        recallIndex: {
          allEntries: async () => (await index.allEntries()).flatMap((e) => egressMemoryEntry(e) ?? []),
          assertUsable: () => index.assertUsable(),
        },
        knowledge: openKnowledgeLibrary({ dir: join(dir, 'knowledge'), logger: silentLogger }),
        notebook: openTaskNotebook({ file: join(dir, 'tasks.json'), logger: silentLogger }),
        dossiers: openLongRunDossierStore({ dir: join(butlerLongRunRoot(memoryRoot), 'user', 'alice'), now, logger: silentLogger }),
        logger: silentLogger,
      }),
      life: () => enumerateLifeSearchNodes(openLifeArchive({ dir: join(dir, 'life'), logger: silentLogger })),
    })
    const viaButler: string[][] = []
    for (const query of queries) {
      const r = await butler.callTool('search_memory', { query })
      viaButler.push((JSON.parse((r.content[0] as { text: string }).text) as { hits: Hit[] }).hits.map((h) => h.id))
    }
    expect(viaEgress).toEqual(viaButler)
    expect(viaEgress.flat().length).toBeGreaterThan(6)
  })

  describe('只给片段', () => {
    it('读取每页不超过 2000 字节,可以按 nextOffset 往后翻', async () => {
      await seed('alice')
      await allow('alice', { knowledge: 'allow' })
      const hit = hits(await svc.search(alice, { query: '咖啡机保养 水垢' })).find((h) => h.id.includes('coffee'))!
      const first = await svc.read(alice, { id: hit.id, revision: hit.revision })
      if (!first.ok) throw new Error(first.message)
      expect(first.bytes).toBeLessThanOrEqual(2000)
      const page = first.payload as { nextOffset: number | null; excerpt: string }
      expect(page.nextOffset).toBeGreaterThan(0)
      const second = await svc.read(alice, { id: hit.id, revision: hit.revision, offset: page.nextOffset! })
      if (!second.ok) throw new Error(second.message)
      expect(second.bytes).toBeLessThanOrEqual(2000)
      expect((second.payload as { excerpt: string }).excerpt).not.toBe(page.excerpt)
    })

    it('输入不对直接拒绝:不读记忆,但照样计次、扣额度、各记一行', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      const bad: (() => Promise<EgressResult>)[] = [
        () => svc.search(alice, {}),
        () => svc.search(alice, { query: '   ' }),
        () => svc.search(alice, { query: 'x'.repeat(501) }),
        () => svc.search(alice, { query: 'x', stores: 'memory' }),
        () => svc.search(alice, { query: 'x', stores: ['memory', 'life:health'] }),
        () => svc.search(alice, { query: 'x', stores: [1] }),
        () => svc.read(alice, {}),
        () => svc.read(alice, { id: 'memory:x', revision: 'short' }),
        () => svc.read(alice, { id: 'memory:x', revision: 'a'.repeat(64), offset: -1 }),
        () => svc.read(alice, { id: 'memory:x', revision: 'a'.repeat(64), offset: 1.5 }),
        () => svc.invalid(alice, 'unknown', 'unknown tool'),
      ]
      for (const call of bad) expect(await call()).toMatchObject({ ok: false, code: 'invalid' })
      // 没有去打开记忆。
      expect((svc as unknown as { stacks: Map<string, unknown> }).stacks.size).toBe(0)
      // 每次一行;行里没有对方传来的字。
      const rows = log()
      expect(rows).toHaveLength(bad.length)
      for (const row of rows) {
        expect(row).toMatchObject({ outcome: 'invalid', bytes: 0, cost: EGRESS_MIN_CALL_BYTES, sources: [] })
        expect(row).not.toHaveProperty('query')
        expect(row).not.toHaveProperty('ids')
      }
      expect(rows.at(-1)!.tool).toBe('unknown')
      // 计入每分钟次数:加上有效调用凑满三十次之后,下一次无效调用也被限流。
      for (let i = bad.length; i < EGRESS_CALLS_PER_MINUTE; i++) expect((await svc.search(alice, { query: '租金' })).ok).toBe(true)
      expect(await svc.search(alice, {})).toMatchObject({ ok: false, code: 'rate_limited' })
    })
  })

  describe('限量', () => {
    it('每把钥匙每分钟 30 次,超出后告诉对方等多久;被限流的调用限频记录', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      for (let i = 0; i < EGRESS_CALLS_PER_MINUTE; i++) {
        clock = START + i * 100
        expect((await svc.search(alice, { query: '租金' })).ok).toBe(true)
      }
      clock = START + 5000
      const limited = await svc.search(alice, { query: '租金' })
      expect(limited).toMatchObject({ ok: false, code: 'rate_limited', retryAfterSec: 55 })
      await svc.search(alice, { query: '租金' })
      await svc.read(alice, { id: 'memory:x', revision: 'a'.repeat(64) })
      expect(log().filter((r) => r.outcome === 'rate_limited')).toHaveLength(1)
      // 别的钥匙不受影响。
      expect((await svc.search({ ...alice, credentialId: 'key-other' }, { query: '租金' })).ok).toBe(true)
      // 一分钟后恢复。
      clock = START + 61_000
      expect((await svc.search(alice, { query: '租金' })).ok).toBe(true)
      // 再被限流:离上一行「被限流」不到十分钟,不再记;过了十分钟才记第二行。
      const burst = async (): Promise<void> => {
        for (let i = 0; i < EGRESS_CALLS_PER_MINUTE + 3; i++) await svc.search(alice, { query: '租金' })
      }
      await burst()
      expect(log().filter((r) => r.outcome === 'rate_limited')).toHaveLength(1)
      clock = START + 5000 + EGRESS_REFUSAL_LOG_INTERVAL_MS
      await burst()
      expect(log().filter((r) => r.outcome === 'rate_limited')).toHaveLength(2)
    })

    it('每次调用至少扣一点额度,什么都没交出也扣;重启后接得回来', async () => {
      await seed('alice')
      // 开着,但一个来源都没放行:每次搜索都是空的。
      await allow('alice', {})
      for (let i = 0; i < 5; i++) expect(await svc.search(alice, { query: '租金' })).toMatchObject({ ok: true, bytes: 0 })
      await svc.read(alice, { id: 'memory:x', revision: 'a'.repeat(64) })
      expect(log().map((r) => r.cost)).toEqual(Array(6).fill(EGRESS_MIN_CALL_BYTES))
      const store = new EgressStore({ rootDir: egressRoot, logger: silentLogger, now })
      expect(await store.spentOn('alice', 'key-a', new Date(START).toISOString().slice(0, 10))).toBe(6 * EGRESS_MIN_CALL_BYTES)
      // 真交出内容的调用按实际字节扣(比最小值大时)。
      await allow('alice', { memory: 'allow', knowledge: 'allow' })
      const res = await svc.search(alice, { query: '租金' })
      expect(res.ok && res.bytes).toBeGreaterThan(EGRESS_MIN_CALL_BYTES)
      expect(log().at(-1)!.cost).toBe(res.ok ? res.bytes : -1)
      // 「重启」后再扣:接着之前的数往上加。
      svc = newService()
      await svc.search(alice, { query: '租金' })
      const spent = await store.spentOn('alice', 'key-a', new Date(START).toISOString().slice(0, 10))
      expect(spent).toBe(log().reduce((sum, r) => sum + (r.cost ?? 0), 0))
    })

    it('刷不满记录:一把钥匙一天能留下的行数有上限,早先读过什么的那一行挤不掉', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      const first = hits(await svc.search(alice, { query: '租金' }))[0]!
      await svc.read(alice, { id: first.id, revision: first.revision })
      // 之后关掉所有来源,用最便宜的调用猛刷一整天的量还多。
      await allow('alice', {})
      const cap = EGRESS_DAILY_BYTES / EGRESS_MIN_CALL_BYTES
      let refused = 0
      for (let i = 0; i < cap + 200; i++) {
        clock += 2100 // 每分钟不到 30 次,只撞每日额度
        // 用对方能造出的最大的一行:问题写满汉字。记录按 200 个码元截短,汉字每个码元 3 字节,
        // 比表情(两个码元 4 字节)更占地方。
        const r = await svc.search(alice, { query: `${'长'.repeat(480)}${i}` })
        if (!r.ok) {
          expect(r.code).toBe('budget_exhausted')
          refused++
        }
      }
      expect(refused).toBeGreaterThanOrEqual(200)
      const rows = log()
      // 调用行不超过额度允许的数;「额度用完」只隔十分钟记一行,不是每次一行。
      expect(rows.filter((r) => r.cost !== undefined).length).toBeLessThanOrEqual(cap)
      expect(rows.filter((r) => r.outcome === 'budget_exhausted').length).toBeLessThan(10)
      // 最早那两行还在当前文件里,没有被轮转出去。
      expect(rows[1]).toMatchObject({ tool: 'read_memory', ids: [first.id], outcome: 'ok' })
      const file = join(egressRoot, 'user', 'alice', 'access.jsonl')
      expect(existsSync(`${file}.1`)).toBe(false)
      // 一把钥匙用最大的行刷满一天,也到不了一次轮转。
      expect(statSync(file).size).toBeLessThan(EGRESS_LOG_ROTATE_BYTES / 2)
    }, 60_000)

    it('每日字节上限按访问记录算,重启不清零;换一天恢复', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      const store = new EgressStore({ rootDir: egressRoot, logger: silentLogger, now })
      await store.appendLog('alice', { key: 'key-a', label: 'Claude', tool: 'read_memory', sources: ['memory'], bytes: EGRESS_DAILY_BYTES - 10, outcome: 'ok' })
      // 还差 10 字节:这一次放行,它交出的内容把额度用完。
      expect((await svc.search(alice, { query: '租金' })).ok).toBe(true)
      expect(await svc.search(alice, { query: '租金' })).toMatchObject({ ok: false, code: 'budget_exhausted' })
      // 「重启」:新的服务实例从记录里把今天的用量接回来。
      svc = newService()
      expect(await svc.search(alice, { query: '租金' })).toMatchObject({ ok: false, code: 'budget_exhausted' })
      expect((await svc.search({ ...alice, credentialId: 'key-other' }, { query: '租金' })).ok).toBe(true)
      clock = START + 24 * 60 * 60_000
      expect((await svc.search(alice, { query: '租金' })).ok).toBe(true)
    })

    it('记录在但读不出来时,当天额度按用完算', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      mkdirSync(join(egressRoot, 'user', 'alice', 'access.jsonl.1'), { recursive: true })
      expect(await svc.search(alice, { query: '租金' })).toMatchObject({ ok: false, code: 'budget_exhausted' })
    })
  })

  describe('记录', () => {
    it('每次调用恰好一行,字段齐全,文件只有本人可读写', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow', knowledge: 'allow' })
      const found = hits(await svc.search(alice, { query: `租金${'啊'.repeat(300)}`.slice(0, 400) }))
      const res = await svc.search(alice, { query: '租金', stores: ['memory'] })
      const hit = hits(res)[0]!
      await svc.read(alice, { id: hit.id, revision: hit.revision })
      const rows = log()
      expect(rows).toHaveLength(3)
      expect(rows[0]).toMatchObject({ key: 'key-a', label: 'Claude', tool: 'search_memory', sources: ['memory', 'knowledge'], outcome: 'ok' })
      expect(rows[0]!.ids).toEqual(found.map((h) => h.id))
      expect([...rows[0]!.query!]).toHaveLength(200)
      expect(rows[1]).toMatchObject({ tool: 'search_memory', sources: ['memory'], query: '租金', outcome: 'ok' })
      expect(rows[1]!.bytes).toBe(res.ok ? res.bytes : -1)
      expect(rows[1]!.cost).toBe(Math.max(rows[1]!.bytes, EGRESS_MIN_CALL_BYTES))
      expect(rows[2]).toMatchObject({ tool: 'read_memory', sources: ['memory'], ids: [hit.id], outcome: 'ok' })
      expect(rows[2]!.bytes).toBeGreaterThan(0)
      expect(rows[2]).not.toHaveProperty('query')
      expect(rows.every((r) => r.at === new Date(START).toISOString())).toBe(true)
      const file = join(egressRoot, 'user', 'alice', 'access.jsonl')
      expect(statSync(file).mode & 0o777).toBe(0o600)
      // 记录里没有记忆正文。
      expect(readFileSync(file, 'utf8')).not.toContain('八千')
      expect(await svc.readLog('alice', 2)).toEqual([rows[2], rows[1]])
      expect(await svc.readLog('bob')).toEqual([])
    })

    it('对方传来的 id 和问题进记录前截短、去掉控制字符:一行撑不大', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      await svc.read(alice, { id: '\u0001'.repeat(400), revision: 'a'.repeat(64) })
      // 读取的 id 最长 400 个码元:200 个四字节的字正好顶格。
      await svc.read(alice, { id: '😀'.repeat(200), revision: 'a'.repeat(64) })
      await svc.search(alice, { query: `租金${'\u0007\ud800'.repeat(200)}` })
      const lines = readFileSync(join(egressRoot, 'user', 'alice', 'access.jsonl'), 'utf8').split('\n').filter(Boolean)
      expect(lines).toHaveLength(3)
      for (const line of lines) expect(Buffer.byteLength(line)).toBeLessThan(900)
      const rows = log()
      expect([...rows[0]!.ids![0]!]).toHaveLength(EGRESS_LOG_ID_CHARS)
      expect([...rows[1]!.ids![0]!]).toHaveLength(EGRESS_LOG_ID_CHARS)
      // eslint-disable-next-line no-control-regex
      expect(lines.join('')).not.toMatch(/\\u00[01][0-9a-f]|\\ud800/)
      expect(rows[2]!.query!.startsWith('租金')).toBe(true)
    })

    it('超过大小上限时轮转,旧记录仍读得到', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      const file = join(egressRoot, 'user', 'alice', 'access.jsonl')
      const old = JSON.stringify({ at: '2026-12-01T00:00:00.000Z', key: 'key-old', label: 'x', tool: 'search_memory', sources: [], bytes: 1, outcome: 'ok' })
      writeFileSync(file, `${old}\n${' '.repeat(EGRESS_LOG_ROTATE_BYTES)}\n`)
      await svc.search(alice, { query: '租金' })
      expect(existsSync(`${file}.1`)).toBe(true)
      expect(log()).toHaveLength(1)
      const all = await svc.readLog('alice')
      expect(all.map((r) => r.key)).toEqual(['key-a', 'key-old'])
    })

    it('记录写不进去时不交出内容', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      // 阳性对照:记录写得进去时这一问有命中。
      expect(hits(await svc.search(alice, { query: '租金' })).length).toBeGreaterThan(0)
      const file = join(egressRoot, 'user', 'alice', 'access.jsonl')
      rmSync(file)
      mkdirSync(file)
      const res = await svc.search(alice, { query: '租金' })
      expect(res).toMatchObject({ ok: false, code: 'audit_failed' })
      expect(JSON.stringify(res)).not.toContain('八千')
      expect(JSON.stringify(res)).not.toContain('租金每月')
    })
  })

  describe('不破坏现有保证', () => {
    it('一轮搜索加读取之后,记忆目录逐字节不变,也没有生成索引缓存', async () => {
      await seed('alice')
      await allow('alice', Object.fromEntries(['memory', 'knowledge', 'task', 'dossier', 'life:health', 'life:career', 'life:decisions'].map((s) => [s, 'allow'])))
      const before = fingerprint(memoryRoot)
      expect(Object.keys(before).length).toBeGreaterThan(5)
      for (const query of ['咖啡机出水慢', '租金', '右膝疼', '选址']) {
        for (const h of hits(await svc.search(alice, { query }))) {
          ok(await svc.read(alice, { id: h.id, revision: h.revision }))
        }
      }
      expect(fingerprint(memoryRoot)).toEqual(before)
      expect(existsSync(join(userDir('alice'), 'recall-index.json'))).toBe(false)
      expect(log().length).toBeGreaterThan(8)
    })

    it('任务本不会读到旧缓存:别处新加的任务,过了网的缓存期就搜得到', async () => {
      await seed('alice')
      await allow('alice', { task: 'allow' })
      expect(hits(await svc.search(alice, { query: '交季度税' }))).toEqual([])
      const tasks = openTaskNotebook({ file: join(userDir('alice'), 'tasks.json'), logger: silentLogger })
      await tasks.openNote({ title: '交季度税', steps: ['整理发票'] })
      clock = START + 61_000
      expect(hits(await svc.search(alice, { query: '交季度税' })).map((h) => h.excerpt).join('|')).toContain('交季度税')
    })

    it('成员被隔离后拒绝读取,只读栈一并退役', async () => {
      await seed('alice')
      await allow('alice', { memory: 'allow' })
      expect((await svc.search(alice, { query: '租金' })).ok).toBe(true)
      const stacks = (svc as unknown as { stacks: Map<string, unknown> }).stacks
      expect(stacks.size).toBe(1)
      await activity.quiesce('alice')
      expect(stacks.size).toBe(0)
      expect(await svc.search(alice, { query: '租金' })).toMatchObject({ ok: false, code: 'unavailable' })
      expect(await svc.read(alice, { id: 'memory:x', revision: 'a'.repeat(64) })).toMatchObject({ ok: false, code: 'unavailable' })
      // 隔离标记落了盘:重启后的新实例同样拒绝。
      const restarted = new MemoryEgressService({
        memoryRoot,
        userActivity: new ButlerUserActivity(new FileButlerUserIsolation(memoryRoot)),
        logger: silentLogger,
        now,
      })
      expect(await restarted.search(alice, { query: '租金' })).toMatchObject({ ok: false, code: 'unavailable' })
    })

    it('排空会等正在进行的读取结束', async () => {
      await seed('alice')
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let slow = false
      class SlowStore extends EgressStore {
        override async readPolicy(userId: string) {
          if (slow) await gate
          return super.readPolicy(userId)
        }
      }
      const store = new SlowStore({ rootDir: egressRoot, logger: silentLogger, now })
      await store.savePolicy('alice', { enabled: true, sources: { memory: 'allow' } })
      // 保存规则也要读旧规则,所以存好之后才放慢。
      slow = true
      svc = new MemoryEgressService({ memoryRoot, userActivity: activity, logger: silentLogger, now, store })
      const inFlight = svc.search(alice, { query: '租金' })
      await new Promise((r) => setTimeout(r, 20))
      let drained = false
      const quiesce = activity.quiesce('alice').then(() => { drained = true })
      await new Promise((r) => setTimeout(r, 30))
      expect(drained).toBe(false)
      release()
      await quiesce
      expect(drained).toBe(true)
      // 关闭期间完成的读取,结果被丢弃。
      expect(await inFlight).toMatchObject({ ok: false, code: 'unavailable' })
    })
  })
})
