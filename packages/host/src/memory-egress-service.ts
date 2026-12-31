/**
 * 记忆出口的服务层:把「某把钥匙来搜 / 来读」变成一次受规则约束、留了记录的只读操作。
 * 不经过模型,不经过对话任务,不调用向量模型。
 *
 * # 只读栈
 *
 * 每位成员独立重开一份存储(与记忆面板 `HostButlerMemoryService` 同一种做法),不向管家工厂要
 * 实例:管家可能从没建过,多个管家行时也说不清该用哪一份。重开时守三件事:
 *
 *   - 登记到与管家共用的 `ButlerUserActivity`:整个操作包在 `run` 里,成员被隔离后拒绝读取,
 *     排空会等这里的读取结束;持有的索引在退役回调里一起退役。
 *   - 召回索引只在内存里:不交 `persist` / `loadPersisted`,所以不读也不写 `recall-index.json`。
 *     出口对记忆树零写入,那份缓存归管家自己的索引管。
 *   - 任务本每次建网重新打开:它首次读后永久缓存,跨请求拿着同一个实例会一直返回旧任务。
 *
 * # 规则怎么生效
 *
 * 每次调用按「规则 + 此刻开着的窗口」算出可搜的来源,**只用这些来源建网**,再建一个一次性的
 * `MemoryAccessToolset`。不放行的店连读都不读,工具集从头到尾看不到它的节点,所以搜不到、
 * 读不到、排序也不受影响,都不是靠事后筛结果。网的边有每节点的名额上限,先建全网再摘节点
 * 的话,被摘掉的文档已经挤走了别人的边——所以必须在建网之前就不给。
 *
 * # 顺序:限量 → 读取 → 记录 → 交出
 *
 * 记录写不进去就不交内容(留不下记录就不放行)。每次调用至少扣一点每日额度,被拒绝的调用
 * 限频记录——两条合起来,一把钥匙一天能留下的行数有上限,刷不满记录(见 `EGRESS_MIN_CALL_BYTES`)。
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Logger } from '@gotong/core'
import { MemoryReadBudget } from '@gotong/personal-memory'
import {
  EGRESS_LIFE_PREFIX,
  EGRESS_NET_SOURCES,
  MemoryAccessToolset,
  egressMemoryEntry,
  egressScope,
  enumerateLifeSearchNodes,
  openKnowledgeLibrary,
  openLifeArchive,
  openLongRunDossierStore,
  openTaskNotebook,
  scopeHasLife,
  scopeLifeDomains,
  scopeLifeNodes,
  scopeMemoryNet,
  type EgressPolicy,
  type EgressPolicyCheck,
  type EgressScope,
  type KnowledgeLibrary,
  type LifeArchive,
  type LongRunDossierStore,
  type MemoryNet,
  type TaskNotebook,
} from '@gotong/personal-butler'
import { ownerDir } from '@gotong/service-memory-file'
import { FileBackedInvertedIndex } from './butler-recall-index.js'
import { createRecallIndexIo } from './butler-recall-index-io.js'
import { butlerEgressRoot, butlerLongRunRoot } from './butler-space-dirs.js'
import { ButlerUserActivityError, type ButlerUserActivity } from './butler-user-activity.js'
import { EgressStore, type EgressLogRow } from './memory-egress-store.js'
import { buildButlerMemoryNetProvider } from './personal-butler-memory-net.js'

/** 每把钥匙每分钟最多几次工具调用。 */
export const EGRESS_CALLS_PER_MINUTE = 30
/** 每把钥匙每天(UTC 日)的额度,按字节算。 */
export const EGRESS_DAILY_BYTES = 256 * 1024
/**
 * 每次调用至少从额度里扣这么多,哪怕什么都没交出。
 *
 * 没有这个最小值时,额度只管「交出了多少」,不管「调用了多少次」:持钥匙的一方可以先读内容,
 * 再发几万次什么都不返回的调用——每次一行记录——把记录刷到轮转,把自己读过什么的那几行挤掉。
 * 有了它,一把钥匙一天最多留下 `EGRESS_DAILY_BYTES / EGRESS_MIN_CALL_BYTES`(一千出头)行
 * 调用记录,之后的都是「额度用完」,而那种行是限频记的。
 */
