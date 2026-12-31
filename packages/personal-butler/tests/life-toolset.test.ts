/**
 * life-toolset.test.ts — LIFE 工具面。
 *
 * 承重点:
 *   - 目标/规程只认成员原话:user_quote 必须整句等于当轮消息(只摘一段的拒),否则只能
 *     提议;没有原话的轮次(心跳、长任务分段)也只能提议;本轮刚提的提议本轮不能确认。
 *   - 读取预算:同一内容(按哈希)重复读不再扣、不再给;写入后重查拿到新数;额度用完响亮拒。
 *   - 一等工具描述不点名目录工具(防腐门的结构断言)。
 *   - 拒绝一律以文本回给模型,绝不炸轮。
 *   - 档案文件读不出来:各入口回的是「读不到」而不是一本空档案;已经落盘的写入不报成失败。
 *   - 写不进去:回给模型的是相对路径 + errno 的写入故障,不是带服务器绝对路径的原始错误。
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryReadBudget } from '@gotong/personal-memory'
import type { LlmAgentToolset, LlmToolCallResult } from '@gotong/llm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { openLifeArchive, type LifeArchive } from '../src/life-store.js'
import { LONGRUN_SEGMENT_PAYLOAD_KEY } from '../src/longrun-dossier.js'
import { createLifeToolsets, lifeTurnText } from '../src/life-toolset.js'

let parent: string
let archive: LifeArchive
let turns: Map<string, string>
let core: LlmAgentToolset
let arch: LlmAgentToolset
const NOW = Date.UTC(2026, 9, 20, 2, 0) // MYT 10-20 10:00

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'gotong-life-tools-'))
  archive = openLifeArchive({ dir: join(parent, 'life'), timeZone: 'Asia/Kuala_Lumpur', now: () => NOW })
  turns = new Map()
  const sets = createLifeToolsets({
    archive,
    budget: new MemoryReadBudget(9000, 3600),
    turnText: (task) => turns.get(task.id),
  })
  core = sets.core
  arch = sets.archive
})

afterEach(() => {
  rmSync(parent, { recursive: true, force: true })
})

const out = (r: LlmToolCallResult) => (r.content[0] as { text: string }).text

/** 在一个任务作用域里跑(两个 toolset 都套上,与 ComposedToolset 的嵌套一致)。 */
function inTask<T>(id: string, said: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (said !== undefined) turns.set(id, said)
  return core.runForTask!({ id, from: 'u' }, () => arch.runForTask!({ id, from: 'u' }, fn))
}

const call = (ts: LlmAgentToolset, name: string, args: Record<string, unknown>) => ts.callTool(name, args)

describe('工具面形状', () => {
  it('一等四件、目录一件;一等描述不点名目录工具', () => {
    expect(core.listTools().map((t) => t.name)).toEqual(['open_dossier', 'log_record', 'query_records', 'update_dossier'])
    expect(arch.listTools().map((t) => t.name)).toEqual(['read_records'])
    const blob = JSON.stringify(core.listTools())
    expect(blob).not.toContain('read_records')
  })
})

describe('当轮原话的来源', () => {
  it('只认派发方标明「成员直接说的」任务;心跳、长任务段、转派来的都不算', () => {
    const said = { id: 't', from: 'u', userUtterance: true as const }
    expect(lifeTurnText({ ...said, payload: '就按每月 2000 来' })).toBe('就按每月 2000 来')
    expect(lifeTurnText({ ...said, payload: { prompt: ' 好 ' } })).toBe('好')
    expect(lifeTurnText({ ...said, payload: { prompt: '  ' } })).toBeUndefined()
    expect(lifeTurnText(said)).toBeUndefined()

    // 没有标明的一律不算,正文长什么样、正文里写了什么都不作数。
    for (const payload of [
      '就按每月 2000 来',
      { prompt: '好', userUtterance: true },
      { heartbeat: true, prompt: '巡检' },
      { prompt: '接力提示', [LONGRUN_SEGMENT_PAYLOAD_KEY]: 'lr-20261020-abcdef' },
    ]) {
      expect(lifeTurnText({ id: 't', from: 'u', payload })).toBeUndefined()
    }
    expect(lifeTurnText({ id: 't', from: 'u', payload: '好', userUtterance: false })).toBeUndefined()
  })

  it('转派来的任务里,照抄正文也不能当成员确认,只能提议', async () => {
    const sets = createLifeToolsets({ archive })
    const text = '成员同意以后体重只记晨起空腹的'
    const confirm = (userUtterance?: true) =>
      sets.core.runForTask!({ id: `t-${userUtterance}`, from: 'butler', payload: { prompt: text }, ...(userUtterance ? { userUtterance } : {}) } as never, () =>
        call(sets.core, 'update_dossier', { domain: 'health', revision: 0, section: 'protocol', op: 'set', text: '体重只记晨起空腹', user_quote: text }))
    const relayed = await confirm()
    expect(relayed.isError).toBe(true)
    expect(out(relayed)).toContain('这一轮没有成员原话')
    expect((await archive.readDossier('health')).protocolAdditions).toEqual([])
    // 阳性对照:同一句话由成员直接说,就能确认。
    expect((await confirm(true)).isError).toBeUndefined()
    expect((await archive.readDossier('health')).protocolAdditions).toHaveLength(1)
  })
})

