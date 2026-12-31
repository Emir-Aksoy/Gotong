/**
 * 记忆出口的规则:成员定「哪些来源可以给外部 agent 读」,这里把规则变成判定。纯函数,不碰盘。
 *
 * 出口是把成员的记忆交给**别人的模型**读,所以每一步都往「不给」的方向失败:
 *
 *   - 规则读不懂、缺项、版本不认识、没开启 ⇒ 全部拒绝。
 *   - 来源是一张固定名单({@link egressSources}):四个记忆店,加每本**非敏感**生活档案。
 *     敏感档案(心境、财务)不在名单上——不是「默认拒绝、可以改」,是根本没有这一项,
 *     手改规则文件也放不出来。
 *   - 规则在**召回之前**生效({@link scopeMemoryNet} / {@link scopeLifeNodes}):不放行的来源
 *     根本不交给搜索。所以它不出现在结果里、不影响别的命中的排序,拿它的 id 去读也读不到,
 *     而且读不到的样子与「这条不存在」完全一样。
 *     「不影响排序」比看上去难:网的边是在**全部节点**上派生的,每个节点留几条边有上限,
 *     不放行的文档会占掉别的节点的连边名额——只把它的节点和边摘掉,剩下的命中顺序仍然变了
 *     (2026-12-30 实测)。所以过滤之后边要在剩下的节点上重新派生。
 *
 * 「先问」(`ask`)本身不放行:只有成员批准后开出的时间窗口才把它变成可搜。窗口由调用方
 * 给({@link egressScope} 的 `open`),这里不管时间。
 */

import { deriveEdges, evidenceSources, packEvidence } from '@gotong/personal-memory'
import type { MemoryEntry } from '@gotong/services-sdk'
import { LIFE_SEARCH_STORE, type LifeSearchNode } from './life-search.js'
import { LIFE_DOMAIN_TEMPLATES } from './life-templates.js'
import type { MemoryNet, MemoryStore } from './memory-net.js'

export const EGRESS_POLICY_VERSION = 1

export type EgressVerdict = 'allow' | 'ask' | 'deny'
const VERDICTS: readonly EgressVerdict[] = ['allow', 'ask', 'deny']

/**
 * 可以对外提供的联想网来源。顺序就是面板和清单里的顺序。
 *
 * 联想网还有第五个店 `session`(对话记录),**刻意不在这里**:阿同自己的搜索网在生产上并不
 * 建对话记录的节点(建网时没有传会话窗),放一个放行了也搜不到东西的开关只会误导。哪天真要
 * 把对话原文交给外部 agent,那是一个要单独拿主意的决定,不该靠一个早就摆在那里的开关生效。
 */
export const EGRESS_NET_SOURCES: readonly MemoryStore[] = ['memory', 'knowledge', 'task', 'dossier']

/** 生活档案按本设规则,来源 id 是 `life:<档案 id>`。 */
export const EGRESS_LIFE_PREFIX = `${LIFE_SEARCH_STORE}:`

/** 可以设规则的全部来源。敏感档案不在其中。 */
export function egressSources(): string[] {
  return [
    ...EGRESS_NET_SOURCES,
    ...LIFE_DOMAIN_TEMPLATES.filter((d) => !d.sensitive).map((d) => `${EGRESS_LIFE_PREFIX}${d.id}`),
  ]
}

/** 给人看的来源名(审批消息、面板)。不认识的来源返回 `null`,调用方不该把它显示出来。 */
export function egressSourceLabel(source: string): string | null {
  const net: Record<string, string> = {
    memory: '记忆',
    knowledge: '知识库',
    task: '任务本',
    dossier: '长任务档案',
  }
  if (Object.hasOwn(net, source)) return net[source]!
  if (!egressSources().includes(source)) return null
  const domain = LIFE_DOMAIN_TEMPLATES.find((d) => `${EGRESS_LIFE_PREFIX}${d.id}` === source)
  return domain ? `${domain.label}档案` : null
}