export const EGRESS_MIN_CALL_BYTES = 256
/** 「被限流」「额度用完」这类拒绝,每把钥匙每种每隔多久最多记一行。 */
export const EGRESS_REFUSAL_LOG_INTERVAL_MS = 10 * 60_000
export const EGRESS_QUERY_MAX_CHARS = 500
/** `search_memory` 的 `stores` 认哪些名字。生活档案整体叫 `life`;按本的粒度只在规则里。 */
export const EGRESS_STORES = ['memory', 'knowledge', 'task', 'dossier', 'life'] as const

export interface EgressCaller {
  userId: string
  credentialId: string
  /** 钥匙的名字,已清洗。 */
  label: string
}

export type EgressErrorCode =
  | 'invalid'
  | 'rate_limited'
  | 'budget_exhausted'
  | 'unavailable'
  | 'not_found'
  | 'audit_failed'

export type EgressResult =
  | { ok: true; payload: Record<string, unknown>; bytes: number }
  | { ok: false; code: EgressErrorCode; message: string; retryAfterSec?: number }

export interface MemoryEgressServiceOptions {
  /** 管家的记忆根目录(与工厂、记忆面板同一个)。 */
  memoryRoot: string
  /** 必须是 main 里那一个共享实例:自己 new 一个只能查到落盘标记,不能联合排空。 */
  userActivity: ButlerUserActivity
  logger: Logger
  now?: () => number
  /** 测试用:换一个状态目录或直接换存储。 */
  store?: EgressStore
}

type NetProvider = (fresh?: boolean) => Promise<MemoryNet | null>

interface Stack {
  index: FileBackedInvertedIndex
  knowledge: KnowledgeLibrary
  notebook: Pick<TaskNotebook, 'list'>
  dossiers: LongRunDossierStore
  life: LifeArchive
  /** 「放行了哪几个店」→ 只用这几个店建的网(各自带 60 秒缓存)。五个店,最多 32 种。 */
  nets: Map<string, NetProvider>
}

const fail = (code: EgressErrorCode, message: string, retryAfterSec?: number): EgressResult => ({
  ok: false,
  code,
  message,
  ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
})

/** 一个条目属于哪个来源(只用于记录;放不放行由过滤后的工具集决定,不看这个)。 */
function sourceOfId(id: string): string {
  if (id.startsWith(EGRESS_LIFE_PREFIX)) {
    const domain = /^life:([a-z_]+)[/.]/.exec(id)?.[1]
    return domain ? `${EGRESS_LIFE_PREFIX}${domain}` : 'life'
  }
  return id.split(':', 1)[0] ?? ''
}

export class MemoryEgressService {
  readonly store: EgressStore
  private readonly memoryRoot: string
  private readonly userActivity: ButlerUserActivity
  private readonly logger: Logger
  private readonly now: () => number
  private readonly stacks = new Map<string, Stack>()
  private readonly registered = new Set<string>()
  /** 钥匙 → 最近一分钟内的调用时刻。重启清零(每分钟的限流不值得落盘)。 */
  private readonly calls = new Map<string, number[]>()
  /** 成员 → 这位成员排在最后的那次读取。见 {@link serial}。 */
  private readonly reads = new Map<string, Promise<unknown>>()
  /** 「钥匙 + 哪种拒绝」→ 上次为它记一行的时刻。 */
  private readonly refusalLoggedAt = new Map<string, number>()
  /** 钥匙 → 当天已用掉的额度。首次用到时从访问记录接回来。 */
  private readonly usage = new Map<string, { day: string; bytes: number }>()

  constructor(opts: MemoryEgressServiceOptions) {
    this.memoryRoot = opts.memoryRoot
    this.userActivity = opts.userActivity
    this.logger = opts.logger
    this.now = opts.now ?? (() => Date.now())
    this.store =
      opts.store ?? new EgressStore({ rootDir: butlerEgressRoot(opts.memoryRoot), logger: opts.logger, now: this.now })
  }

  // --- 成员自己的设置 --------------------------------------------------------

  readPolicy(userId: string): Promise<EgressPolicy> {
    return this.store.readPolicy(userId)
  }

  savePolicy(userId: string, raw: unknown): Promise<EgressPolicyCheck> {
    return this.store.savePolicy(userId, raw)
  }

  readLog(userId: string, limit?: number): Promise<EgressLogRow[]> {
    return this.store.readLog(userId, limit)
  }

