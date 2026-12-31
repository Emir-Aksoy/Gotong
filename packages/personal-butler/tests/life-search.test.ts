/**
 * life-search.test.ts — 生活档案的搜索面。
 *
 * 承重点:
 *   - 敏感档案(心境、财务)整本不列举;工具层还有第二道闸,交来敏感节点也不搜不读。
 *   - 档案单独召回,再按覆盖率并进别的店的结果:别的店的命中相对顺序不变、第一条不变;
 *     档案条目不比下一条网内命中更不相关时才排到它前面,弱匹配挤不掉强匹配。
 *   - 只列带文字的当前有效记录:纯数值的不列;被取代、撤回的不列;状态型流水按键只留最新;
 *     测量日志只列额外写了说明的。搜索文本不带字段标签。
 *   - 待确认提议不列;推断和导入的记录在展示文本里标出来。
 *   - 没有登记表 ⇒ 空,搜索结果与接入前一样。
 *   - 接进 search_memory / read_memory 后,命中带 `dossier`,内容一改旧版本号就失效。
 *   - 档案文件读不出来 ⇒ 列举抛错,search_memory 带 `unavailable: ["life"]`,不是悄悄少一面。
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  enumerateLifeSearchNodes,
  rankLifeSearchNodes,
  LIFE_SEARCH_HITS,
  LIFE_SEARCH_MAX_RECORDS_PER_STREAM,
  type LifeSearchNode,
} from '../src/life-search.js'
import { openLifeArchive, type LifeArchive } from '../src/life-store.js'
import { MemoryAccessToolset } from '../src/memory-access.js'
import { memoryNodeRevision, type MemoryNet } from '../src/memory-net.js'

let parent: string
let archive: LifeArchive
const NOW = Date.UTC(2026, 9, 20, 2, 0) // MYT 10-20 10:00
const user = { kind: 'user' } as const

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'gotong-life-search-'))
  archive = openLifeArchive({ dir: join(parent, 'life'), timeZone: 'Asia/Kuala_Lumpur', now: () => NOW })
})

afterEach(() => {
  rmSync(parent, { recursive: true, force: true })
})

type Hit = { id: string; store: string; dossier?: string; revision: string; excerpt: string }
const textOf = (r: { content: readonly unknown[] }) => (r.content[0] as { text: string }).text
const ids = (nodes: readonly { id: string }[]) => nodes.map((n) => n.id)
const emptyNet: MemoryNet = { nodes: [], edges: [] }
const search = async (tool: MemoryAccessToolset, args: Record<string, unknown>): Promise<{ hits: Hit[]; more: boolean; unavailable?: string[] }> =>
  JSON.parse(textOf(await tool.callTool('search_memory', args)))

describe('enumerateLifeSearchNodes', () => {
  it('没有登记表时什么都不列', async () => {
    expect(await enumerateLifeSearchNodes(archive)).toEqual([])
  })

  it('敏感档案整本跳过:条目和流水都不出现', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'mind.mood', fields: { mood: 2, note: '和合伙人吵架了' }, source: user })
    await archive.appendRecord({
      stream: 'finance.tx',
      fields: { direction: '支出', amount: 300, category: '餐饮', note: '请客户吃饭' },
      source: user,
    })
    for (const domain of ['mind', 'finance']) {
      await archive.updateDossier(domain, 0, (d, nextId) => ({
        dossier: {
          ...d,
          statusNote: { text: '敏感现状', at: '2026-10-20T02:00:00.000Z' },
          insights: [{ id: nextId('i'), text: '敏感洞察', evidence: '10-01~10-20', confidence: '中', at: '2026-10-20T02:00:00.000Z' }],
        },
        log: 'seed',
      }))
    }
    await archive.appendRecord({ stream: 'career.project', fields: { name: '开第二家店', status: '进行' }, source: user })

    const nodes = await enumerateLifeSearchNodes(archive)
    expect(nodes.map((n) => n.domain)).toEqual(['career'])
    const all = nodes.map((n) => `${n.id} ${n.text} ${n.evidenceText ?? ''}`).join('\n')
    for (const leak of ['mind', 'finance', '吵架', '请客户', '敏感']) expect(all).not.toContain(leak)
  })

  it('给了 only 就只读那几本:不在里面的档案连文件都不打开', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'health.condition', fields: { kind: '伤病', detail: '右膝疼' }, source: user })
    await archive.appendRecord({ stream: 'career.project', fields: { name: '开第二家店', status: '进行' }, source: user })
    const opened: string[] = []
    const spy = {
      readRegistry: () => archive.readRegistry(),
      snapshot: (domain: string) => {
        opened.push(domain)
        return archive.snapshot(domain)
      },
    } as Pick<typeof archive, 'readRegistry' | 'snapshot'>

    expect((await enumerateLifeSearchNodes(spy, new Set(['health']))).map((n) => n.domain)).toEqual(['health'])
    expect(opened).toEqual(['health'])
    // only 不能把敏感档案放出来。
    opened.length = 0
    expect(await enumerateLifeSearchNodes(spy, new Set(['mind', 'finance']))).toEqual([])
    expect(opened).toEqual([])
    // 不给 only 时与原来一样:非敏感的全读。
    expect(new Set((await enumerateLifeSearchNodes(spy)).map((n) => n.domain))).toEqual(new Set(['health', 'career']))
    expect(opened.length).toBeGreaterThanOrEqual(2)
  })

  it('档案分区:现状、目标、洞察、待澄清、规程补充都列,待确认提议不列', async () => {
    await archive.ensureRegistry()
    await archive.updateDossier('health', 0, (d, nextId) => ({
      dossier: {
        ...d,
        statusNote: { text: '体重平台期', at: '2026-10-20T02:00:00.000Z' },
        goals: [{ id: nextId('g'), text: '体重降到 65kg', due: '2026-12-31', confirmedAt: '2026-10-19T01:00:00.000Z', quote: '我要减到65' }],
        insights: [{ id: nextId('i'), text: '周末吃得多', evidence: '10-01~10-20', confidence: '中', at: '2026-10-20T02:00:00.000Z' }],
        openQuestions: [{ id: nextId('q'), text: '09-06 的读数是否异常', at: '2026-10-20T02:00:00.000Z' }],
        protocolAdditions: [{ id: nextId('p'), text: '晨起空腹称重', confirmedAt: '2026-10-19T01:00:00.000Z', quote: '以后都早上空腹称' }],
        proposals: [{ id: nextId('pr'), kind: 'goal', text: '每周跑步三次', at: '2026-10-20T02:00:00.000Z', by: 'atong' }],
      },
      log: 'seed',
    }))

    const nodes = await enumerateLifeSearchNodes(archive)
    expect(ids(nodes)).toEqual([
      'life:health/status_note',
      'life:health/goals/g1',
      'life:health/insights/i2',
      'life:health/open_questions/q3',
      'life:health/protocol/p4',
    ])
    const goal = nodes.find((n) => n.id === 'life:health/goals/g1')!
    expect(goal.text).toBe('【健康·目标】体重降到 65kg(截止 2026-12-31)')
    expect(goal.evidenceText).toContain('成员原话:「我要减到65」')
    expect(goal.ts).toBe(Date.parse('2026-10-19T01:00:00.000Z'))
    expect(nodes.map((n) => `${n.text}${n.evidenceText ?? ''}`).join('\n')).not.toContain('每周跑步三次')
  })

  it('流水:只列带文字的当前有效记录;搜索文本只有值,标签留给展示文本', async () => {
    await archive.ensureRegistry()
    // 纯数值:不列。
    await archive.appendRecord({ stream: 'health.weight', fields: { kg: 72.4 }, source: user })
    await archive.appendRecord({ stream: 'health.sleep', fields: { hours: 7.5 }, source: user })
    // 测量日志:必填的训练项目只是分类,不算;额外写了说明的才列。
    await archive.appendRecord({ stream: 'health.workout', fields: { type: '跑步', minutes: 30 }, source: user })
    await archive.appendRecord({ stream: 'health.workout', fields: { type: '游泳', minutes: 40, note: '右肩有点紧' }, source: user })
    // 叙述型的事件记录:必填文字就是内容。被取代的旧记录不列,新的列。
    const { record: old } = await archive.appendRecord({ stream: 'health.condition', fields: { kind: '伤病', detail: '右膝疼' }, source: user })
    await archive.appendRecord({ stream: 'health.condition', fields: { kind: '伤病', detail: '左膝跑后酸痛' }, supersedes: old.id, source: user })
    // 撤回:不列。
    const { record: gone } = await archive.appendRecord({ stream: 'health.condition', fields: { kind: '不适', detail: '头晕' }, source: user })
    await archive.appendRecord({ stream: 'health.condition', supersedes: gone.id, retract: true, source: user })
    // 状态型流水:同键只留最新。
    await archive.appendRecord({ stream: 'career.project', at: '2026-10-19', fields: { name: '开第二家店', status: '进行' }, source: user })
    await archive.appendRecord({ stream: 'career.project', fields: { name: '开第二家店', status: '搁置', resumeWhen: '租金谈下来' }, source: user })

    const nodes = await enumerateLifeSearchNodes(archive)
    expect(nodes).toHaveLength(3)
    const everything = nodes.map((n) => `${n.text}\n${n.evidenceText ?? ''}`).join('\n')
    expect(everything).not.toMatch(/72\.4|7\.5|跑步|右膝|头晕/)
    // 搜索文本里没有任何字段标签、数值或日期。
    expect(nodes.map((n) => n.text).join('\n')).not.toMatch(/[:;]|\d/)

    const knee = nodes.find((n) => n.text.includes('左膝'))!
    expect(knee.text).toBe('【健康·伤病与体检】伤病 左膝跑后酸痛')
    expect(knee.evidenceText).toMatch(/^【健康·伤病与体检】2026-10-20 \d\d:\d\d 类别:伤病;情况:左膝跑后酸痛$/)
    expect(knee.at).toMatch(/^2026-10-20 \d\d:\d\d$/)

    const swim = nodes.find((n) => n.text.includes('游泳'))!
    expect(swim.text).toBe('【健康·训练】游泳 右肩有点紧')
    expect(swim.evidenceText).toContain('时长:40分钟')
    expect(swim.evidenceText).toContain('备注:右肩有点紧')

    const project = nodes.find((n) => n.text.includes('开第二家店'))!
    expect(project.text).toContain('搁置')
    expect(project.text).toContain('租金谈下来')
    expect(project.text).not.toContain('进行')
    expect(project.evidenceText).toContain('状态:搁置')
    expect(project.evidenceText).toContain('恢复条件:租金谈下来')
    expect(nodes.every((n) => /^life:[a-z]+\.[a-z]+\/.+/.test(n.id))).toBe(true)
  })

  it('推断和导入的记录在展示文本里标出来,成员亲口说的不标', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'health.condition', fields: { kind: '不适', detail: '成员说的头疼' }, source: user })
    await archive.appendRecord({ stream: 'health.condition', fields: { kind: '不适', detail: '可能是咖啡过量' }, source: { kind: 'inferred' } })
    await archive.appendRecord({ stream: 'health.condition', fields: { kind: '体检', detail: '旧档案里的体检' }, source: { kind: 'import' } })
    const nodes = await enumerateLifeSearchNodes(archive)
    const evidenceOf = (word: string) => nodes.find((n) => n.text.includes(word))!.evidenceText!
    expect(evidenceOf('头疼')).not.toContain('来源:')
    expect(evidenceOf('咖啡')).toContain('来源:阿同推断')
    expect(evidenceOf('旧档案')).toContain('来源:迁移导入')
    // 标注不进搜索文本:搜「推断」不该命中它。
    expect(nodes.map((n) => n.text).join('\n')).not.toMatch(/推断|导入/)
  })

  it('每条流水只取最新的一段,列举有界', async () => {
    await archive.ensureRegistry()
    const extra = 3
    for (let i = 0; i < LIFE_SEARCH_MAX_RECORDS_PER_STREAM + extra; i++) {
      await archive.appendRecord({
        stream: 'health.condition',
        at: `2025-01-01 ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
        fields: { kind: '其他', detail: `第${i}条` },
        source: user,
      })
    }
    const texts = (await enumerateLifeSearchNodes(archive)).map((n) => n.text)
    expect(texts).toHaveLength(LIFE_SEARCH_MAX_RECORDS_PER_STREAM)
    expect(texts.some((t) => t.endsWith(` 第${extra - 1}条`))).toBe(false)
    expect(texts.some((t) => t.endsWith(` 第${extra}条`))).toBe(true)
    expect(texts.at(-1)).toMatch(new RegExp(` 第${LIFE_SEARCH_MAX_RECORDS_PER_STREAM + extra - 1}条$`))
  })
})

describe('search_memory / read_memory 接上档案面', () => {
  const life = () => enumerateLifeSearchNodes(archive)

  it('命中带 dossier,能读原文;内容改了旧版本号失效', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'decisions.decision', fields: { question: '要不要再开一家店', status: '考虑中', options: '开:租金高;不开:错过旺季' }, source: user })
    const tool = new MemoryAccessToolset({ net: async () => emptyNet, life })

    const found = await search(tool, { query: '再开一家店' })
    expect(found.unavailable).toBeUndefined()
    const hit = found.hits[0]!
    expect(hit).toMatchObject({ store: 'life', dossier: 'decisions' })
    expect(hit.id).toMatch(/^life:decisions\.decision\//)

    const read = JSON.parse(textOf(await tool.callTool('read_memory', { id: hit.id, revision: hit.revision })))
    expect(read.excerpt).toContain('选项与代价:开:租金高;不开:错过旺季')
    expect(read.evidenceKind).toBe('life-dossier-entry')

    // 同一个问题记了新状态:状态型流水换成新记录,旧 id 不再有效。
    await archive.appendRecord({ stream: 'decisions.decision', fields: { question: '要不要再开一家店', status: '已决定', options: '开:租金高;不开:错过旺季', choice: '不开' }, source: user })
    expect((await tool.callTool('read_memory', { id: hit.id, revision: hit.revision })).isError).toBe(true)
  })

  it('长条目分页读;同一任务里重复读同一段不再给', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'decisions.decision', fields: { question: '要不要搬去槟城', status: '考虑中', options: '选'.repeat(600) }, source: user })
    const tool = new MemoryAccessToolset({ net: async () => emptyNet, life })
    await tool.runForTask({ id: 'task', from: 'u' }, async () => {
      const hit = (await search(tool, { query: '搬去槟城' })).hits[0]!
      const first = JSON.parse(textOf(await tool.callTool('read_memory', { id: hit.id, revision: hit.revision })))
      expect(first.nextOffset).toBeGreaterThan(0)
      expect(textOf(await tool.callTool('read_memory', { id: hit.id, revision: hit.revision }))).toContain('already returned')
      const second = JSON.parse(textOf(await tool.callTool('read_memory', { id: hit.id, revision: hit.revision, offset: first.nextOffset })))
      expect(second.offset).toBe(first.nextOffset)
      expect(second.nextOffset).toBeNull()
      expect((first.excerpt + second.excerpt).match(/选/g)).toHaveLength(600 + 1) // 600 个正文字 + 标签「选项与代价」里的一个
    })
  })

  it('stores 限定:只要 life 时只出档案;不要 life 时不读档案', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'career.project', fields: { name: '咖啡店二店', status: '进行' }, source: user })
    const net: MemoryNet = { nodes: [{ id: 'knowledge:coffee.md', store: 'knowledge', text: '咖啡店二店选址笔记', salience: 3 }], edges: [] }
    let reads = 0
    const tool = new MemoryAccessToolset({ net: async () => net, life: async () => { reads++; return life() } })

    const both = (await search(tool, { query: '咖啡店二店' })).hits
    // 交错合并,网的在前。
    expect(both.map((h) => h.store)).toEqual(['knowledge', 'life'])
    expect(both[0]!.dossier).toBeUndefined()
    expect(both[1]!.dossier).toBe('career')

    expect((await search(tool, { query: '咖啡店二店', stores: ['life'] })).hits.map((h) => h.store)).toEqual(['life'])

    reads = 0
    expect((await search(tool, { query: '咖啡店二店', stores: ['knowledge'] })).hits.map((h) => h.store)).toEqual(['knowledge'])
    expect(reads).toBe(0)
  })

  it('stores 传错类型不会放宽范围', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'career.project', fields: { name: '咖啡店二店', status: '进行' }, source: user })
    await archive.appendRecord({ stream: 'mind.mood', fields: { mood: 2, note: '咖啡店二店的事很烦' }, source: user })
    const net: MemoryNet = { nodes: [{ id: 'knowledge:coffee.md', store: 'knowledge', text: '咖啡店二店选址笔记', salience: 3 }], edges: [] }
    const tool = new MemoryAccessToolset({ net: async () => net, life })
    // 不是数组、空数组 = 没限定。
    for (const stores of ['life', []]) {
      expect((await search(tool, { query: '咖啡店二店', stores })).hits.map((h) => h.store)).toEqual(['knowledge', 'life'])
    }
    // 不认识的店名(含敏感档案的 id)什么都搜不到。
    for (const stores of [[1, null], ['mind'], ['finance']]) {
      expect((await search(tool, { query: '咖啡店二店', stores })).hits).toEqual([])
    }
  })

  // 评审实测(2026-12-29):档案节点和别的店混在一起选种子时,8 条「膝盖疼」的伤病记录
  // 让原本命中的记忆和知识库都消失了,而且 more:false。
  it('叙述型记录再多,别的店的命中一条不少、相对顺序不变', async () => {
    await archive.ensureRegistry()
    for (let i = 0; i < 8; i++) {
      await archive.appendRecord({ stream: 'health.condition', at: `2026-10-${String(i + 1).padStart(2, '0')}`, fields: { kind: '不适', detail: '膝盖疼' }, source: user })
    }
    for (let i = 0; i < 8; i++) {
      await archive.appendRecord({ stream: 'career.project', fields: { name: `项目${i}`, status: '进行', next: '下一步待定' }, source: user })
    }
    const net: MemoryNet = {
      nodes: [
        { id: 'memory:m1', store: 'memory', text: '医生说我膝盖疼的时候不要深蹲', salience: 3 },
        { id: 'knowledge:knee.md', store: 'knowledge', text: '膝盖疼的康复动作整理', salience: 3 },
        { id: 'task:tn-1', store: 'task', text: '整理各个项目状态\n列出项目下一步', salience: 3 },
        { id: 'memory:m2', store: 'memory', text: '成员每周一看一遍项目状态', salience: 3 },
      ],
      edges: [],
    }
    const withLife = new MemoryAccessToolset({ net: async () => net, life })
    const withoutLife = new MemoryAccessToolset({ net: async () => net })
    for (const query of ['膝盖疼', '膝盖疼怎么办', '项目状态', '项目下一步']) {
      const before = ids((await search(withoutLife, { query })).hits)
      const after = (await search(withLife, { query })).hits
      expect(before.length).toBeGreaterThan(0)
      expect(ids(after.filter((h) => h.store !== 'life'))).toEqual(before)
      expect(after[0]!.id).toBe(before[0])
      const lifeHits = after.filter((h) => h.store === 'life')
      expect(lifeHits.length).toBeGreaterThan(0)
      expect(lifeHits.length).toBeLessThanOrEqual(LIFE_SEARCH_HITS)
    }
    // 一样相关时档案排进来:「膝盖疼」整句都在伤病记录里,不比第二条网内命中差。
    const sides = async (query: string) => (await search(withLife, { query })).hits.map((h) => (h.store === 'life' ? 'life' : 'net')).slice(0, 3)
    expect(await sides('膝盖疼')).toEqual(['net', 'life', 'net'])
    // 不如网内命中相关时排在后面:项目记录只沾到「项目」两个字。
    expect(await sides('项目状态')).toEqual(['net', 'net', 'life'])
  })

  // 评审实测(2026-12-29):无条件交错时,档案里只沾到「怎么办」的三个无关项目占掉了半页——
  // 短正文下网内 6 条变 3 条,长正文(先碰到字节上限)下 4 条变 2 条。
  it('档案的弱匹配挤不掉网内的强匹配', async () => {
    await archive.ensureRegistry()
    for (const name of ['客户退款怎么办', '供应商涨价怎么办', '员工离职怎么办']) {
      await archive.appendRecord({ stream: 'career.project', fields: { name, status: '进行' }, source: user })
    }
    const netOf = (filler: string): MemoryNet => ({
      nodes: [0, 1, 2, 3, 4, 5].map((i) => ({
        id: `${i < 3 ? 'memory' : 'knowledge'}:coffee-${i}`,
        store: i < 3 ? 'memory' : 'knowledge',
        text: `咖啡机出水慢,第 ${i} 条排查记录${filler}`,
        salience: 3,
      })),
      edges: [],
    })
    for (const [filler, expected] of [['', 6], ['。先检查滤网和水垢'.repeat(12), 4]] as const) {
      const net = netOf(filler)
      const query = '咖啡机出水慢怎么办'
      const before = ids((await search(new MemoryAccessToolset({ net: async () => net }), { query })).hits)
      const after = await search(new MemoryAccessToolset({ net: async () => net, life }), { query })
      expect(before).toHaveLength(expected)
      expect(ids(after.hits)).toEqual(before)
      // 档案确实有东西沾边,只是排在后面没排进这一页——如实说还有更多。
      expect(after.more).toBe(true)
    }
    // 只搜档案时它们照样搜得到:不是被过滤了,是让了位。
    const tool = new MemoryAccessToolset({ net: async () => netOf(''), life })
    expect((await search(tool, { query: '咖啡机出水慢怎么办', stores: ['life'] })).hits).toHaveLength(3)
  })

  // 评审实测(2026-12-29):只和「下一条」网内命中比时,网内排在中间的一条弱命中(很重要、
  // 但只沾到「出水」的记忆)成了缺口,无关项目从那里插进去,把末尾讲咖啡机的那条推出了页面。
  it('网内中间夹着弱命中时,档案的弱匹配也插不进去', async () => {
    await archive.ensureRegistry()
    for (const name of ['客户退款怎么办', '供应商涨价怎么办', '员工离职怎么办']) {
      await archive.appendRecord({ stream: 'career.project', fields: { name, status: '进行' }, source: user })
    }
    const net: MemoryNet = {
      nodes: [
        { id: 'memory:a', store: 'memory', text: '咖啡机出水慢,滤网堵了', salience: 5 },
        { id: 'memory:b', store: 'memory', text: '热水器出水正常', salience: 5 },
        { id: 'knowledge:c', store: 'knowledge', text: '咖啡机出水慢的排查步骤', salience: 3 },
        { id: 'knowledge:d', store: 'knowledge', text: '咖啡机出水慢多半是水垢', salience: 3 },
        { id: 'task:e', store: 'task', text: '修咖啡机出水慢', salience: 1 },
        { id: 'task:f', store: 'task', text: '买咖啡机出水慢用的除垢剂', salience: 1 },
      ],
      edges: [],
    }
    const query = '咖啡机出水慢怎么办'
    const before = ids((await search(new MemoryAccessToolset({ net: async () => net }), { query })).hits)
    expect(before).toHaveLength(6)
    // 夹具自检:弱的那条确实不在末尾,后面还有更相关的——否则这条用例什么都没测到。
    expect(before.indexOf('memory:b')).toBeLessThan(5)
    const after = await search(new MemoryAccessToolset({ net: async () => net, life }), { query })
    expect(ids(after.hits)).toEqual(before)
    expect(after.more).toBe(true)
  })

  it('同分时分区条目按记录时间参与新旧比较,不会输给带日期的旧流水', async () => {
    const same = { store: 'life', domain: 'health', salience: 3, text: '膝盖疼' } as const
    const nodes: LifeSearchNode[] = [
      { ...same, id: 'life:health.condition/r1', at: '2020-01-01' },
      { ...same, id: 'life:health.condition/r2', at: '2020-01-02 08:00' },
      { ...same, id: 'life:health.condition/r3', at: '2020-01-03' },
      { ...same, id: 'life:health/insights/i1', ts: Date.parse('2026-12-29T03:00:00.000Z') },
      { ...same, id: 'life:health/open_questions/q1' },
    ]
    expect(ids(await rankLifeSearchNodes('膝盖疼', nodes))).toEqual([
      'life:health/insights/i1',
      'life:health.condition/r3',
      'life:health.condition/r2',
    ])
  })

  it('内容相同的记录取最新的几条,新的在前', async () => {
    await archive.ensureRegistry()
    for (const day of ['03', '11', '07', '01', '09']) {
      await archive.appendRecord({ stream: 'health.condition', at: `2026-10-${day}`, fields: { kind: '不适', detail: '膝盖疼' }, source: user })
    }
    const tool = new MemoryAccessToolset({ net: async () => emptyNet, life })
    const hits = (await search(tool, { query: '膝盖疼', stores: ['life'] })).hits
    expect(hits.map((h) => h.excerpt.match(/2026-10-\d\d/)![0])).toEqual(['2026-10-11', '2026-10-09', '2026-10-07'])
  })

  // 2026-12-29 实测:每条训练都列时,60 条「跑步」把同一本里的洞察挤出了档案自己的名额。
  it('一长串训练记录不把同一本里的洞察挤出搜索结果', async () => {
    await archive.ensureRegistry()
    await archive.updateDossier('health', 0, (d, nextId) => ({
      dossier: {
        ...d,
        goals: [{ id: nextId('g'), text: '每周跑步三次', confirmedAt: '2026-10-19T01:00:00.000Z', quote: '我要每周跑三次' }],
        insights: [{ id: nextId('i'), text: '跑步后第二天睡眠更好', evidence: '09-01~10-20', confidence: '中', at: '2026-10-20T02:00:00.000Z' }],
      },
      log: 'seed',
    }))
    for (let i = 0; i < 60; i++) {
      await archive.appendRecord({
        stream: 'health.workout',
        at: `2026-0${1 + Math.floor(i / 28)}-${String((i % 28) + 1).padStart(2, '0')}`,
        fields: { type: '跑步', minutes: 30 + (i % 5) },
        source: user,
      })
    }
    const net: MemoryNet = {
      nodes: [
        { id: 'knowledge:running.md', store: 'knowledge', text: '跑步配速表和恢复建议', salience: 3 },
        { id: 'memory:m1', store: 'memory', text: '成员说膝盖不好,跑步要控制量', salience: 3 },
      ],
      edges: [],
    }
    const tool = new MemoryAccessToolset({ net: async () => net, life })
    const hits = ids((await search(tool, { query: '跑步' })).hits)
    expect(new Set(hits)).toEqual(new Set(['life:health/goals/g1', 'life:health/insights/i2', 'knowledge:running.md', 'memory:m1']))
  })

  it('敏感档案搜不到;工具层第二道闸:交来敏感或不认识领域的节点也不搜不读', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'mind.mood', fields: { mood: 2, note: '很低落' }, source: user })
    const real = new MemoryAccessToolset({ net: async () => emptyNet, life })
    expect((await search(real, { query: '低落' })).hits).toEqual([])

    // 假设列举方出了错,把心境节点和一个不认识领域的节点交了上来。
    const rogue: LifeSearchNode[] = [
      { id: 'life:mind.mood/x1', store: 'life', domain: 'mind', text: '【心境与精力·心境】很低落', salience: 3 },
      { id: 'life:secret/x2', store: 'life', domain: 'secret', text: '很低落的另一条', salience: 3 },
      // 自称 career,id 却是心境的:领域和 id 对不上也不放行。
      { id: 'life:mind.mood/x4', store: 'life', domain: 'career', text: '低落的心境记录', salience: 3 },
      { id: 'life:career.project/x3', store: 'life', domain: 'career', text: '【事业·项目】低落期也要推进的项目', salience: 3 },
    ]
    const tool = new MemoryAccessToolset({ net: async () => emptyNet, life: async () => rogue })
    expect(ids((await search(tool, { query: '低落' })).hits)).toEqual(['life:career.project/x3'])
    // 用真实版本号去读,排除「只是版本号不对」这个原因。
    for (const node of rogue.slice(0, 3)) {
      const out = await tool.callTool('read_memory', { id: node.id, revision: memoryNodeRevision(node) })
      expect(out.isError).toBe(true)
      expect(textOf(out)).not.toContain('低落')
    }
    const ok = await tool.callTool('read_memory', { id: rogue[3]!.id, revision: memoryNodeRevision(rogue[3]!) })
    expect(ok.isError).toBeUndefined()
  })

  it('档案面读失败:别的店照常返回,并说明 life 没搜到', async () => {
    const net: MemoryNet = { nodes: [{ id: 'knowledge:coffee.md', store: 'knowledge', text: 'coffee recipe', salience: 3 }], edges: [] }
    const tool = new MemoryAccessToolset({ net: async () => net, life: async () => { throw new Error('disk') } })
    const out = await search(tool, { query: 'coffee' })
    expect(ids(out.hits)).toEqual(['knowledge:coffee.md'])
    expect(out.unavailable).toEqual(['life'])
    // 没要 life 就没有这一面的失败可言。
    expect((await search(tool, { query: 'coffee', stores: ['knowledge'] })).unavailable).toBeUndefined()
  })

  // 评审实测(2026-12-29):把 project.jsonl 设为不可读,搜索返回 hits: [] 且没有 unavailable——
  // 存储层把读错误吞成了空流水,列举方根本没机会抛。下面三条用真实档案目录守住这条路。
  describe('真实档案文件读不出来', () => {
    const net: MemoryNet = { nodes: [{ id: 'knowledge:shop.md', store: 'knowledge', text: '咖啡店二店 选址笔记', salience: 3 }], edges: [] }
    const seed = async () => {
      await archive.ensureRegistry()
      await archive.appendRecord({ stream: 'career.project', fields: { name: '咖啡店二店', status: '进行' }, source: user })
      const tool = new MemoryAccessToolset({ net: async () => net, life })
      const before = await search(tool, { query: '咖啡店二店' })
      // 夹具自检:坏掉之前档案确实搜得到,否则后面的「没搜到」什么都说明不了。
      expect(before.hits.map((h) => h.store)).toEqual(['knowledge', 'life'])
      expect(before.unavailable).toBeUndefined()
      return { tool, lifeHit: before.hits[1]! }
    }
    /** 把文件换成同名目录:读它得到 EISDIR——文件在、但读不出来,任何平台任何用户都一样。 */
    const blockWithDir = (...rel: string[]) => {
      const p = join(parent, 'life', ...rel)
      rmSync(p, { recursive: true, force: true })
      mkdirSync(p, { recursive: true })
    }
    const expectUnavailable = async (tool: MemoryAccessToolset) => {
      await expect(enumerateLifeSearchNodes(archive)).rejects.toMatchObject({ name: 'ButlerError', code: 'life_unreadable' })
      const out = await search(tool, { query: '咖啡店二店' })
      expect(ids(out.hits)).toEqual(['knowledge:shop.md']) // 别的店照常
      expect(out.unavailable).toEqual(['life'])
      // 只搜档案时空结果也带着这句:不会读成「档案里没有」。
      const only = await search(tool, { query: '咖啡店二店', stores: ['life'] })
      expect(only.hits).toEqual([])
      expect(only.unavailable).toEqual(['life'])
    }

    it('流水读不出来:search_memory 带 unavailable,read_memory 说来源不可用', async () => {
      const { tool, lifeHit } = await seed()
      blockWithDir('career', 'project.jsonl')
      await expectUnavailable(tool)
      const read = await tool.callTool('read_memory', { id: lifeHit.id, revision: lifeHit.revision })
      expect(read.isError).toBe(true)
      expect(textOf(read)).toContain('unavailable')
    })

    it('登记表读不出来:是 unavailable,不是「没启用档案」的空结果', async () => {
      const { tool } = await seed()
      blockWithDir('registry.json')
      await expectUnavailable(tool)
    })

    it('别的档案的正文读不出来:整面不可用(不是只少那一本的条目)', async () => {
      const { tool } = await seed()
      blockWithDir('health', 'dossier.json')
      await expectUnavailable(tool)
    })

    // 敏感档案整本不列举,它的文件读不到不该让搜索面报不可用。
    it('敏感档案的文件读不出来:搜索面不受影响', async () => {
      const { tool } = await seed()
      blockWithDir('mind', 'mood.jsonl')
      blockWithDir('finance', 'dossier.json')
      const out = await search(tool, { query: '咖啡店二店' })
      expect(out.hits.map((h) => h.store)).toEqual(['knowledge', 'life'])
      expect(out.unavailable).toBeUndefined()
    })

    const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0
    it.skipIf(!canDenyRead)('chmod 000(评审实测的原始场景):带 unavailable;权限恢复后照常搜到', async () => {
      const { tool } = await seed()
      const file = join(parent, 'life', 'career', 'project.jsonl')
      chmodSync(file, 0o000)
      try {
        await expectUnavailable(tool)
      } finally {
        chmodSync(file, 0o600)
      }
      const after = await search(tool, { query: '咖啡店二店' })
      expect(after.hits.map((h) => h.store)).toEqual(['knowledge', 'life'])
      expect(after.unavailable).toBeUndefined()
    })
  })

  it('网不可用(访问屏障)时档案面也不放行', async () => {
    await archive.ensureRegistry()
    await archive.appendRecord({ stream: 'career.project', fields: { name: '咖啡店二店', status: '进行' }, source: user })
    const open = new MemoryAccessToolset({ net: async () => emptyNet, life })
    const hit = (await search(open, { query: '咖啡店二店' })).hits[0]!

    let reads = 0
    const barred = new MemoryAccessToolset({ net: async () => null, life: async () => { reads++; return life() } })
    expect((await barred.callTool('search_memory', { query: '咖啡店二店' })).isError).toBe(true)
    expect((await barred.callTool('read_memory', { id: hit.id, revision: hit.revision })).isError).toBe(true)
    expect(reads).toBe(0)
  })
})
