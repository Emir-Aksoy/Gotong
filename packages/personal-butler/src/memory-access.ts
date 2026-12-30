import type { LlmAgentToolset, LlmToolCallResult, LlmToolDefinition } from '@gotong/llm'
import { MemoryReadBudget, MEMORY_READ_PAGE_BYTES, relevanceScore, utf8Prefix } from '@gotong/personal-memory'
import { LIFE_SEARCH_STORE, rankLifeSearchNodes, type LifeSearchNode } from './life-search.js'
import { findLifeDomain } from './life-templates.js'
import { crossStoreRecall, memoryNodeRevision, type MemoryNet, type MemoryNode } from './memory-net.js'

export interface MemoryAccessOptions {
  /** A fresh read must never fall back to an older cached net on error. */
  net: (fresh?: boolean) => Promise<MemoryNet | null>
  /**
   * 生活档案的搜索面:每次现读,不缓存。缺席 = 没有这一面。
   * 它不在网里,所以只在这里(显式搜索和按 id 读)出现,自动记忆单看不到。
   */
  life?: () => Promise<readonly LifeSearchNode[]>
  budget?: MemoryReadBudget
  now?: () => number
}

type SearchNode = MemoryNode | LifeSearchNode

/** 一页最多几条。接入档案之前就是这个数,合并之后仍是。 */
const SEARCH_K = 6

const result = (text: string, isError = false): LlmToolCallResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) })

/** No path access: IDs only resolve inside the supplied owner-scoped net. */
export class MemoryAccessToolset implements LlmAgentToolset {
  private readonly budget: MemoryReadBudget
  constructor(private readonly opts: MemoryAccessOptions) { this.budget = opts.budget ?? new MemoryReadBudget() }

  runForTask<T>(task: { id: string; from: string }, fn: () => Promise<T>): Promise<T> {
    return this.budget.runForTask(task, fn)
  }