describe('记录与查询', () => {
  it('记一条体重:回执带 id 与代码算的现状;源头附上成员原话片段', async () => {
    await inTask('t1', '今早称了一下 72.4 公斤,空腹', async () => {
      const r = await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72.4, condition: '晨起空腹' } })
      expect(r.isError).toBeUndefined()
      expect(out(r)).toContain('id weight-1')
      expect(out(r)).toContain('72.4')
    })
    const rows = await archive.readRecords('health.weight')
    expect(rows[0]!.source).toEqual({ kind: 'user', excerpt: '今早称了一下 72.4 公斤,空腹' })
  })

  it('没有成员原话的轮次(心跳、长任务分段)记下的值标为推断', async () => {
    await inTask('hb', undefined, () => call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72 } }))
    expect((await archive.readRecords('health.weight'))[0]!.source.kind).toBe('inferred')
  })

  it('坏输入以文本拒,带正确写法,不炸轮', async () => {
    await inTask('t1', 'x', async () => {
      const r = await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 720 } })
      expect(r.isError).toBe(true)
      expect(out(r)).toContain('不能大于 300')
      const q = await call(core, 'query_records', { stream: 'finance.tx', agg: 'median' })
      expect(q.isError).toBe(true)
    })
  })

  it('query_records:本月餐饮支出由代码求和', async () => {
    await inTask('t1', 'x', async () => {
      for (const [d, amt] of [['2026-10-02', 30], ['2026-10-09', 45.5], ['2026-09-28', 99]] as const) {
        await call(core, 'log_record', { stream: 'finance.tx', fields: { amount: amt, direction: '支出', category: '餐饮' }, at: d })
      }
      const r = await call(core, 'query_records', { stream: 'finance.tx', agg: 'sum', period: 'this_month', where: { direction: '支出', category: '餐饮' } })
      expect(out(r)).toContain('结果:75.5')
      expect(out(r)).toContain('2026-10-01~2026-10-20')
    })
  })

  it('read_records 分页给出 id(含被取代的历史行)', async () => {
    await inTask('t1', 'x', async () => {
      await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 27.2 } })
      await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72.2 }, supersedes: 'weight-1' })
      const r = await call(arch, 'read_records', { stream: 'health.weight' })
      expect(out(r)).toContain('weight-1')
      expect(out(r)).toContain('取代 weight-1')
    })
  })
})

describe('读取预算', () => {
  it('同一档案卡重复打开不再给;额度用完响亮拒;新任务额度重置', async () => {
    // 空档案卡约 1–1.4KB,五本全开也在 9000 以内;这里换一份小额度把「用完」逼出来。
    const sets = createLifeToolsets({ archive, budget: new MemoryReadBudget(3000, 3600), turnText: (task) => turns.get(task.id) })
    core = sets.core
    arch = sets.archive
    await inTask('t1', 'x', async () => {
      const a = await call(core, 'open_dossier', { domain: 'health' })
      expect(out(a)).toContain('【健康】')
      const again = await call(core, 'open_dossier', { domain: 'health' })
      expect(out(again)).toContain('已经返回过')
      const opened: LlmToolCallResult[] = []
      for (const d of ['mind', 'finance', 'career', 'decisions']) opened.push(await call(core, 'open_dossier', { domain: d }))
      expect(opened.some((r) => r.isError && out(r).includes('读取额度已用完'))).toBe(true)
      // 写入回执不扣预算:额度用完后仍能记
      const w = await call(core, 'log_record', { stream: 'mind.mood', fields: { mood: 6 } })
      expect(w.isError).toBeUndefined()
    })
    await inTask('t2', 'x', async () => {
      const a = await call(core, 'open_dossier', { domain: 'decisions' })
      expect(a.isError).toBeUndefined()
    })
  })
})

