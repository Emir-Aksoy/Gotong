/**
 * 记忆出口的规则判定(纯函数)。要钉住的是失败方向:读不懂、缺项、没开启一律拒绝;
 * 敏感档案根本不在可设的名单上;过滤发生在召回之前。
 */
import { deriveEdges, evidenceSources } from '@gotong/personal-memory'
import type { MemoryEntry } from '@gotong/services-sdk'
import { describe, expect, it } from 'vitest'

import {
  checkEgressPolicyInput,
  egressPolicyOff,
  egressMemoryEntry,
  egressScope,
  egressSourceLabel,
  egressSources,
  egressVerdict,
  readEgressPolicy,
  scopeHasLife,
  scopeLifeDomains,
  scopeLifeNodes,
  scopeMemoryNet,
  type EgressPolicy,
} from '../src/memory-egress.js'
import type { LifeSearchNode } from '../src/life-search.js'
import type { MemoryNet } from '../src/memory-net.js'

const ALL = ['memory', 'knowledge', 'task', 'dossier', 'life:health', 'life:career', 'life:decisions']

const policy = (sources: Record<string, string>, enabled = true): EgressPolicy =>
  readEgressPolicy({ version: 1, enabled, sources })

describe('来源名单', () => {
  it('四个记忆店加三本非敏感档案;心境和财务不在名单上', () => {
    expect(egressSources()).toEqual(ALL)
    expect(egressSources()).not.toContain('life:mind')
    expect(egressSources()).not.toContain('life:finance')
  })

  it('名单上的来源都有给人看的名字;名单外的没有', () => {
    for (const s of egressSources()) expect(egressSourceLabel(s)).toBeTruthy()
    expect(egressSourceLabel('life:health')).toBe('健康档案')
    for (const s of ['life:mind', 'life:finance', 'life', 'nope', '', '__proto__', 'toString']) {
      expect(egressSourceLabel(s)).toBeNull()
    }
  })
})

describe('读盘上的规则(宽进,往拒绝的方向失败)', () => {
  it('读不懂的一律是「关着、全部拒绝」', () => {
    const off = egressPolicyOff()
    expect(off.enabled).toBe(false)
    expect(Object.values(off.sources).every((v) => v === 'deny')).toBe(true)
    for (const raw of [null, undefined, 'x', 7, [], {}, { version: 2, enabled: true, sources: {} }, { version: 1, enabled: true }, { version: 1, enabled: true, sources: [] }]) {
      expect(readEgressPolicy(raw)).toEqual(off)
    }
  })

  it('缺的项、不认识的档位都按拒绝;enabled 只认 true', () => {
    const p = readEgressPolicy({ version: 1, enabled: 'yes', sources: { memory: 'allow', knowledge: 'ALLOW', task: 1 } })
    expect(p.enabled).toBe(false)
    expect(p.sources.memory).toBe('allow')
    expect(p.sources.knowledge).toBe('deny')
    expect(p.sources.task).toBe('deny')
    expect(p.sources['life:health']).toBe('deny')
  })

  it('手写进规则文件的敏感档案和名单外的键被忽略', () => {
    const p = policy({ 'life:mind': 'allow', 'life:finance': 'ask', bogus: 'allow', memory: 'allow' })
    expect(Object.keys(p.sources).sort()).toEqual([...ALL].sort())
    expect(egressVerdict(p, 'life:mind')).toBe('deny')
    expect(egressVerdict(p, 'life:finance')).toBe('deny')
    expect(egressVerdict(p, 'bogus')).toBe('deny')
    expect(egressScope(p).searchable).toEqual(new Set(['memory']))
    expect(egressScope(p).requestable).toEqual([])
  })

  it('对象原型上的名字不是来源', () => {
    const p = policy({ memory: 'allow' })
    for (const s of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) expect(egressVerdict(p, s)).toBe('deny')
  })
})

describe('保存规则时的校验(严进)', () => {
  it('合法输入通过,没提到的来源补成拒绝', () => {
    const checked = checkEgressPolicyInput({ enabled: true, sources: { memory: 'allow', 'life:health': 'ask' } })
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.policy.sources.memory).toBe('allow')
    expect(checked.policy.sources['life:health']).toBe('ask')
    expect(checked.policy.sources.knowledge).toBe('deny')
    // 存下去的东西再读回来不变。
    expect(readEgressPolicy(JSON.parse(JSON.stringify(checked.policy)))).toEqual(checked.policy)
  })

  it('敏感档案设成任何档都拒绝保存,并说出是哪一本', () => {
    for (const verdict of ['allow', 'ask', 'deny']) {
      const mind = checkEgressPolicyInput({ enabled: true, sources: { 'life:mind': verdict } })
      expect(mind).toEqual({ ok: false, error: '心境与精力档案不能对外提供' })
      const finance = checkEgressPolicyInput({ enabled: true, sources: { 'life:finance': verdict } })
      expect(finance).toEqual({ ok: false, error: '财务档案不能对外提供' })
    }
  })

  it('名单外的来源、不认识的档位、形状不对都拒绝保存', () => {
    const bad: unknown[] = [
      null,
      [],
      { sources: {} },
      { enabled: 'true', sources: {} },
      { enabled: true },
      { enabled: true, sources: [] },
      { enabled: true, sources: { bogus: 'allow' } },
      { enabled: true, sources: { life: 'allow' } },
      { enabled: true, sources: { memory: 'yes' } },
      { enabled: true, sources: { memory: true } },
    ]
    for (const raw of bad) expect(checkEgressPolicyInput(raw).ok).toBe(false)
  })
})

