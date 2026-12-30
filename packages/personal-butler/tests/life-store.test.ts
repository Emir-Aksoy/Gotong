/**
 * life-store.test.ts — LIFE 存储层与确定性渲染。
 *
 * 承重点:追加只增不改(更正走取代);档案带版本号,旧版本写不进;上限响亮拒;
 * 坏文件隔离不炸;并发写串行(id 不撞);派生状态无变化不写盘;
 * 驾驶舱卡字节确定、有顶、没有登记表就不出现;
 * 读不到不等于没有——只有文件不存在算空,读失败抛 life_unreadable,且绝不拿空内容去写;
 * 写不进去抛 life_unwritable。两种报错都只带相对路径,服务器绝对路径不进模型上下文。
 */

import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ButlerError } from '../src/errors.js'
import {
  LIFE_COCKPIT_MARKER,
  LIFE_COCKPIT_MAX_BYTES,
  LIFE_DOSSIER_CARD_MAX_BYTES,
  renderLifeCockpit,
  renderLifeDossierCard,
} from '../src/life-render.js'
import { queryLifeRecords } from '../src/life-records.js'
import { openLifeArchive, type LifeArchive } from '../src/life-store.js'
import { findLifeStream } from '../src/life-templates.js'

let parent: string
let dir: string
// 固定时钟:MYT 2026-10-20 10:00
const NOW = Date.UTC(2026, 9, 20, 2, 0)

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'gotong-life-'))
  dir = join(parent, 'life')
})

afterEach(() => {
  rmSync(parent, { recursive: true, force: true })
})

const open = (extra: Partial<Parameters<typeof openLifeArchive>[0]> = {}): LifeArchive =>
  openLifeArchive({ dir, timeZone: 'Asia/Kuala_Lumpur', now: () => NOW, ...extra })

/** chmod 用例只在权限位真的拦得住读的地方跑:Windows 不认 POSIX 位,root 无视它。 */
const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0

/** 把文件换成同名目录:读它得到 EISDIR——文件「在、但读不出来」,任何平台任何用户都一样。 */
function blockWithDir(...rel: string[]): string {
  const p = join(dir, ...rel)
  rmSync(p, { recursive: true, force: true })
  mkdirSync(p, { recursive: true })
  return p
}

async function expectCode(p: Promise<unknown>, code: string, contains?: string): Promise<void> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(ButlerError)
    expect((err as ButlerError).code).toBe(code)
    if (contains) expect((err as Error).message).toContain(contains)
    return
  }
  throw new Error(`expected ${code}`)
}

describe('登记表', () => {
  it('ensureRegistry 幂等;默认五本、CNY、心境每晚签到、推送开', async () => {
    const a = open()
    expect(await a.readRegistry()).toBeNull()
    const r1 = await a.ensureRegistry()
    const r2 = await a.ensureRegistry()
    expect(r2).toEqual(r1)
    expect(r1.domains).toEqual(['health', 'mind', 'finance', 'career', 'decisions'])
    expect(r1.defaultCurrency).toBe('CNY')
    expect(r1.checkin.mind).toEqual({ enabled: true, hour: 21 })
    expect(r1.push).toEqual({ alerts: true, review: true })
  })
})