  /**
   * 钥匙被吊销之后,把它留下的东西清掉:开着的窗口、待批记录、冷却、当天的申请次数,以及
   * 内存里的限流和用量。收件箱里它名下还没批的那一项不在这里删——成员去批的时候会被告知
   * 「已失效」(broker 在状态里找不到对应的待批,就不开窗口)。
   */
  async forgetKey(userId: string, credentialId: string): Promise<void> {
    this.calls.delete(credentialId)
    for (const kind of ['rate_limited', 'budget_exhausted']) this.refusalLoggedAt.delete(`${credentialId}\n${kind}`)
    this.usage.delete(credentialId)
    // 状态读不出来时清不了,但钥匙本身已经吊销:留下的窗口没有钥匙能用,待批项批了也过不了核对。
    await this.store.updateState(userId, (state) => {
      const had =
        Object.hasOwn(state.windows, credentialId) ||
        Object.hasOwn(state.cooldowns, credentialId) ||
        Object.hasOwn(state.asks, credentialId) ||
        state.pending.some((p) => p.key === credentialId)
      delete state.windows[credentialId]
      delete state.cooldowns[credentialId]
      delete state.asks[credentialId]
      state.pending = state.pending.filter((p) => p.key !== credentialId)
      return { write: had, result: undefined }
    }).catch((err: unknown) => {
      this.logger.warn('memory egress: could not clear state for a revoked key', { userId, err: String(err) })
    })
  }

  /** 这把钥匙此刻的范围:可搜的来源,和可以申请的来源。 */
  async scope(caller: EgressCaller): Promise<EgressScope> {
    const [policy, state] = await Promise.all([
      this.store.readPolicy(caller.userId),
      this.store.readState(caller.userId),
    ])
    const now = this.now()
    const open = new Set<string>()
    for (const [source, until] of Object.entries(state.windows[caller.credentialId] ?? {})) {
      if (until > now) open.add(source)
    }
    return egressScope(policy, open)
  }

  // --- 两个读工具 ------------------------------------------------------------

