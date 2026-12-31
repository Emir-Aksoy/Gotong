/**
 * life-search.ts — 生活档案的搜索面(`search_memory` 的 `life` 来源)。
 *
 * # 为什么不进联想网
 *
 * 联想网的节点会被扩散带进**每一轮**的自动记忆单。档案有自己的入口——驾驶舱卡常驻
 * 稳定段、`open_dossier` 给出代码算好的现状和规程——再让条目随记忆单自动浮出来,等于
 * 同一份内容走两条路进提示词,而且绕开了「先打开档案、按规程作答」这一步。所以这里
 * 只在阿同**显式搜索**时把条目并进候选,回答的是「这件事记在哪本里」,不是替代档案卡。
 *
 * # 为什么单独召回,不和别的店一起排
 *
 * 跨店召回先取前几个种子,再按每店配额截断。把档案节点混进去一起选种子,只要有几条
 * 档案记录分数更高,种子就全归档案,配额再一砍,别的店一条不剩。实测(2026-12-29):
 * 8 条「膝盖疼」的伤病记录,就让同一问下原本命中的那条记忆和那篇知识库都消失了。
 * 所以档案自己排自己的({@link rankLifeSearchNodes}),别的店的候选与没有档案时完全一样。
 * 两串怎么合并在调用方(`MemoryAccessToolset.search`):档案条目对这一问的覆盖率不低于
 * 下一条网内命中才排到它前面,所以只沾到一个常见词的档案条目占不了更相关的命中的位置。
 *
 * # 敏感档案整本不列举
 *
 * 模板上 `sensitive: true` 的那句「不被 search_memory 搜到」在这里落地:心境和财务
 * 既不出条目也不出流水。要看它们只有 `open_dossier` 一条路。
 *
 * # 哪些内容值得被搜到
 *
 * - 档案分区:现状判断、目标、洞察、待澄清、规程补充。**待确认提议不列**——那是阿同
 *   自己提的,成员还没点头,搜出来容易被当成定论;打开档案时它们标着「待确认」。
 * - 流水:只列**带文字**的当前有效记录。叙述型的(项目、承诺、决定、伤病体检)每条都列;
 *   测量日志(体重、训练、睡眠)只列额外写了说明的那几条,算数走 `query_records`。
 */

import { fuseArms, type AssocNode } from '@gotong/personal-memory'

import type { LifeRecord } from './life-records.js'
import type { LifeArchive } from './life-store.js'
import { LIFE_DOMAIN_TEMPLATES, type LifeDomainTemplate, type LifeStreamSpec } from './life-templates.js'
import { NON_MEMORY_SALIENCE } from './memory-net.js'

export const LIFE_SEARCH_STORE = 'life'

/** 每条流水最多列举这么多条带文字的记录(取最新的)——列举也得有界。 */
export const LIFE_SEARCH_MAX_RECORDS_PER_STREAM = 200

/** 一次搜索里档案最多占几条。与联想网的每店配额同一个数:档案不比别的店多拿。 */
export const LIFE_SEARCH_HITS = 3

/** 搜索面上的一个档案节点。`domain` 告诉阿同命中之后该开哪本。 */
export interface LifeSearchNode extends AssocNode {
  readonly store: typeof LIFE_SEARCH_STORE
  readonly domain: string
  /** 展示用:带字段标签和出处(成员原话、证据范围、是否推断),不参与排序。 */
  readonly evidenceText?: string
  /** 流水记录的事件时间(本地,`YYYY-MM-DD[ HH:MM]`);同分时新的排前面。 */
  readonly at?: string
}

const lifeNodeId = (pointer: string): string => `${LIFE_SEARCH_STORE}:${pointer}`

/** ISO 时间 → epoch ms;解析不了就缺席,不编一个时间。 */
function tsOf(iso: string | undefined): { ts: number } | Record<string, never> {
  const ms = iso === undefined ? NaN : Date.parse(iso)
  return Number.isFinite(ms) ? { ts: ms } : {}
}