describe('流水', () => {
  it('追加 → 读回;更正走取代;撤回后不再计入', async () => {
    const a = open()
    const { record: r1 } = await a.appendRecord({ stream: 'health.weight', fields: { kg: 27.24 }, source: { kind: 'user' } })
    expect(r1.id).toBe('weight-1')
    expect(r1.at).toBe('2026-10-20 10:00') // 今天的记录补上当前时刻
    const { record: r2, target } = await a.appendRecord({
      stream: 'health.weight',
      fields: { kg: 72.4 },
      supersedes: r1.id,
      source: { kind: 'user' },
    })
    expect(target?.id).toBe('weight-1')
    expect(r2.at).toBe(r1.at) // 更正沿用原事件时间
    const raw = readFileSync(join(dir, 'health', 'weight.jsonl'), 'utf8').trim().split('\n')
    expect(raw).toHaveLength(2) // 只增不改
    let snap = await a.snapshot('health')
    expect(snap.activeByStream.get('weight')?.map((r) => r.fields.kg)).toEqual([72.4])

    // 被取代的那条不能再被取代
    await expectCode(a.appendRecord({ stream: 'health.weight', fields: { kg: 72 }, supersedes: r1.id, source: { kind: 'user' } }), 'life_invalid', '已被')
    await a.appendRecord({ stream: 'health.weight', supersedes: r2.id, retract: true, source: { kind: 'user' } })
    snap = await a.snapshot('health')
    expect(snap.activeByStream.get('weight')).toEqual([])
  })

  it('坏流水名、坏字段、单条超限都响亮拒', async () => {
    const a = open({ limits: { maxRecordBytes: 300 } })
    await expectCode(a.appendRecord({ stream: 'health.bmi', fields: {}, source: { kind: 'user' } }), 'life_not_found', 'health.weight')
    await expectCode(a.appendRecord({ stream: 'health.weight', fields: { kg: 'x' }, source: { kind: 'user' } }), 'life_invalid')
    await expectCode(
      a.appendRecord({ stream: 'health.condition', fields: { kind: '其他', detail: '很'.repeat(150) }, source: { kind: 'user' } }),
      'life_limit',
      '300',
    )
    expect(existsSync(join(dir, 'health', 'condition.jsonl'))).toBe(false)
  })

  it('并发追加串行:两个句柄同时写,id 不撞', async () => {
    const a = open()
    const b = open()
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? a : b).appendRecord({ stream: 'mind.mood', fields: { mood: (i % 10) + 1 }, source: { kind: 'user' } }),
      ),
    )
    const ids = (await a.readRecords('mind.mood')).map((r) => r.id)
    expect(new Set(ids).size).toBe(12)
  })

  it('同一天先记带时刻的、后记不带时刻的:当前状态取后记的那条', async () => {
    const a = open()
    await a.appendRecord({ stream: 'career.commitment', at: '2026-10-20 08:00', fields: { what: '交方案', due: '2026-10-25', status: '待办' }, source: { kind: 'user' } })
    await a.appendRecord({ stream: 'career.commitment', fields: { what: '交方案', due: '2026-10-25', status: '完成' }, source: { kind: 'user' } })
    const snap = await a.snapshot('career')
    expect(snap.activeByStream.get('commitment')!.map((r) => r.fields.status)).toEqual(['完成'])
    // 往日补记不编时刻
    const { record } = await a.appendRecord({ stream: 'health.weight', at: '2026-10-18', fields: { kg: 71 }, source: { kind: 'user' } })
    expect(record.at).toBe('2026-10-18')
  })

  it('末尾半行(崩溃留下)不吞新记录;删行后 id 不回退撞号', async () => {
    const a = open()
    for (const kg of [70, 71, 72]) await a.appendRecord({ stream: 'health.weight', fields: { kg }, source: { kind: 'user' } })
    const file = join(dir, 'health', 'weight.jsonl')
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    // 只留第三行 + 一段没写完的半行
    writeFileSync(file, `${lines[2]}\n{"id":"weight-9","at":"2026`)
    const { record } = await a.appendRecord({ stream: 'health.weight', fields: { kg: 73 }, source: { kind: 'user' } })
    expect(record.id).toBe('weight-4')
    const rows = await a.readRecords('health.weight')
    expect(rows.map((r) => r.id)).toEqual(['weight-3', 'weight-4'])
  })

  it('档案能解析但形状不对:隔离,不当空档案覆盖', async () => {
    const a = open()
    mkdirSync(join(dir, 'health'), { recursive: true })
    writeFileSync(join(dir, 'health', 'dossier.json'), JSON.stringify({ version: 2, goals: 'x' }))
    expect((await a.readDossier('health')).revision).toBe(0)
    expect(readdirSync(join(dir, 'health')).some((f) => f.startsWith('dossier.json.corrupt-'))).toBe(true)
  })

  it('多币种:分组不相加;卡上默认币种之外的收支各列一行', async () => {
    const a = open()
    await a.appendRecord({ stream: 'finance.tx', fields: { amount: 100, direction: '支出', category: '餐饮' }, source: { kind: 'user' } })
    await a.appendRecord({ stream: 'finance.tx', fields: { amount: 50, direction: '支出', category: '餐饮', currency: 'MYR' }, source: { kind: 'user' } })
    const snap = await a.snapshot('finance')
    expect(snap.statusLines.some((l) => l.startsWith('本月支出:100'))).toBe(true)
    expect(snap.statusLines.some((l) => l.startsWith('本月支出(MYR):50'))).toBe(true)
    const res = queryLifeRecords(snap.activeByStream.get('tx')!, findLifeStream('finance.tx')!.stream, {
      agg: 'sum', to: '2026-10-20', groupBy: 'category',
    })
    expect(res.groups!.map((g) => [g.key, g.value])).toEqual([['餐饮·CNY', 100], ['餐饮·MYR', 50]])
  })

  it('坏行跳过不炸', async () => {
    const a = open()
    await a.appendRecord({ stream: 'health.sleep', fields: { hours: 7 }, source: { kind: 'user' } })
    writeFileSync(join(dir, 'health', 'sleep.jsonl'), `${readFileSync(join(dir, 'health', 'sleep.jsonl'), 'utf8')}{坏行\n`)
    await a.appendRecord({ stream: 'health.sleep', fields: { hours: 6.5 }, source: { kind: 'user' } })
    const rows = await a.readRecords('health.sleep')
    expect(rows.map((r) => r.fields.hours)).toEqual([7, 6.5])
    expect(new Set(rows.map((r) => r.id)).size).toBe(2)
  })
})