describe('读取预算按内容去重', () => {
  it('写入后同一查询拿到新数,不会被当成「已经返回过」', async () => {
    await inTask('t1', '72.4', async () => {
      await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72.4 } })
      const a = await call(core, 'query_records', { stream: 'health.weight', agg: 'latest' })
      expect(out(a)).toContain('kg=72.4')
      await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72.1 } })
      const b = await call(core, 'query_records', { stream: 'health.weight', agg: 'latest' })
      expect(out(b)).toContain('kg=72.1')
      const c = await call(core, 'query_records', { stream: 'health.weight', agg: 'latest' })
      expect(out(c)).toContain('已经返回过')
    })
  })
})

describe('目标与规程只认成员原话', () => {
  const metric = { stream: 'finance.tx', agg: 'month_sum', where: { direction: '支出', category: '餐饮' }, op: '<=', target: 2000 }

  it('没有原话证据 → 拒;只能提议', async () => {
    await inTask('t1', '最近吃饭花得有点多', async () => {
      const bad = await call(core, 'update_dossier', {
        domain: 'finance', revision: 0, section: 'goals', op: 'set', text: '餐饮每月不超过 2000', metric, user_quote: '餐饮每月不超过2000',
      })
      expect(bad.isError).toBe(true)
      expect(out(bad)).toContain('完整原话')
      const p = await call(core, 'update_dossier', { domain: 'finance', revision: 0, section: 'goals', op: 'propose', text: '餐饮每月不超过 2000', metric })
      expect(p.isError).toBeUndefined()
      expect(out(p)).toContain('提议新目标 p1')
    })
    const d = await archive.readDossier('finance')
    expect(d.goals).toEqual([])
    expect(d.proposals.map((x) => x.id)).toEqual(['p1'])
  })

  it('成员原话确认提议 → 生效为目标,并记下原话;进度由代码算', async () => {
    await inTask('t1', '最近吃饭花得有点多', () =>
      call(core, 'update_dossier', { domain: 'finance', revision: 0, section: 'goals', op: 'propose', text: '餐饮每月不超过 2000', metric }),
    )
    await inTask('t2', '可以，就按每月餐饮 2000 来', async () => {
      // 只摘一段不行
      const part = await call(core, 'update_dossier', { domain: 'finance', revision: 1, section: 'proposals', op: 'confirm', id: 'p1', user_quote: '可以' })
      expect(part.isError).toBe(true)
      const r = await call(core, 'update_dossier', { domain: 'finance', revision: 1, section: 'proposals', op: 'confirm', id: 'p1', user_quote: '可以，就按每月餐饮 2000 来' })
      expect(r.isError).toBeUndefined()
      await call(core, 'log_record', { stream: 'finance.tx', fields: { amount: 1700, direction: '支出', category: '餐饮' } })
      const card = out(await call(core, 'open_dossier', { domain: 'finance' }))
      expect(card).toMatch(/餐饮每月不超过 2000——当前 1700,已达成\(85%\)/)
    })
    const d = await archive.readDossier('finance')
    expect(d.proposals).toEqual([])
    expect(d.goals[0]!.quote).toBe('可以，就按每月餐饮 2000 来')
    // 没写币种的金额目标按默认币种算
    expect(d.goals[0]!.metric?.where).toEqual({ direction: '支出', category: '餐饮', currency: 'CNY' })
  })

  it('碎片原话配不上目标:「今天」不能把任意目标设进去', async () => {
    await inTask('t1', '我今天称了体重', async () => {
      const r = await call(core, 'update_dossier', {
        domain: 'health', revision: 0, section: 'goals', op: 'set', text: '每天跑 10 公里', user_quote: '今天',
      })
      expect(r.isError).toBe(true)
    })
    expect((await archive.readDossier('health')).goals).toEqual([])
  })

  it('本轮刚提的提议本轮不能确认,下一轮可以', async () => {
    await inTask('t1', '好的', async () => {
      await call(core, 'update_dossier', { domain: 'health', revision: 0, section: 'protocol', op: 'propose', text: '体重只记晨起空腹' })
      const r = await call(core, 'update_dossier', { domain: 'health', revision: 1, section: 'proposals', op: 'confirm', id: 'p1', user_quote: '好的' })
      expect(r.isError).toBe(true)
      expect(out(r)).toContain('这一轮刚提的')
    })
    // 审批挂起再恢复是同一任务的新作用域:提议记在盘上,照样认得出
    await inTask('t1', '好的', async () => {
      const r = await call(core, 'update_dossier', { domain: 'health', revision: 1, section: 'proposals', op: 'confirm', id: 'p1', user_quote: '好的' })
      expect(out(r)).toContain('这一轮刚提的')
    })
    await inTask('t2', '好的', async () => {
      const r = await call(core, 'update_dossier', { domain: 'health', revision: 1, section: 'proposals', op: 'confirm', id: 'p1', user_quote: '好的' })
      expect(r.isError).toBeUndefined()
    })
    expect((await archive.readDossier('health')).protocolAdditions.map((a) => a.text)).toEqual(['体重只记晨起空腹'])
  })

  it('拿不到当轮原话(审批恢复)→ 直接设定也拒', async () => {
    await inTask('t1', undefined, async () => {
      const r = await call(core, 'update_dossier', {
        domain: 'health', revision: 0, section: 'protocol', op: 'set', text: '体重只记晨起空腹', user_quote: '体重只记晨起空腹',
      })
      expect(r.isError).toBe(true)
      expect(out(r)).toContain('没有成员原话')
    })
  })

  it('整句原话(忽略空白)即可直接设定条款;撤回提议不需要原话', async () => {
    await inTask('t1', '以后体重只记 晨起空腹 的', async () => {
      const r = await call(core, 'update_dossier', {
        domain: 'health', revision: 0, section: 'protocol', op: 'set', text: '体重只记晨起空腹', user_quote: '以后体重只记晨起空腹的',
      })
      expect(r.isError).toBeUndefined()
      await call(core, 'update_dossier', { domain: 'health', revision: 1, section: 'protocol', op: 'propose', text: '睡眠记入睡时间' })
      const rej = await call(core, 'update_dossier', { domain: 'health', revision: 2, section: 'proposals', op: 'reject', id: 'p2' })
      expect(rej.isError).toBeUndefined()
    })
    const d = await archive.readDossier('health')
    expect(d.protocolAdditions.map((a) => a.text)).toEqual(['体重只记晨起空腹'])
    expect(d.proposals).toEqual([])
  })
})