/**
 * 这条记录有没有值得被搜到的文字。
 *
 * 带主数值字段的流水是测量日志(体重、训练、睡眠):它的必填文字只是分类(训练项目),
 * 每条都有。全列出来就是一长串近乎相同的行,把档案自己那几个名额占满——实测 60 条
 * 「跑步」搜「跑步」,同一本里的洞察就排不进来了。所以测量日志只认**额外写下的说明**;
 * 没有主数值字段的流水(项目、承诺、决定、伤病体检)本身就是叙述,必填文字正是内容。
 */
function hasSearchableText(r: LifeRecord, stream: LifeStreamSpec): boolean {
  const narrative = stream.primary === undefined
  return stream.fields.some((f) => {
    if (f.type !== 'text' || (!narrative && f.required)) return false
    const v = r.fields[f.name]
    return typeof v === 'string' && v.trim() !== ''
  })
}

/**
 * 搜索文本只放**值**(文字和枚举),不放字段标签。标签每条记录都一样:带着它,搜「项目
 * 状态」会命中全部项目,与项目内容无关。数值和日期按词搜没有意义,留给展示文本。
 */
function searchValues(r: LifeRecord, stream: LifeStreamSpec): string {
  const parts: string[] = []
  for (const f of stream.fields) {
    const v = r.fields[f.name]
    if ((f.type === 'text' || f.type === 'enum') && typeof v === 'string' && v.trim() !== '') parts.push(v.trim())
  }
  return parts.join(' ')
}

/** 展示文本:字段按模板顺序,带中文标签,模型不用再猜字段名。 */
function renderRecord(r: LifeRecord, stream: LifeStreamSpec): string {
  const parts: string[] = []
  for (const f of stream.fields) {
    const v = r.fields[f.name]
    if (v === undefined || v === '') continue
    parts.push(`${f.label}:${String(v)}${f.unit ? f.unit : ''}`)
  }
  return parts.join(';')
}

/** 不是成员亲口说的要标出来:阿同自己的推断不能被搜出来之后当成成员的话。 */
const SOURCE_NOTE: Readonly<Record<LifeRecord['source']['kind'], string>> = {
  user: '',
  inferred: ';来源:阿同推断,成员没有明说',
  import: ';来源:迁移导入',
}

function domainNodes(
  domain: LifeDomainTemplate,
  snap: Awaited<ReturnType<LifeArchive['snapshot']>>,
): LifeSearchNode[] {
  const out: LifeSearchNode[] = []
  const base = { store: LIFE_SEARCH_STORE, domain: domain.id, salience: NON_MEMORY_SALIENCE } as const
  const d = snap.dossier

  if (d.statusNote) {
    out.push({
      ...base,
      id: lifeNodeId(`${domain.id}/status_note`),
      text: `【${domain.label}·现状判断】${d.statusNote.text}`,
      ...tsOf(d.statusNote.at),
    })
  }
  for (const g of d.goals) {
    const text = `【${domain.label}·目标】${g.text}${g.due ? `(截止 ${g.due})` : ''}`
    out.push({
      ...base,
      id: lifeNodeId(`${domain.id}/goals/${g.id}`),
      text,
      evidenceText: `${text};成员原话:「${g.quote}」`,
      ...tsOf(g.confirmedAt),
    })
  }
  for (const i of d.insights) {
    out.push({
      ...base,
      id: lifeNodeId(`${domain.id}/insights/${i.id}`),
      text: `【${domain.label}·洞察】${i.text}`,
      evidenceText: `【${domain.label}·洞察】${i.text};证据:${i.evidence};把握:${i.confidence}`,
      ...tsOf(i.at),
    })
  }
  for (const q of d.openQuestions) {
    out.push({
      ...base,
      id: lifeNodeId(`${domain.id}/open_questions/${q.id}`),
      text: `【${domain.label}·待澄清】${q.text}`,
      ...tsOf(q.at),
    })
  }
  for (const p of d.protocolAdditions) {
    const text = `【${domain.label}·规程补充】${p.text}`
    out.push({
      ...base,
      id: lifeNodeId(`${domain.id}/protocol/${p.id}`),
      text,
      evidenceText: `${text};成员原话:「${p.quote}」`,
      ...tsOf(p.confirmedAt),
    })
  }

  for (const stream of domain.streams) {
    const active = (snap.activeByStream.get(stream.id) ?? []).filter((r) => hasSearchableText(r, stream))
    // 有效记录按事件时间升序,尾部就是最新的。
    for (const r of active.slice(-LIFE_SEARCH_MAX_RECORDS_PER_STREAM)) {
      const head = `【${domain.label}·${stream.label}】`
      out.push({
        ...base,
        id: lifeNodeId(`${domain.id}.${stream.id}/${r.id}`),
        text: `${head}${searchValues(r, stream)}`,
        evidenceText: `${head}${r.at} ${renderRecord(r, stream)}${SOURCE_NOTE[r.source.kind] ?? ''}`,
        at: r.at,
        ...tsOf(r.recordedAt),
      })
    }
  }
  return out
}