describe('档案', () => {
  it('版本号:旧版本写不进;上限响亮拒;维护记录有顶', async () => {
    const a = open({ limits: { maxInsights: 2, logEntries: 3 } })
    const d1 = await a.updateDossier('health', 0, (d, nextId) => ({
      dossier: { ...d, insights: [...d.insights, { id: nextId('i'), text: 'A', evidence: '10-01~10-20', confidence: '中', at: '2026-10-20' }] },
      log: 'add A',
    }))
    expect(d1.revision).toBe(1)
    expect(d1.insights[0]!.id).toBe('i1')
    await expectCode(a.updateDossier('health', 0, (d) => ({ dossier: d, log: 'stale' })), 'life_conflict', '版本 1')
    const add = (rev: number, t: string) =>
      a.updateDossier('health', rev, (d, nextId) => ({
        dossier: { ...d, insights: [...d.insights, { id: nextId('i'), text: t, evidence: '-', confidence: '低', at: '2026-10-20' }] },
        log: `add ${t}`,
      }))
    await add(1, 'B')
    await expectCode(add(2, 'C'), 'life_limit', '洞察最多 2 条')
    for (let i = 0; i < 4; i++) {
      const cur = await a.readDossier('health')
      await a.updateDossier('health', cur.revision, (d) => ({ dossier: d, log: `noop ${i}` }))
    }
    expect((await a.readDossier('health')).log).toHaveLength(3)
  })

  it('坏档案文件隔离后按空档案继续', async () => {
    mkdirSync(join(dir, 'finance'), { recursive: true })
    writeFileSync(join(dir, 'finance', 'dossier.json'), '{not json')
    const a = open()
    const d = await a.readDossier('finance')
    expect(d.revision).toBe(0)
    expect(readdirSync(join(dir, 'finance')).some((f) => f.startsWith('dossier.json.corrupt-'))).toBe(true)
  })
})