  listTools(): LlmToolDefinition[] {
    return [
      { name: 'search_memory', description: 'Search short clues across personal memory, knowledge files, tasks, long-run dossiers and life dossiers. For dates choose memory; for progress choose task/dossier; for reference material choose knowledge; for goals, projects, commitments, decisions and health notes choose life. A life hit names its dossier: call open_dossier with it for the current state and protocol before answering. Sensitive life dossiers are never searchable, so an empty result says nothing about them; open them directly. Clues are not verified facts. Use read_memory with the returned id/revision for evidence. Use recall form=procedure for skills.',
        inputSchema: { type: 'object', properties: {
          query: { type: 'string' }, stores: { type: 'array', items: { type: 'string', enum: ['memory', 'knowledge', 'task', 'dossier', 'session', LIFE_SEARCH_STORE] } },
          history: { type: 'boolean', description: 'Include superseded facts for historical questions only.' },
        }, required: ['query'] } },
      { name: 'read_memory', description: 'Read a bounded source excerpt using an id and revision from search_memory or the automatic memory sheet. Changed/deleted sources must be searched again. nextOffset continues an incomplete excerpt; do not treat a truncated excerpt as the whole source. Dates labelled recorded are not event dates.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' }, revision: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, required: ['id', 'revision'] } },
    ]
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<LlmToolCallResult> {
    if (this.budget.remaining() < 160) return result('Memory read budget exhausted; no more evidence loaded.', true)
    try {
      if (name === 'search_memory') return await this.search(args)
      if (name === 'read_memory') return await this.read(args)
      return result('Unknown memory access tool.', true)
    } catch {
      return result('Memory source unavailable; do not infer missing facts.', true)
    }
  }

  private async search(args: Record<string, unknown>): Promise<LlmToolCallResult> {
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 2000) return result('A non-empty query of at most 2000 characters is required.', true)
    const query = args.query
    const net = await this.opts.net()
    if (!net) return result('Memory sources unavailable.', true)
    const stores = Array.isArray(args.stores) ? args.stores : undefined
    const wanted = (store: string): boolean => !stores?.length || stores.includes(store)
    // 网里的店照原样召回:档案不参与它的种子和配额,这一串候选与没有档案时一模一样。
    const scoped = { ...net, nodes: net.nodes.filter(n => wanted(n.store)) }
    const ids = await crossStoreRecall(scoped, query, { k: SEARCH_K, ...(args.history === true ? {} : { now: (this.opts.now ?? Date.now)() }) })
    const netHits: SearchNode[] = ids.map(id => scoped.nodes.find(n => n.id === id)!)
    // 档案面读失败不拖垮别的店,但要说出来:静默少一面会让「没搜到」读成「没记过」。
    let lifeHits: LifeSearchNode[] = []
    let lifeFailed = false
    if (this.opts.life && wanted(LIFE_SEARCH_STORE)) {
      try { lifeHits = await rankLifeSearchNodes(query, await this.lifeNodes()) } catch { lifeFailed = true }
    }
    // 合并。两串的融合分各自归一,不能放在一起比;能跨来源比的是没归一的查询覆盖率。
    // 网的命中先占位;轮到档案时,它对这一问的覆盖率不低于**还没排进来的网内命中里最高的
    // 那条**才排进来,否则等着。于是网内命中之间的相对顺序不变、第一条不变,档案里只沾到
    // 一个常见词(「怎么办」)的条目挤不掉更相关的网内命中——无条件交错时它能占掉半页。
    // 比的是剩下的最高值而不是下一条:网内顺序还受显著性和扩散影响,中间会夹着覆盖率很低
    // 的条目(一条很重要但只沾一个词的记忆、一个联想进来的节点),只和它比,档案的弱匹配
    // 就能从这里插进去,把末尾更相关的那条推出页面。
    const coverage = (n: SearchNode): number => relevanceScore(query, n.text)
    const strongestFrom: number[] = []
    for (let i = netHits.length - 1; i >= 0; i--) strongestFrom[i] = Math.max(coverage(netHits[i]!), strongestFrom[i + 1] ?? 0)
    const ranked: SearchNode[] = []
    for (let i = 0, j = 0; i < netHits.length || j < lifeHits.length;) {
      if (i < netHits.length) ranked.push(netHits[i++]!)
      if (j < lifeHits.length && (i >= netHits.length || coverage(lifeHits[j]!) >= strongestFrom[i]!)) ranked.push(lifeHits[j++]!)
    }
    const page = ranked.slice(0, SEARCH_K)
    const unavailable = lifeFailed ? { unavailable: [LIFE_SEARCH_STORE] } : {}
    const hits: Record<string, unknown>[] = []
    const cap = Math.min(MEMORY_READ_PAGE_BYTES, this.budget.remaining())
    for (const node of page) {
      const hit = { id: node.id, revision: memoryNodeRevision(node), store: node.store,
        ...(node.store === LIFE_SEARCH_STORE ? { dossier: node.domain } : {}),
        recordedAt: node.ts ?? null, validFrom: node.validFrom ?? null, validTo: node.validTo ?? null,
        excerpt: utf8Prefix(node.evidenceText ?? node.text, 240), excerptOnly: true }
      if (Buffer.byteLength(JSON.stringify({ hits: [...hits, hit], more: true, ...unavailable })) > cap) break
      hits.push(hit)
    }
    const text = JSON.stringify({ hits, more: hits.length < ranked.length, ...unavailable })
    return this.budget.consume(text) ? result(text) : result('Memory read budget exhausted.', true)
  }

  /**
   * 档案面的第二道闸。列举方已经跳过敏感档案,这里按模板再核一次:哪怕供给方交来一个
   * 敏感领域或不认识的领域的节点,这个工具也不搜它、不读它。id 也要和它自称的领域对得上,
   * 否则一个写着 career 的节点可以顶着 `life:mind…` 的 id 混进来。
   */
  private async lifeNodes(): Promise<LifeSearchNode[]> {
    const nodes = (await this.opts.life?.()) ?? []
    return nodes.filter(n => findLifeDomain(n.domain)?.sensitive === false &&
      ['/', '.'].some(sep => n.id.startsWith(`${LIFE_SEARCH_STORE}:${n.domain}${sep}`)))
  }

  private async read(args: Record<string, unknown>): Promise<LlmToolCallResult> {
    if (typeof args.id !== 'string' || typeof args.revision !== 'string' ||
      !/^[a-f0-9]{64}$/.test(args.revision)) return result('A source id and revision from search_memory are required.', true)
    const offset = args.offset ?? 0
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return result('Invalid source offset.', true)
    // Re-read before both the version check and duplicate check: a deleted source
    // must never be mistaken for evidence already validated in this execution.
    const net = await this.opts.net(true)
    // 网不可用(访问屏障)时档案面也不放行:屏障管的是这个成员的全部记忆读取,不只是网里那几个店。
    const isLife = args.id.startsWith(`${LIFE_SEARCH_STORE}:`)
    const node: SearchNode | undefined = !net ? undefined
      : isLife ? (await this.lifeNodes()).find(n => n.id === args.id)
      : net.nodes.find(n => n.id === args.id)
    if (!node || memoryNodeRevision(node) !== args.revision) return result('Source changed, deleted or inaccessible; search again.', true)
    const key = `${node.id}:${args.revision}:${offset}`
    if (this.budget.seen(key)) return result('This source excerpt was already returned.', true)
    const body = node.evidenceText ?? node.text
    if (offset > body.length || (offset > 0 && /[\uDC00-\uDFFF]/.test(body[offset] ?? ''))) return result('Invalid source offset.', true)
    const cap = Math.min(MEMORY_READ_PAGE_BYTES, this.budget.remaining())
    const envelope = (excerpt: string) => JSON.stringify({ id: node.id, revision: args.revision,
      recordedAt: node.ts ?? null, validFrom: node.validFrom ?? null, validTo: node.validTo ?? null,
      offset, nextOffset: offset + excerpt.length < body.length ? offset + excerpt.length : null,
      excerpt, evidenceKind: node.store === 'memory' ? 'memory-source'
        : node.store === LIFE_SEARCH_STORE ? 'life-dossier-entry' : 'working-record-not-user-confirmation' })
    let excerpt = utf8Prefix(body.slice(offset), Math.max(0, cap - 450))
    while (excerpt && Buffer.byteLength(envelope(excerpt)) > cap) excerpt = utf8Prefix(excerpt, Buffer.byteLength(excerpt) - 32)
    const text = envelope(excerpt)
    if (!excerpt && offset < body.length) return result('Memory read budget exhausted.', true)
    return this.budget.consume(text, key) ? result(text) : result('Memory read budget exhausted.', true)
  }
}