/**
 * 把非敏感档案里能被搜到的条目全列出来。只读盘、每次现读——档案是成员随时在改的
 * 东西,缓存一份旧的会让 `read_memory` 的版本核对放过已经改掉的内容。
 *
 * 没有登记表(成员没启用生活档案)⇒ 空数组,搜索结果与接入前完全一样。
 *
 * `only` 给了就只读这几本:不在里面的档案连文件都不打开。记忆出口用它——一本没放行的档案
 * 读不出来,不该拖垮放行的那本,也不该让对方从报错里看出它的存在。
 */
export async function enumerateLifeSearchNodes(
  archive: Pick<LifeArchive, 'readRegistry' | 'snapshot'>,
  only?: ReadonlySet<string>,
): Promise<LifeSearchNode[]> {
  const registry = await archive.readRegistry()
  if (!registry) return []
  const out: LifeSearchNode[] = []
  for (const domain of LIFE_DOMAIN_TEMPLATES) {
    if (domain.sensitive || !registry.domains.includes(domain.id)) continue
    if (only && !only.has(domain.id)) continue
    out.push(...domainNodes(domain, await archive.snapshot(domain.id)))
  }
  return out
}

/**
 * 档案自己排自己的:与联想网的种子同一份融合算术({@link fuseArms}),没有信号的不出现。
 *
 * 不走 `crossStoreRecall`:档案节点没有边,扩散对它是空操作;而那边同分时按 id 升序,
 * 一串内容相同的记录里取到的会是最早的几条。这里同分时新的在前——问近况的人要的是
 * 最近那条。
 */
export async function rankLifeSearchNodes(
  query: string,
  nodes: readonly LifeSearchNode[],
  k: number = LIFE_SEARCH_HITS,
): Promise<LifeSearchNode[]> {
  const scored = await fuseArms(query, nodes)
  // 流水用事件时间;分区条目没有事件时间,用记录时间。两种都以 `YYYY-MM-DD` 打头,按字符串
  // 比就是按日期比——不这样补,没有 `at` 的洞察会输给任何一条带日期的旧流水。
  const when = (n: LifeSearchNode): string => n.at ?? (n.ts === undefined ? '' : new Date(n.ts).toISOString())
  const newer = (a: LifeSearchNode, b: LifeSearchNode): number => {
    const wa = when(a)
    const wb = when(b)
    return wa !== wb ? (wa < wb ? 1 : -1) : a.id < b.id ? -1 : 1
  }
  return nodes
    .filter((n) => scored.has(n.id))
    .sort((a, b) => scored.get(b.id)! - scored.get(a.id)! || newer(a, b))
    .slice(0, Math.max(0, Math.floor(k)))
}