describe('派生状态与渲染', () => {
  it('state.json 内容不变就不重写', async () => {
    const a = open()
    await a.ensureRegistry()
    await a.appendRecord({ stream: 'health.weight', fields: { kg: 72 }, source: { kind: 'user' } })
    const file = join(dir, 'state.json')
    const m1 = statSync(file).mtimeMs
    await new Promise((r) => setTimeout(r, 15))
    await a.recomputeState()
    expect(statSync(file).mtimeMs).toBe(m1)
  })

  it('驾驶舱卡:无登记表 → null;同状态同字节;有顶;签到当天才提示', async () => {
    const a = open()
    expect(renderLifeCockpit(await a.readRegistry(), await a.readState())).toBeNull()
    const reg = await a.ensureRegistry()
    await a.appendRecord({ stream: 'health.weight', fields: { kg: 72 }, source: { kind: 'user' } })
    const state = await a.recomputeState()
    const c1 = renderLifeCockpit(reg, state)!
    const c2 = renderLifeCockpit(reg, await a.readState())!
    expect(c1).toBe(c2)
    expect(c1.startsWith(LIFE_COCKPIT_MARKER)).toBe(true)
    expect(c1).toContain('最近记录 10-20')
    expect(c1).not.toMatch(/天前|刚刚/)
    expect(Buffer.byteLength(c1, 'utf8')).toBeLessThanOrEqual(LIFE_COCKPIT_MAX_BYTES)
    expect(c1).not.toContain('心境签到;')
    const withCheckin = renderLifeCockpit(reg, state, { lastSentDate: '2026-10-20', lastSentTime: '21:00' })!
    expect(withCheckin).toContain('今天 21:00已发出心境签到')
    expect(renderLifeCockpit(reg, state, { lastSentDate: '2026-10-19', lastSentTime: '21:00' })).toBe(c1)
  })

  it('驾驶舱卡提醒过多时收缩并明说', async () => {
    const a = open()
    const reg = await a.ensureRegistry()
    const state = await a.recomputeState()
    const many = {
      ...state,
      domains: {
        ...state.domains,
        finance: { records: 1, openItems: 0, alerts: Array.from({ length: 60 }, (_, i) => ({ id: `x${i}`, domain: 'finance', text: `固定支出「订阅服务第 ${i} 项」将于 10-2${i % 10} 扣款`, push: true })) },
      },
    }
    const card = renderLifeCockpit(reg, many)!
    expect(Buffer.byteLength(card, 'utf8')).toBeLessThanOrEqual(LIFE_COCKPIT_MAX_BYTES)
    expect(card).toMatch(/另有 \d+ 条提醒/)
  })

  it('档案卡:洞察过多先收缩洞察并明说,规程始终在', async () => {
    const a = open({ limits: { maxInsights: 50 } })
    await a.updateDossier('decisions', 0, (d, nextId) => ({
      dossier: {
        ...d,
        insights: Array.from({ length: 40 }, () => ({
          id: nextId('i'),
          text: '这是一条比较长的洞察,用来把档案卡撑过字节上限,看看收缩是否明说而不是静默截断。'.repeat(2),
          evidence: '2026-09-01~2026-10-20',
          confidence: '中' as const,
          at: '2026-10-20',
        })),
      },
      log: 'bulk',
    }))
    const card = renderLifeDossierCard(await a.snapshot('decisions'))
    expect(Buffer.byteLength(card, 'utf8')).toBeLessThanOrEqual(LIFE_DOSSIER_CARD_MAX_BYTES)
    expect(card).toMatch(/洞察只显示前 \d+\/40 条/)
    expect(card).toContain('规程:')
    expect(card).toContain('版本 r1')
  })

  it('档案卡目标进度:水平型说还差多少,累计型给比例', async () => {
    const a = open()
    await a.appendRecord({ stream: 'health.weight', fields: { kg: 71.3 }, source: { kind: 'user' } })
    await a.updateDossier('health', 0, (d, nextId) => ({
      dossier: {
        ...d,
        goals: [
          { id: nextId('g'), text: '体重降到 65kg', metric: { stream: 'health.weight', agg: 'latest', op: '<=', target: 65 }, confirmedAt: '2026-10-20', quote: 'q' },
        ],
      },
      log: 'g',
    }))
    const card = renderLifeDossierCard(await a.snapshot('health'))
    expect(card).toContain('当前 71.3,距目标还差 6.3')
    expect(card).not.toMatch(/71\.3\(\d+%\)/)

    await a.appendRecord({ stream: 'finance.tx', fields: { amount: 800, direction: '支出', category: '餐饮' }, source: { kind: 'user' } })
    await a.updateDossier('finance', 0, (d, nextId) => ({
      dossier: {
        ...d,
        goals: [
          { id: nextId('g'), text: '本月餐饮不超过 1000', metric: { stream: 'finance.tx', agg: 'month_sum', where: { direction: '支出', category: '餐饮' }, op: '<=', target: 1000 }, confirmedAt: '2026-10-20', quote: 'q' },
        ],
      },
      log: 'g',
    }))
    expect(renderLifeDossierCard(await a.snapshot('finance'))).toContain('当前 800,已达成(80%)')
  })

  it('派生 md 只能写进 views/ 或 reviews/', async () => {
    const a = open()
    await a.writeDerived('views/健康.md', '# x\n')
    expect(await a.readDerived('views/健康.md')).toBe('# x\n')
    await expectCode(a.writeDerived('../escape.md', 'x'), 'life_invalid')
    await expectCode(a.writeDerived('health/weight.jsonl', 'x'), 'life_invalid')
  })
})