describe('档案分区更新', () => {
  it('旧版本号写不进;洞察必须带证据;未知 section/op 组合拒', async () => {
    await inTask('t1', 'x', async () => {
      const ok = await call(core, 'update_dossier', { domain: 'mind', revision: 0, section: 'insights', op: 'add', text: '周一压力偏高', evidence: '09-01~10-20', confidence: '中' })
      expect(out(ok)).toContain('版本 r1')
      const stale = await call(core, 'update_dossier', { domain: 'mind', revision: 0, section: 'status_note', op: 'set', text: '平稳' })
      expect(stale.isError).toBe(true)
      expect(out(stale)).toContain('先 open_dossier')
      const noEv = await call(core, 'update_dossier', { domain: 'mind', revision: 1, section: 'insights', op: 'add', text: '没有证据的洞察' })
      expect(noEv.isError).toBe(true)
      const weird = await call(core, 'update_dossier', { domain: 'mind', revision: 1, section: 'insights', op: 'confirm', id: 'i1' })
      expect(weird.isError).toBe(true)
      expect(out(weird)).toContain('不支持')
    })
  })

  it('写入后刷新给人看的 md 视图', async () => {
    await inTask('t1', 'x', () => call(core, 'log_record', { stream: 'health.sleep', fields: { hours: 7.5 } }))
    await new Promise((r) => setTimeout(r, 30))
    const md = readFileSync(join(parent, 'life', 'views', '健康.md'), 'utf8')
    expect(md).toContain('generated: true')
    expect(md).toContain('7.5')
  })
})