describe('范围', () => {
  it('关着时一切都是拒绝,即使每一项都写着放行', () => {
    const p = policy(Object.fromEntries(ALL.map((s) => [s, 'allow'])), false)
    for (const s of ALL) expect(egressVerdict(p, s)).toBe('deny')
    expect(egressScope(p, new Set(ALL))).toEqual({ searchable: new Set(), requestable: [] })
  })

  it('放行的可搜;先问的没有窗口时只在可申请清单里;拒绝的两边都不出现', () => {
    const p = policy({ memory: 'allow', knowledge: 'ask', 'life:health': 'ask', task: 'deny' })
    const scope = egressScope(p)
    expect(scope.searchable).toEqual(new Set(['memory']))
    expect(scope.requestable).toEqual(['knowledge', 'life:health'])
  })

  it('窗口只对「先问」的来源起作用:开着就可搜,且不再列为可申请', () => {
    const p = policy({ memory: 'allow', knowledge: 'ask', 'life:health': 'ask', task: 'deny' })
    const scope = egressScope(p, new Set(['knowledge', 'task', 'life:mind', 'bogus']))
    expect(scope.searchable).toEqual(new Set(['memory', 'knowledge']))
    expect(scope.requestable).toEqual(['life:health'])
  })

  it('批准之后成员把它改成拒绝,窗口没到期也立刻失效', () => {
    const open = new Set(['life:health'])
    expect(egressScope(policy({ 'life:health': 'ask' }), open).searchable).toEqual(new Set(['life:health']))
    expect(egressScope(policy({ 'life:health': 'deny' }), open).searchable).toEqual(new Set())
  })
})