describe('读不到不等于没有', () => {
  const weight = (kg: number) => ({ stream: 'health.weight', fields: { kg }, source: { kind: 'user' } as const })

  it('文件不存在仍然是空,不是错误', async () => {
    const a = open()
    expect(await a.readRegistry()).toBeNull()
    expect(await a.readState()).toBeNull()
    expect(await a.readRecords('health.weight')).toEqual([])
    expect((await a.readDossier('health')).revision).toBe(0)
    expect((await a.snapshot('health')).activeByStream.get('weight')).toEqual([])
    expect((await a.appendRecord(weight(70))).record.id).toBe('weight-1')
  })

  it('流水读不出来:读、快照、重算、追加都抛 life_unreadable,不当成空流水', async () => {
    const a = open()
    await a.appendRecord(weight(70))
    blockWithDir('health', 'weight.jsonl')
    await expectCode(a.readRecords('health.weight'), 'life_unreadable', 'health/weight.jsonl')
    await expectCode(a.snapshot('health'), 'life_unreadable', 'health/weight.jsonl')
    await expectCode(a.recomputeState(), 'life_unreadable')
    await expectCode(a.appendRecord(weight(71)), 'life_unreadable', '不代表没有记录')
    // 别的档案不受牵连
    expect((await a.snapshot('career')).activeByStream.get('project')).toEqual([])
  })

  it('报错只带相对路径与 errno;绝对路径和原始错误进日志与 cause', async () => {
    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = []
    const a = open({ logger: { warn: (msg, meta) => warns.push({ msg, ...(meta ? { meta } : {}) }) } })
    const file = blockWithDir('career', 'project.jsonl')
    const err = await a.readRecords('career.project').then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ButlerError)
    const e = err as ButlerError
    expect(e.code).toBe('life_unreadable')
    expect(e.message).toMatch(/生活档案文件 career\/project\.jsonl 读不出来\(E[A-Z]+\)/)
    expect(e.message).not.toContain(parent)
    expect((e.cause as NodeJS.ErrnoException).code).toMatch(/^E[A-Z]+$/)
    const logged = warns.find((w) => w.msg === '[life] file unreadable')
    expect(logged?.meta).toMatchObject({ file, code: (e.cause as NodeJS.ErrnoException).code })
  })

  // 读失败时旧实现返回 nextSeq=1。文件其实可写(只写权限、一次瞬时的 EMFILE/EIO)的话,
  // 追加就成了第二个 weight-1:之后取代其中一条,两条一起从有效记录里消失。
  it.skipIf(!canDenyRead)('只写权限的流水:追加被拒,不会从 1 重新编号撞上已有 id', async () => {
    const a = open()
    await a.appendRecord(weight(70))
    await a.appendRecord(weight(71))
    const file = join(dir, 'health', 'weight.jsonl')
    const before = readFileSync(file, 'utf8')
    chmodSync(file, 0o200)
    try {
      await expectCode(a.appendRecord(weight(72)), 'life_unreadable', 'health/weight.jsonl')
    } finally {
      chmodSync(file, 0o600)
    }
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect((await a.appendRecord(weight(72))).record.id).toBe('weight-3')
    const ids = (await a.readRecords('health.weight')).map((r) => r.id)
    expect(ids).toEqual(['weight-1', 'weight-2', 'weight-3'])
  })

  // 旧实现把读不到的档案当成空档案(版本 0):下一次 update_dossier 带着 revision=0 就过了
  // 版本闸,原子写把成员的目标和洞察整份盖掉。
  it.skipIf(!canDenyRead)('档案正文读不出来:读和改都抛,原文件一个字节不动,也不被当坏文件隔离', async () => {
    const a = open()
    await a.updateDossier('health', 0, (d, nextId) => ({
      dossier: { ...d, goals: [{ id: nextId('g'), text: '体重降到 65kg', confirmedAt: '2026-10-20', quote: '我要减到 65' }] },
      log: 'seed',
    }))
    const file = join(dir, 'health', 'dossier.json')
    const before = readFileSync(file, 'utf8')
    chmodSync(file, 0o000)
    try {
      await expectCode(a.readDossier('health'), 'life_unreadable', 'health/dossier.json')
      await expectCode(a.snapshot('health'), 'life_unreadable')
      await expectCode(
        a.updateDossier('health', 0, (d) => ({ dossier: { ...d, statusNote: { text: '从空档案写起', at: '2026-10-20' } }, log: 'clobber' })),
        'life_unreadable',
      )
    } finally {
      chmodSync(file, 0o600)
    }
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(readdirSync(join(dir, 'health')).filter((f) => f.includes('.corrupt-'))).toEqual([])
    expect((await a.readDossier('health')).goals.map((g) => g.text)).toEqual(['体重降到 65kg'])
  })

  // 旧实现:读不到 = 没有登记表 → ensureRegistry 写一份默认值,成员关掉的推送又被打开。
  it.skipIf(!canDenyRead)('登记表读不出来:ensureRegistry 不拿默认值盖掉它', async () => {
    const a = open()
    const custom = { ...(await a.ensureRegistry()), domains: ['health'], push: { alerts: false, review: false } }
    const file = join(dir, 'registry.json')
    writeFileSync(file, `${JSON.stringify(custom, null, 2)}\n`)
    chmodSync(file, 0o000)
    try {
      await expectCode(a.readRegistry(), 'life_unreadable', 'registry.json')
      await expectCode(a.ensureRegistry(), 'life_unreadable')
    } finally {
      chmodSync(file, 0o600)
    }
    expect(await a.readRegistry()).toEqual(custom)
  })

  it('登记表读不出来(换成目录)同样抛,不是「没启用」', async () => {
    const a = open()
    blockWithDir('registry.json')
    await expectCode(a.readRegistry(), 'life_unreadable', 'registry.json')
    await expectCode(a.ensureRegistry(), 'life_unreadable')
  })

  it('派生状态读不出来:readState 抛,不冒充「还没算过」', async () => {
    const a = open()
    await a.appendRecord(weight(70))
    blockWithDir('state.json')
    await expectCode(a.readState(), 'life_unreadable', 'state.json')
  })

  it.skipIf(!canDenyRead)('派生状态只是权限不对:重算会原子重写它', async () => {
    const a = open()
    await a.appendRecord(weight(70))
    const file = join(dir, 'state.json')
    chmodSync(file, 0o000)
    await expectCode(a.readState(), 'life_unreadable')
    const state = await a.recomputeState()
    expect(await a.readState()).toEqual(state)
  })

  // 重算派生状态要读全部五本。写入已经落盘之后才发现别的档案读不到:这次写入照样算成,
  // 否则模型以为没记上、重记一遍,流水里就多一条重复的。
  it('写入落盘后重算失败(别的档案读不到):不把这次写入报成失败,只记日志', async () => {
    const warns: string[] = []
    const a = open({ logger: { warn: (msg) => warns.push(msg) } })
    blockWithDir('finance', 'dossier.json')
    const { record } = await a.appendRecord(weight(70))
    expect(record.id).toBe('weight-1')
    expect((await a.readRecords('health.weight')).map((r) => r.id)).toEqual(['weight-1'])
    const d = await a.updateDossier('health', 0, (cur) => ({ dossier: { ...cur, statusNote: { text: '平稳', at: '2026-10-20' } }, log: 'note' }))
    expect(d.revision).toBe(1)
    expect((await a.readDossier('health')).statusNote?.text).toBe('平稳')
    expect(warns.filter((w) => w === '[life] state recompute failed after write')).toHaveLength(2)
    // 显式重算仍然如实报错
    await expectCode(a.recomputeState(), 'life_unreadable', 'finance/dossier.json')
  })

  // 重算不出来时盘上的 state.json 是写入之前算的:留着它,驾驶舱卡会照着它说刚记过的那本
  // 「暂无记录」。删掉,读的人才会去重算(算不出来就如实不出卡)。
  it('写入落盘后重算失败:已知过期的 state.json 被删掉,不留一份说「没记过」的旧状态', async () => {
    const a = open()
    await a.ensureRegistry()
    const stale = await a.recomputeState()
    expect(stale.domains.mind).toMatchObject({ records: 0 })
    expect(existsSync(join(dir, 'state.json'))).toBe(true)
    blockWithDir('finance', 'dossier.json')
    await a.appendRecord({ stream: 'mind.mood', fields: { mood: 6 }, source: { kind: 'user' } })
    expect(existsSync(join(dir, 'state.json'))).toBe(false)
    expect(await a.readState()).toBeNull()
    // 故障修好:第一次重算就把刚才那条算进去
    rmSync(join(dir, 'finance', 'dossier.json'), { recursive: true })
    expect((await a.recomputeState()).domains.mind).toMatchObject({ records: 1, lastAt: '2026-10-20' })
  })
})