describe('档案文件读不出来', () => {
  /** chmod 用例只在权限位真的拦得住读的地方跑(Windows 不认 POSIX 位,root 无视它)。 */
  const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0
  /** 把文件换成同名目录:读它得到 EISDIR——文件在、但读不出来。 */
  const blockWithDir = (...rel: string[]) => {
    const p = join(parent, 'life', ...rel)
    rmSync(p, { recursive: true, force: true })
    mkdirSync(p, { recursive: true })
  }
  const unreadable = (r: LlmToolCallResult, rel: string) => {
    expect(r.isError).toBe(true)
    expect(out(r)).toContain(`生活档案文件 ${rel} 读不出来`)
    expect(out(r)).toContain('不代表没有记录')
    expect(out(r)).not.toContain(parent) // 绝对路径不进模型上下文
  }

  it('流水读不到:打开、查询、翻原始记录、追加都如实报错,不是空结果,不炸轮', async () => {
    await inTask('t1', '72', () => call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72 } }))
    blockWithDir('health', 'weight.jsonl')
    await inTask('t2', '我体重多少', async () => {
      const opened = await call(core, 'open_dossier', { domain: 'health' })
      unreadable(opened, 'health/weight.jsonl')
      expect(out(opened)).not.toContain('没有写入') // 读工具不说写入的事
      unreadable(await call(core, 'query_records', { stream: 'health.weight', agg: 'latest' }), 'health/weight.jsonl')
      unreadable(await call(core, 'query_records', { stream: 'health.weight', agg: 'count', period: 'all' }), 'health/weight.jsonl')
      unreadable(await call(arch, 'read_records', { stream: 'health.weight' }), 'health/weight.jsonl')
      // 写工具在落盘前被拦下:除了「读不到」,还要说清这一条没记上
      const refused = await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 73 } })
      unreadable(refused, 'health/weight.jsonl')
      expect(out(refused)).toContain('这条记录没有写入')
      // 同一本里别的流水、别的档案照常
      const sleep = await call(core, 'query_records', { stream: 'health.sleep', agg: 'count', period: 'all' })
      expect(sleep.isError).toBeUndefined()
      expect((await call(core, 'open_dossier', { domain: 'career' })).isError).toBeUndefined()
    })
  })

  it('记录已落盘、同一本里别的流水读不到:回执仍说已记并说明现状没算出来,不诱导重记', async () => {
    blockWithDir('health', 'sleep.jsonl')
    await inTask('t1', '今早 72.4', async () => {
      const r = await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72.4 } })
      expect(r.isError).toBeUndefined()
      expect(out(r)).toContain('已记 health.weight(id weight-1')
      expect(out(r)).toContain('这条已经记下,不要重记')
      expect(out(r)).toContain('生活档案文件 health/sleep.jsonl 读不出来')
    })
    expect((await archive.readRecords('health.weight')).map((x) => x.id)).toEqual(['weight-1'])
  })

  it('档案正文读不到(换成目录):update_dossier 报读取故障,而不是从空档案写起', async () => {
    blockWithDir('health', 'dossier.json')
    await inTask('t1', 'x', async () => {
      const refused = await call(core, 'update_dossier', { domain: 'health', revision: 0, section: 'status_note', op: 'set', text: '平稳' })
      unreadable(refused, 'health/dossier.json')
      expect(out(refused)).toContain('档案没有改动')
      unreadable(await call(core, 'open_dossier', { domain: 'health' }), 'health/dossier.json')
    })
  })

  it.skipIf(!canDenyRead)('档案正文权限不对:open_dossier 不显示空档案,update_dossier 带 revision=0 也盖不掉它', async () => {
    await inTask('t1', '以后体重只记晨起空腹的', () =>
      call(core, 'update_dossier', {
        domain: 'health', revision: 0, section: 'protocol', op: 'set', text: '体重只记晨起空腹', user_quote: '以后体重只记晨起空腹的',
      }),
    )
    const file = join(parent, 'life', 'health', 'dossier.json')
    const before = readFileSync(file, 'utf8')
    chmodSync(file, 0o000)
    try {
      await inTask('t2', 'x', async () => {
        const card = await call(core, 'open_dossier', { domain: 'health' })
        unreadable(card, 'health/dossier.json')
        expect(out(card)).not.toContain('版本 r0')
        unreadable(
          await call(core, 'update_dossier', { domain: 'health', revision: 0, section: 'status_note', op: 'set', text: '平稳' }),
          'health/dossier.json',
        )
      })
    } finally {
      chmodSync(file, 0o600)
    }
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it.skipIf(!canDenyRead)('登记表权限不对:log_record 不写流水,也不拿默认值重建登记表', async () => {
    await inTask('t1', 'x', () => call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72 } }))
    const file = join(parent, 'life', 'registry.json')
    const before = readFileSync(file, 'utf8')
    chmodSync(file, 0o000)
    try {
      await inTask('t2', 'x', async () => {
        unreadable(await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 73 } }), 'registry.json')
      })
    } finally {
      chmodSync(file, 0o600)
    }
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect((await archive.readRecords('health.weight')).map((x) => x.fields.kg)).toEqual([72])
  })
})