describe('过滤发生在召回之前', () => {
  // 每个节点的连边名额有上限,知识库文档在场时会挤走记忆之间的边。文本取自服务层实测到
  // 排序变化的那组数据(packages/host/tests/memory-egress-service.test.ts)。
  const memoryTexts = [
    '咖啡机出水慢,上次是滤网堵了',
    '店里的租金每月八千',
    '咖啡机出水慢:换过一次水泵',
    '咖啡机出水慢:除垢后好了两周',
    '咖啡机出水慢:师傅说要换密封圈',
  ]
  const nodes: MemoryNet['nodes'] = [
    ...memoryTexts.map((text, i) => ({ id: `memory:m${i}`, store: 'memory' as const, text, ts: 1_800_000_000_000 + i, salience: 3 })),
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({
      id: `knowledge:coffee-${i}.md`,
      store: 'knowledge' as const,
      text: `# 咖啡机出水慢 排查 ${i}\n\n咖啡机出水慢,滤网 水垢 都要查。`,
      salience: 3,
    })),
    { id: 'knowledge:rent.md', store: 'knowledge' as const, text: '# 租约\n\n租金按季度付。', salience: 3 },
    { id: 'task:t1', store: 'task' as const, text: '修咖啡机出水慢\n买除垢剂\n清滤网', ts: 1_800_000_000_100, salience: 3 },
  ]
  const net: MemoryNet = { nodes, edges: deriveEdges(nodes) }

  it('得到的网与一开始就没有那些店时建出来的一样', () => {
    const scope = new Set(['memory', 'task'])
    const kept = nodes.filter((n) => scope.has(n.store))
    const scoped = scopeMemoryNet(net, scope)
    expect(scoped.nodes).toEqual(kept)
    expect(scoped.edges).toEqual(deriveEdges(kept))
    const ids = new Set(kept.map((n) => n.id))
    expect(scoped.edges.every((e) => ids.has(e.from) && ids.has(e.to))).toBe(true)
    // 夹具自检:只摘节点、留下两端都还在的边,得到的是另一张网——这就是「被拒绝的来源仍然
    // 影响排序」的那条路,所以上面的相等不是白相等。
    const naive = net.edges.filter((e) => ids.has(e.from) && ids.has(e.to))
    expect(naive).not.toEqual(deriveEdges(kept))
    // 原来的网没被改动(它是缓存,别的调用还要用)。
    expect(net.nodes).toHaveLength(15)
  })

  it('没有节点被滤掉时原样返回', () => {
    expect(scopeMemoryNet(net, new Set(['memory', 'knowledge', 'task', 'dossier']))).toBe(net)
  })

  it('范围为空时网也是空的', () => {
    expect(scopeMemoryNet(net, new Set())).toEqual({ nodes: [], edges: [] })
  })

  it('生活档案按本过滤;笼统的 life 不放行任何一本', () => {
    const nodes: LifeSearchNode[] = [
      { id: 'life:health/goals/g1', store: 'life', domain: 'health', text: 'h', salience: 3 },
      { id: 'life:career.project/p1', store: 'life', domain: 'career', text: 'c', salience: 3 },
      { id: 'life:decisions.decision/d1', store: 'life', domain: 'decisions', text: 'd', salience: 3 },
    ]
    expect(scopeLifeNodes(nodes, new Set(['life:career'])).map((n) => n.id)).toEqual(['life:career.project/p1'])
    expect(scopeLifeNodes(nodes, new Set(['life', 'memory']))).toEqual([])
    expect(scopeHasLife(new Set(['memory', 'life:health']))).toBe(true)
    expect(scopeHasLife(new Set(['memory', 'knowledge']))).toBe(false)
    expect([...scopeLifeDomains(new Set(['memory', 'life:health', 'life:career']))].sort()).toEqual(['career', 'health'])
    expect(scopeLifeDomains(new Set(['life', 'memory'])).size).toBe(0)
  })

  describe('「记忆」只交长期记忆里成员直接说的原话', () => {
    const entry = (over: Record<string, unknown>): MemoryEntry => ({ id: 'm1', ts: 1, kind: 'semantic', text: '对花生过敏', ...over }) as MemoryEntry
    const quote = (start: number, end: number, sourceId = 's1') => ({ sourceId, speaker: 'user', start, end, direct: true })
    const older = (start: number, end: number, sourceId = 's0') => ({ sourceId, speaker: 'user', start, end })
    const evidence = (...sources: unknown[]) => ({ evidence: { v: 1, sources } })

    it('整条都是直接说的:原样给', () => {
      const one = entry({ meta: { ...evidence(quote(0, 5)), importance: 4 } })
      expect(egressMemoryEntry(one)).toEqual(one)
      // 几段原话按换行拼成的一条。
      const two = entry({ text: '对花生过敏\n住在河边', meta: evidence(quote(0, 5), quote(6, 10, 's2')) })
      expect(egressMemoryEntry(two)).toEqual(two)
    })

    it('没有「直接说的」标记的句子不给:可能是阿同转派时自己写的', () => {
      expect(egressMemoryEntry(entry({ meta: evidence(older(0, 5)) }))).toBeNull()
      for (const direct of [false, 'true', 1]) {
        expect(egressMemoryEntry(entry({ meta: evidence({ ...older(0, 5), direct }) }))).toBeNull()
      }
    })

    it('新旧混在一条里:只交新的那几句,证据位置跟着新正文走', () => {
      const text = '存款 43210 元\n对花生过敏\n负债 98765 元\n住在河边'
      const at = (t: string) => [text.indexOf(t), text.indexOf(t) + t.length] as const
      const mixed = entry({
        text,
        meta: { ...evidence(older(...at('存款 43210 元'), 'a'), quote(...at('对花生过敏'), 'b'), older(...at('负债 98765 元'), 'c'), quote(...at('住在河边'), 'd')), importance: 4 },
      })
      const shared = egressMemoryEntry(mixed)!
      expect(shared).toMatchObject({ id: 'm1', ts: 1, kind: 'semantic', text: '对花生过敏\n住在河边', meta: { importance: 4 } })
      expect(evidenceSources(shared).map((s) => [s.sourceId, s.text])).toEqual([['b', '对花生过敏'], ['d', '住在河边']])
      expect(JSON.stringify(shared)).not.toMatch(/43210|98765/)
    })

    it('旧整理条目、封装读不懂、正文对不上:整条不给', () => {
      // 没有封装:正文可能是模型的摘要,也可能拼着阿同的回复。
      expect(egressMemoryEntry(entry({}))).toBeNull()
      expect(egressMemoryEntry(entry({ meta: { tier: 'fact' } }))).toBeNull()
      // 封装读不懂、或说话人不是成员。
      expect(egressMemoryEntry(entry({ meta: { evidence: { v: 2 } } }))).toBeNull()
      expect(egressMemoryEntry(entry({ meta: evidence({ ...quote(0, 5), speaker: 'assistant' }) }))).toBeNull()
      // 正文里有封装没认领的字(比如后面跟着阿同的回复)。
      expect(egressMemoryEntry(entry({ text: '对花生过敏\n阿同:记住了', meta: evidence(quote(0, 5)) }))).toBeNull()
      // 逐轮捕获的形状(`userSpan`)只说明其中一段是原话,换成 semantic 也不给。
      const userSpan = { v: 1, start: 0, end: 5, direct: true }
      expect(egressMemoryEntry(entry({ text: '对花生过敏\n阿同:记住了', meta: { userSpan } }))).toBeNull()
      expect(egressMemoryEntry(entry({ meta: { userSpan } }))).toBeNull()
    })

    it('逐轮对话、按时间的记录、以后多出来的种类:带着完整的封装也不给', () => {
      expect(egressMemoryEntry(entry({ kind: 'episodic', meta: evidence(quote(0, 5)) }))).toBeNull()
      expect(egressMemoryEntry(entry({ kind: 'working', meta: evidence(quote(0, 5)) }))).toBeNull()
      expect(egressMemoryEntry(entry({ meta: { ...evidence(quote(0, 5)), turn: true } }))).toBeNull()
    })
  })
})