// 写失败时 Node 的原始错误是 `EACCES: permission denied, open '/srv/…/life/health/weight.jsonl'`,
// 工具层把它原样回给模型。存储层改抛 life_unwritable:相对路径 + errno,其余进日志与 cause。
describe('写不进去如实报错', () => {
  const weight = (kg: number) => ({ stream: 'health.weight', fields: { kg }, source: { kind: 'user' } as const })
  const caught = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ButlerError)

  it.skipIf(!canDenyRead)('流水可读不可写:追加抛 life_unwritable,只带相对路径,文件不动', async () => {
    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = []
    const a = open({ logger: { warn: (msg, meta) => warns.push({ msg, ...(meta ? { meta } : {}) }) } })
    await a.appendRecord(weight(70))
    const file = join(dir, 'health', 'weight.jsonl')
    const before = readFileSync(file, 'utf8')
    chmodSync(file, 0o400)
    let err: ButlerError | undefined
    try {
      err = await caught(a.appendRecord(weight(71)))
    } finally {
      chmodSync(file, 0o600)
    }
    expect(err).toBeInstanceOf(ButlerError)
    expect(err!.code).toBe('life_unwritable')
    expect(err!.message).toContain('生活档案文件 health/weight.jsonl 写不进去(EACCES)')
    expect(err!.message).toContain('这次没有写成')
    expect(err!.message).not.toContain(parent)
    expect((err!.cause as NodeJS.ErrnoException).code).toBe('EACCES')
    expect(warns.find((w) => w.msg === '[life] file unwritable')?.meta).toMatchObject({ file, code: 'EACCES' })
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect((await a.appendRecord(weight(71))).record.id).toBe('weight-2')
  })

  // 悬空符号链接:读它是 ENOENT(= 还没有记录),往里写也是 ENOENT(目标的目录不存在)。
  // 不靠权限位,root 下同样成立。
  it.skipIf(process.platform === 'win32')('流水写不进去(悬空符号链接):同样是 life_unwritable,不是带绝对路径的原始错误', async () => {
    const a = open()
    mkdirSync(join(dir, 'mind'), { recursive: true })
    symlinkSync(join(parent, 'nowhere', 'mood.jsonl'), join(dir, 'mind', 'mood.jsonl'))
    const err = await caught(a.appendRecord({ stream: 'mind.mood', fields: { mood: 6 }, source: { kind: 'user' } }))
    expect(err).toBeInstanceOf(ButlerError)
    expect(err!.code).toBe('life_unwritable')
    expect(err!.message).toContain('生活档案文件 mind/mood.jsonl 写不进去(ENOENT)')
    expect(err!.message).not.toContain(parent)
    expect(await a.readRecords('mind.mood')).toEqual([])
  })

  it.skipIf(!canDenyRead)('档案目录不可写:update 抛 life_unwritable,版本不前进,不留临时文件', async () => {
    const a = open()
    const sub = join(dir, 'health')
    mkdirSync(sub, { recursive: true })
    chmodSync(sub, 0o500)
    let err: ButlerError | undefined
    try {
      err = await caught(a.updateDossier('health', 0, (d) => ({ dossier: { ...d, statusNote: { text: '平稳', at: '2026-10-20' } }, log: 'note' })))
    } finally {
      chmodSync(sub, 0o700)
    }
    expect(err).toBeInstanceOf(ButlerError)
    expect(err!.code).toBe('life_unwritable')
    expect(err!.message).toContain('生活档案文件 health/dossier.json 写不进去(EACCES)')
    expect(err!.message).not.toContain(parent)
    expect(readdirSync(sub)).toEqual([])
    expect((await a.readDossier('health')).revision).toBe(0)
  })

  it.skipIf(!canDenyRead)('登记表写不进去:ensureRegistry 抛 life_unwritable', async () => {
    const a = open()
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o500)
    let err: ButlerError | undefined
    try {
      err = await caught(a.ensureRegistry())
    } finally {
      chmodSync(dir, 0o700)
    }
    expect(err).toBeInstanceOf(ButlerError)
    expect(err!.code).toBe('life_unwritable')
    expect(err!.message).toContain('生活档案文件 registry.json 写不进去(EACCES)')
    expect(err!.message).not.toContain(parent)
    expect(await a.readRegistry()).toBeNull()
  })
})