  async search(caller: EgressCaller, args: Record<string, unknown>): Promise<EgressResult> {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) return this.invalid(caller, 'search_memory', 'query is required')
    if ([...query].length > EGRESS_QUERY_MAX_CHARS) {
      return this.invalid(caller, 'search_memory', `query is longer than ${EGRESS_QUERY_MAX_CHARS} characters`)
    }
    let stores: string[] | undefined
    if (args.stores !== undefined) {
      if (
        !Array.isArray(args.stores) ||
        args.stores.some((s) => typeof s !== 'string' || !(EGRESS_STORES as readonly string[]).includes(s))
      ) return this.invalid(caller, 'search_memory', `stores must be a list drawn from: ${EGRESS_STORES.join(', ')}`)
      stores = [...new Set(args.stores as string[])]
    }
    return this.guarded(caller, 'search_memory', { query }, async (scope) => {
      const wanted = (source: string): boolean =>
        !stores || stores.includes(source.startsWith(EGRESS_LIFE_PREFIX) ? 'life' : source)
      const consulted = [...scope.searchable].filter(wanted)
      const sources = { available: [...scope.searchable], requestable: [...scope.requestable] }
      // 范围里一个来源都没有:不碰记忆文件,直接如实说现在没有可搜的。
      if (consulted.length === 0) return { payload: { hits: [], more: false, sources }, sources: consulted, ids: [] }
      const text = await this.callTool(caller.userId, scope, 'search_memory', { query, ...(stores ? { stores } : {}) })
      if (text === null) return null
      const parsed = JSON.parse(text) as { hits?: { id?: unknown }[] }
      const ids = (parsed.hits ?? []).map((h) => String(h.id))
      return { payload: { ...parsed, sources }, sources: consulted, ids, bytes: Buffer.byteLength(text) }
    })
  }

  async read(caller: EgressCaller, args: Record<string, unknown>): Promise<EgressResult> {
    const { id, revision, offset } = args
    if (typeof id !== 'string' || !id || id.length > 400 || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
      return this.invalid(caller, 'read_memory', 'id and revision from search_memory are required')
    }
    if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)) {
      return this.invalid(caller, 'read_memory', 'offset must be a non-negative integer')
    }
    return this.guarded(caller, 'read_memory', {}, async (scope) => {
      // 放不放行由过滤后的工具集决定;这里按 id 猜出的来源只用于记录,而且只在它确实
      // 在范围内时才记——不在范围内的来源名不该因为一次乱猜的 id 就写进记录。
      const guessed = sourceOfId(id)
      const source = scope.searchable.has(guessed) ? [guessed] : []
      // 范围里一个来源都没有:不建网、不读文件。回的话与「条目不存在」是同一句。
      if (scope.searchable.size === 0) return { notFound: true, sources: [], ids: [id] }
      const text = await this.callTool(caller.userId, scope, 'read_memory', {
        id,
        revision,
        ...(offset !== undefined ? { offset } : {}),
      })
      if (text === null) return { notFound: true, sources: source, ids: [id] }
      return {
        payload: JSON.parse(text) as Record<string, unknown>,
        sources: source,
        ids: [id],
        bytes: Buffer.byteLength(text),
      }
    })
  }

  /**
   * 参数不对、或工具不认识的调用:照样过两道限量、扣一次额度、记一行,只是不读任何记忆。
   * 不这样的话,这类调用既不计次也不留痕,成了绕过限流的旁门。记录里不写对方传来的字。
   */
  async invalid(caller: EgressCaller, tool: 'search_memory' | 'read_memory' | 'unknown', message: string): Promise<EgressResult> {
    const refused = await this.admit(caller, tool)
    if (refused) return refused
    await this.store.appendLog(caller.userId, {
      key: caller.credentialId,
      label: caller.label,
      tool,
      sources: [],
      bytes: 0,
      cost: this.spend(caller.credentialId, 0),
      outcome: 'invalid',
    })
    return fail('invalid', message)
  }

  // --- 内部 ------------------------------------------------------------------

  /**
   * 限量 → 在成员的活动登记里读取 → 记录 → 交出。`work` 返回 `null` 表示记忆暂时读不到。
   */
  private async guarded(
    caller: EgressCaller,
    tool: string,
    logExtra: { query?: string },
    work: (scope: EgressScope) => Promise<
      | null
      | { notFound: true; sources: string[]; ids: string[] }
      | { payload: Record<string, unknown>; sources: string[]; ids: string[]; bytes?: number }
    >,
  ): Promise<EgressResult> {
    const base = { key: caller.credentialId, label: caller.label, tool, ...logExtra }
    const refused = await this.admit(caller, tool, logExtra)
    if (refused) return refused
    // 过了限量的调用,不管结果如何都扣一次额度、记一行。
    const record = (row: { sources: string[]; ids?: string[]; outcome: string }, bytes = 0): Promise<boolean> =>
      this.store.appendLog(caller.userId, { ...base, ...row, bytes, cost: this.spend(caller.credentialId, bytes) })

    let outcome: Awaited<ReturnType<typeof work>>
    try {
      outcome = await this.userActivity.run(caller.userId, async () => {
        this.ensureRegistered(caller.userId)
        // 规则在**轮到这一次**时才读:排队期间成员改成了拒绝,还没开始的读取就不该再交出内容。
        return this.serial(caller.userId, async () => work(await this.scope(caller)))
      })
    } catch (err) {
      // 成员被隔离、或读取中途出错:都不交内容。日志里不放问题和记忆正文。
      const quiesced = err instanceof ButlerUserActivityError
      if (!quiesced) this.logger.warn('memory egress: read failed', { userId: caller.userId, tool, err: String(err) })
      await record({ sources: [], outcome: 'unavailable' })
      return fail('unavailable', 'memory is unavailable right now; do not infer missing facts')
    }

    if (outcome === null) {
      await record({ sources: [], outcome: 'unavailable' })
      return fail('unavailable', 'memory is unavailable right now; do not infer missing facts')
    }
    const gone = (): EgressResult => fail('not_found', 'source changed, deleted or inaccessible; search again')
    if ('notFound' in outcome) {
      await record({ sources: outcome.sources, ids: outcome.ids, outcome: 'not_found' })
      return gone()
    }
    const { sources, ids } = outcome
    const bytes = outcome.bytes ?? 0
    const cost = this.spend(caller.credentialId, bytes)
    // 内容已经读出来了,但写记录要和「保存规则」排同一条队:机器忙时,几次读完的都可能等在保存
    // 后面。所以写记录的那一刻再核对一次——规则存完之后,一次都不再交出。
    let revoked = false
    const logged = await this.store.appendLog(caller.userId, async () => {
      const { searchable } = await this.scope(caller)
      revoked = sources.some((s) => !searchable.has(s))
      return { ...base, sources, ids, cost, ...(revoked ? { outcome: 'not_found', bytes: 0 } : { outcome: 'ok', bytes }) }
    })
    if (!logged) return fail('audit_failed', 'the access log could not be written, so nothing was returned')
    return revoked ? gone() : { ok: true, payload: outcome.payload, bytes }
  }

  /** 用过滤后的范围建一个一次性的工具集,调一次。返回工具的正文;读不到返回 `null`。 */
  private async callTool(
    userId: string,
    scope: EgressScope,
    tool: 'search_memory' | 'read_memory',
    args: Record<string, unknown>,
  ): Promise<string | null> {
    const stack = this.stack(userId)
    const scoped = this.netFor(userId, stack, scope.searchable)
    const lifeDomains = scopeLifeDomains(scope.searchable)
    const access = new MemoryAccessToolset({
      net: async (fresh) => {
        const net = await scoped(fresh)
        // 第二道闸:网已经只用放行的店建了,这里正常不会滤掉任何东西。
        return net ? scopeMemoryNet(net, scope.searchable) : null
      },
      ...(scopeHasLife(scope.searchable)
        ? {
            // 只读放行的那几本:没放行的档案连文件都不打开。后面那次过滤是第二道闸。
            life: async () =>
              scopeLifeNodes(await enumerateLifeSearchNodes(stack.life, lifeDomains), scope.searchable),
          }
        : {}),
      // 预算按请求算:每次调用一个新的作用域,单页 2000 字节、合计 6000 字节。跨请求的总量靠
      // 每分钟次数和每日字节两道限量管。
      budget: new MemoryReadBudget(),
      now: this.now,
    })
    const result = await access.runForTask({ id: randomUUID(), from: 'memory-egress' }, () => access.callTool(tool, args))
    const first = result.content[0] as { type?: unknown; text?: unknown } | undefined
    const text = first?.type === 'text' && typeof first.text === 'string' ? first.text : ''
    // 工具集把一切失败都收成 isError 文本(屏障、版本不符、读不到)。对外不区分:都是「拿不到」。
    return result.isError || !text ? null : text
  }

  /**
   * 同一位成员的读取一个一个来。
   *
   * `read_memory` 每次都要一张新建的网(核对版本),而建网的一方用代数防止旧的网盖掉新的:两次
   * 读取同时进行时,先开始的那次发现代数变了就放弃,对外成了「条目已变更或删除」——一个错误的
   * 事实,还白扣一次额度。外部助手搜完并行读几条命中是很自然的用法。排队之后每次读取各自
   * 建网、各自核对,互不打断;每分钟最多三十次调用,排队的代价可以忽略。
   *
   * 只在 `guarded` 里、`userActivity.run` 的里面调一次。不能嵌套:里层等的正是外层结束。
   */
  private serial<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.reads.get(userId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const tail = next.catch(() => undefined)
    this.reads.set(userId, tail)
    void tail.then(() => {
      if (this.reads.get(userId) === tail) this.reads.delete(userId)
    })
    return next
  }

  private stack(userId: string): Stack {
    let stack = this.stacks.get(userId)
    if (stack) return stack
    const dir = ownerDir(this.memoryRoot, { kind: 'user', id: userId })
    const io = createRecallIndexIo({ rootDir: this.memoryRoot, userId, logger: this.logger })
    const index = new FileBackedInvertedIndex(
      { loadAll: io.loadAll, watermark: io.watermark, ...(io.assertUsable ? { assertUsable: io.assertUsable } : {}) },
      this.logger,
    )
    const tasksFile = join(dir, 'tasks.json')
    stack = {
      index,
      knowledge: openKnowledgeLibrary({ dir: join(dir, 'knowledge'), logger: this.logger }),
      notebook: { list: () => openTaskNotebook({ file: tasksFile, logger: this.logger }).list() },
      dossiers: openLongRunDossierStore({
        dir: ownerDir(butlerLongRunRoot(this.memoryRoot), { kind: 'user', id: userId }),
        now: this.now,
        logger: this.logger,
      }),
      life: openLifeArchive({ dir: join(dir, 'life'), logger: this.logger }),
      nets: new Map(),
    }
    this.stacks.set(userId, stack)
    return stack
  }

  /** 只用放行的店建网。不放行的店不传给建网函数,它的文件根本不会被读。 */
  private netFor(userId: string, stack: Stack, searchable: ReadonlySet<string>): NetProvider {
    const stores = EGRESS_NET_SOURCES.filter((s) => searchable.has(s))
    const signature = stores.join(',')
    let provider = stack.nets.get(signature)
    if (provider) return provider
    const has = (s: string): boolean => (stores as readonly string[]).includes(s)
    provider = buildButlerMemoryNetProvider({
      userId,
      // 记忆放行时只交长期记忆里成员直接说的原话,其余在建网之前就滤掉(见 `egressMemoryEntry`)。
      // 不放行时交一个空的条目来源:屏障照查(成员被隔离时仍然拒绝),但不读记忆文件。
      recallIndex: {
        allEntries: async () => (has('memory') ? (await stack.index.allEntries()).flatMap((e) => egressMemoryEntry(e) ?? []) : []),
        assertUsable: () => stack.index.assertUsable(),
      },
      ...(has('knowledge') ? { knowledge: stack.knowledge } : {}),
      ...(has('task') ? { notebook: stack.notebook } : {}),
      ...(has('dossier') ? { dossiers: stack.dossiers } : {}),
      logger: this.logger,
      now: this.now,
    })
    stack.nets.set(signature, provider)
    return provider
  }

  /** 必须在 `userActivity.run` 里调:关闭之后不能再登记。 */
  private ensureRegistered(userId: string): void {
    if (this.registered.has(userId)) return
    this.userActivity.register(userId, async () => {
      const stack = this.stacks.get(userId)
      if (stack) await stack.index.retire()
      this.stacks.delete(userId)
      this.registered.delete(userId)
    })
    this.registered.add(userId)
  }

  /**
   * 两道限量,三个工具共用:每分钟的次数,和每天的额度。过不了返回要交给对方的结果,过了返回
   * `null`——之后调用方必须 {@link spend} 一次并记一行。
   *
   * 被拒绝的调用不是每次都记:每把钥匙每种拒绝隔一段时间才记一行。每次都记的话,一个打转的
   * 客户端(或者一个想把自己读过什么的记录挤掉的人)就能把访问记录刷到轮转。
   */
  async admit(caller: EgressCaller, tool: string, logExtra: { query?: string } = {}): Promise<EgressResult | null> {
    const refuse = async (outcome: 'rate_limited' | 'budget_exhausted'): Promise<void> => {
      const slot = `${caller.credentialId}\n${outcome}`
      const last = this.refusalLoggedAt.get(slot) ?? -Infinity
      if (this.now() - last < EGRESS_REFUSAL_LOG_INTERVAL_MS) return
      this.refusalLoggedAt.set(slot, this.now())
      await this.store.appendLog(caller.userId, {
        key: caller.credentialId,
        label: caller.label,
        tool,
        ...logExtra,
        sources: [],
        bytes: 0,
        outcome,
      })
    }
    const limited = this.takeCall(caller.credentialId)
    if (limited !== null) {
      await refuse('rate_limited')
      return fail('rate_limited', `rate limit: at most ${EGRESS_CALLS_PER_MINUTE} calls per minute`, limited)
    }
    if ((await this.usedToday(caller)) >= EGRESS_DAILY_BYTES) {
      await refuse('budget_exhausted')
      return fail('budget_exhausted', 'daily budget for this key is used up; try again tomorrow (UTC)')
    }
    return null
  }

  /** 从钥匙当天的额度里扣一次调用,返回扣了多少(交出的字节数,不足最小值按最小值)。 */
  spend(credentialId: string, bytes: number): number {
    const cost = Math.max(bytes, EGRESS_MIN_CALL_BYTES)
    const day = this.day()
    const held = this.usage.get(credentialId)
    this.usage.set(credentialId, { day, bytes: (held && held.day === day ? held.bytes : 0) + cost })
    return cost
  }

  /** 记一次调用;超出每分钟上限时返回还要等几秒,否则 `null`。 */
  private takeCall(key: string): number | null {
    const now = this.now()
    const recent = (this.calls.get(key) ?? []).filter((t) => now - t < 60_000)
    if (recent.length >= EGRESS_CALLS_PER_MINUTE) {
      this.calls.set(key, recent)
      return Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000))
    }
    recent.push(now)
    this.calls.set(key, recent)
    return null
  }

  private day(): string {
    return new Date(this.now()).toISOString().slice(0, 10)
  }

  private async usedToday(caller: EgressCaller): Promise<number> {
    const day = this.day()
    const held = this.usage.get(caller.credentialId)
    if (held && held.day === day) return held.bytes
    const bytes = await this.store.spentOn(caller.userId, caller.credentialId, day)
    this.usage.set(caller.credentialId, { day, bytes })
    return bytes
  }
}