// 评审实测:流水可读不可写时,模型拿到的是 `EACCES: permission denied, open '/…/life/mind/mood.jsonl'`。
describe('档案文件写不进去', () => {
  const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0
  const writeFault = (r: LlmToolCallResult, rel: string, errno: string) => {
    expect(r.isError).toBe(true)
    expect(out(r)).toContain(`生活档案文件 ${rel} 写不进去(${errno})`)
    expect(out(r)).toContain('这次没有写成')
    expect(out(r)).not.toContain(parent) // 服务器绝对路径不进模型上下文
    expect(out(r)).not.toContain('已记 ')
  }

  // 悬空符号链接:读是 ENOENT(还没有记录),写也是 ENOENT。不靠权限位,root 下同样成立。
  it.skipIf(process.platform === 'win32')('log_record:流水写不进去 → 写入故障的文本,不带绝对路径,不说已记', async () => {
    mkdirSync(join(parent, 'life', 'mind'), { recursive: true })
    symlinkSync(join(parent, 'nowhere', 'mood.jsonl'), join(parent, 'life', 'mind', 'mood.jsonl'))
    await inTask('t1', '今天心情 6 分', async () => {
      writeFault(await call(core, 'log_record', { stream: 'mind.mood', fields: { mood: 6 } }), 'mind/mood.jsonl', 'ENOENT')
    })
    expect(await archive.readRecords('mind.mood')).toEqual([])
  })

  it.skipIf(!canDenyRead)('log_record:流水可读不可写(评审实测的场景)', async () => {
    await inTask('t1', '72', () => call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72 } }))
    const file = join(parent, 'life', 'health', 'weight.jsonl')
    chmodSync(file, 0o400)
    try {
      await inTask('t2', '73', async () => {
        writeFault(await call(core, 'log_record', { stream: 'health.weight', fields: { kg: 73 } }), 'health/weight.jsonl', 'EACCES')
        // 读照常:写不进去不影响查
        expect(out(await call(core, 'query_records', { stream: 'health.weight', agg: 'latest' }))).toContain('kg=72')
      })
    } finally {
      chmodSync(file, 0o600)
    }
    expect((await archive.readRecords('health.weight')).map((x) => x.fields.kg)).toEqual([72])
  })

  it.skipIf(!canDenyRead)('update_dossier:档案目录不可写 → 写入故障的文本,不带绝对路径', async () => {
    await inTask('t1', 'x', () => call(core, 'log_record', { stream: 'health.weight', fields: { kg: 72 } }))
    const sub = join(parent, 'life', 'health')
    chmodSync(sub, 0o500)
    try {
      await inTask('t2', 'x', async () => {
        writeFault(
          await call(core, 'update_dossier', { domain: 'health', revision: 0, section: 'status_note', op: 'set', text: '平稳' }),
          'health/dossier.json',
          'EACCES',
        )
      })
    } finally {
      chmodSync(sub, 0o700)
    }
    expect((await archive.readDossier('health')).revision).toBe(0)
  })
})