export interface EgressPolicy {
  readonly version: typeof EGRESS_POLICY_VERSION
  /** 总开关。关着时每个来源都按拒绝算,钥匙还在也读不到东西。 */
  readonly enabled: boolean
  /** 名单上每个来源一档;读入时缺的项已补成 `deny`。 */
  readonly sources: Readonly<Record<string, EgressVerdict>>
}

const allDeny = (): Record<string, EgressVerdict> =>
  Object.fromEntries(egressSources().map((s) => [s, 'deny' as const]))

/** 没有规则时的样子:关着,全部拒绝。 */
export function egressPolicyOff(): EgressPolicy {
  return { version: EGRESS_POLICY_VERSION, enabled: false, sources: allDeny() }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * 读盘上的规则。宽进严出:认得的项照用,其余一律按拒绝——名单外的键(包括手写进去的
 * 敏感档案)直接忽略。整体读不懂就是 {@link egressPolicyOff}。
 */
export function readEgressPolicy(raw: unknown): EgressPolicy {
  if (!isRecord(raw) || raw.version !== EGRESS_POLICY_VERSION || !isRecord(raw.sources)) return egressPolicyOff()
  const sources = allDeny()
  for (const source of Object.keys(sources)) {
    const v = raw.sources[source]
    if (typeof v === 'string' && (VERDICTS as readonly string[]).includes(v)) sources[source] = v as EgressVerdict
  }
  return { version: EGRESS_POLICY_VERSION, enabled: raw.enabled === true, sources }
}

export type EgressPolicyCheck = { ok: true; policy: EgressPolicy } | { ok: false; error: string }

/**
 * 成员保存规则时的校验。严进:名单外的来源、不认识的档位都拒绝保存并说明原因,
 * 不悄悄改成拒绝——成员以为设上了、其实没生效,比报错更糟。
 */
export function checkEgressPolicyInput(raw: unknown): EgressPolicyCheck {
  if (!isRecord(raw)) return { ok: false, error: '规则格式不对' }
  if (typeof raw.enabled !== 'boolean') return { ok: false, error: '缺少开关(enabled)' }
  if (!isRecord(raw.sources)) return { ok: false, error: '缺少来源设置(sources)' }
  const known = egressSources()
  const sources = allDeny()
  for (const [source, v] of Object.entries(raw.sources)) {
    if (!known.includes(source)) {
      const sensitive = LIFE_DOMAIN_TEMPLATES.find((d) => d.sensitive && `${EGRESS_LIFE_PREFIX}${d.id}` === source)
      return {
        ok: false,
        error: sensitive ? `${sensitive.label}档案不能对外提供` : `不认识的来源:${source.slice(0, 40)}`,
      }
    }
    if (typeof v !== 'string' || !(VERDICTS as readonly string[]).includes(v)) {
      return { ok: false, error: `来源 ${source} 的设置只能是 allow、ask 或 deny` }
    }
    sources[source] = v as EgressVerdict
  }
  return { ok: true, policy: { version: EGRESS_POLICY_VERSION, enabled: raw.enabled, sources } }
}

/** 一个来源现在是哪一档。关着、名单外、没设 ⇒ `deny`。 */
export function egressVerdict(policy: EgressPolicy, source: string): EgressVerdict {
  if (!policy.enabled || !Object.hasOwn(policy.sources, source)) return 'deny'
  return policy.sources[source] ?? 'deny'
}

export interface EgressScope {
  /** 这一刻可以搜、可以读的来源。 */
  readonly searchable: ReadonlySet<string>
  /** 设成了「先问」、此刻还没有窗口的来源——可以申请。 */
  readonly requestable: readonly string[]
}

/**
 * 规则 + 此刻开着的窗口 ⇒ 这次调用的范围。`open` 里只有当前档位仍是「先问」的来源才算数:
 * 成员批准之后又把它改成拒绝,窗口还没到期也立刻失效。
 */
export function egressScope(policy: EgressPolicy, open: ReadonlySet<string> = new Set()): EgressScope {
  const searchable = new Set<string>()
  const requestable: string[] = []
  for (const source of egressSources()) {
    const verdict = egressVerdict(policy, source)
    if (verdict === 'allow') searchable.add(source)
    else if (verdict === 'ask') {
      if (open.has(source)) searchable.add(source)
      else requestable.push(source)
    }
  }
  return { searchable, requestable }
}

/**
 * 只留放行的店,得到的网与「一开始就没有那些店」时建出来的一样:节点按原顺序留下,边在留下的
 * 节点上重新派生(见文件头)。没有节点被滤掉时原样返回——调用方通常已经只用放行的店建网,
 * 这里是第二道闸,正常情况下不该滤掉任何东西。
 */
export function scopeMemoryNet(net: MemoryNet, searchable: ReadonlySet<string>): MemoryNet {
  if (net.nodes.every((n) => searchable.has(n.store))) return net
  const nodes = net.nodes.filter((n) => searchable.has(n.store))
  return { nodes, edges: deriveEdges(nodes) }
}

/**
 * 「记忆」这个来源里,一条记忆能交出去的部分:只有**成员直接说的原话**。没有可交的就是 `null`。
 *
 * 整条要先过三关,任何一关不过都整条不给:
 *   - `kind` 是 `semantic`。按时间记下的逐轮对话(`episodic`)不给:那里面阿同的回复也逐字记着,
 *     交出去就等于交出对话记录,还是敏感档案的旁路(阿同照着财务档案答出来的那一轮就在里面)。
 *     写成「只认 semantic」,以后多出别的种类也默认不给。
 *   - 带证据封装(`meta.evidence`,整理和 `remember` 写长期记忆时由 `packEvidence` 产生)。
 *     没有封装的 `semantic` 是更早整理的旧条目,正文可能是模型写的摘要,也可能直接拼着
 *     「用户 / 阿同」两边的话,分不出来。
 *   - 封装里的原话拼起来恰好是整段正文。正文里多出封装没认领的字,这条就不可信。
 *
 * 然后**逐句**挑:只留带 `direct` 的,即那一轮确实是成员在聊天窗里直接说的(`Task.userUtterance`)。
 * 没有标记的是更早的句子:那时阿同转派给别的助手的话也会被记成「成员原话」,里面可能有财务档案的
 * 内容,事后分不出来。逐句而不是整条判,是因为整理会把新话并进含旧句子的同一条——整条判的话,
 * 只要档案里还留着一句旧的,成员之后说的都跟着出不去。
 *
 * 管不到的:原话里有成员主动聊起的财务和心境。这一层按档案分不开,只能在面板和文档里如实说。
 */
export function egressMemoryEntry(entry: MemoryEntry): MemoryEntry | null {
  if (entry.kind !== 'semantic' || entry.meta?.turn === true) return null
  if (!Object.hasOwn(entry.meta ?? {}, 'evidence')) return null
  const quotes = evidenceSources(entry)
  if (quotes.length === 0 || quotes.map((q) => q.text).join('\n') !== entry.text) return null
  // 重新打包而不是只截正文:证据里的位置要跟着新正文走,否则下游按旧位置去切会切出别的字。
  const packed = packEvidence(quotes.filter((q) => q.direct === true), Number.MAX_SAFE_INTEGER, entry.meta)
  return packed ? { ...entry, ...packed } : null
}

/** 范围里放行了哪几本生活档案(档案 id,不带前缀)。列举档案时只读这几本。 */
export function scopeLifeDomains(searchable: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  for (const s of searchable) if (s.startsWith(EGRESS_LIFE_PREFIX)) out.add(s.slice(EGRESS_LIFE_PREFIX.length))
  return out
}

/** 只留放行的那几本档案的条目。 */
export function scopeLifeNodes(
  nodes: readonly LifeSearchNode[],
  searchable: ReadonlySet<string>,
): LifeSearchNode[] {
  return nodes.filter((n) => searchable.has(`${EGRESS_LIFE_PREFIX}${n.domain}`))
}

/** 范围里有没有任何一本生活档案(没有就不必去列举档案)。 */
export function scopeHasLife(searchable: ReadonlySet<string>): boolean {
  for (const s of searchable) if (s.startsWith(EGRESS_LIFE_PREFIX)) return true
  return false
}
