/**
 * butler-life.test.ts — LIFE 宿主侧:驾驶舱卡、稳定段拼卡、后台扫描(零模型)。
 *
 * 承重点:没有登记表就什么都不做(提示词字节不变、不推送);签到只在 21 点窗口、
 * 当天只问一次、已经记过就不问;推送型提醒按稳定 id 只推一次;周一推周回顾并
 * 落 reviews/,同一周不重复;驾驶舱卡能看到「今天已发签到」。
 * 档案文件读不出来:这一轮不出驾驶舱卡(别的卡照常);扫描记日志后跳过这位成员,
 * 不给他推任何东西,别的成员照常,下一轮也不崩。
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openLifeArchive, type LifeArchive } from '@gotong/personal-butler'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  ButlerLifeSweeper,
  LIFE_CHECKIN_TEXT,
  buildButlerLifeCockpitCard,
  composeStableCards,
} from '../src/butler-life.js'

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
const TZ = 'Asia/Kuala_Lumpur'
const at = (iso: string) => Date.parse(`${iso}+08:00`)

let root: string
let clock: number
let sent: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gotong-life-host-'))
  sent = []
  pushResult = { delivered: true }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const archiveFor = (userId = 'u1'): LifeArchive =>
  openLifeArchive({ dir: join(root, 'user', userId, 'life'), timeZone: TZ, now: () => clock })

let pushResult: { delivered: boolean; reason?: string; queued?: boolean }
const sweeper = (extra: Partial<ConstructorParameters<typeof ButlerLifeSweeper>[0]> = {}) =>
  new ButlerLifeSweeper({
    memoryRoot: root,
    logger: log,
    timeZone: TZ,
    now: () => clock,
    ...extra,
    push: async (_u, text) => {
      sent.push(text)
      return pushResult
    },
  })

describe('驾驶舱卡与拼卡', () => {
  it('没有登记表 → null;有了才出现;拼卡跳过 null、单张失败不拖累', async () => {
    clock = at('2026-10-20T10:00:00')
    const a = archiveFor()
    const card = buildButlerLifeCockpitCard({ archive: a })
    expect(await card()).toBeNull()
    await a.ensureRegistry()
    expect(await card()).toContain('【生活档案】')

    const idx = async () => '【知识库索引】x'
    const bad = async (): Promise<string | null> => {
      throw new Error('boom')
    }
    expect(await composeStableCards(idx, bad, card)()).toMatch(/^【知识库索引】x\n\n<!-- gotong:life-cockpit -->/)
    expect(await composeStableCards(async () => null, async () => null)()).toBeNull()
  })

  it('日期翻过去后卡上的「截至」随之更新', async () => {
    clock = at('2026-10-20T10:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await a.recomputeState()
    clock = at('2026-10-21T08:00:00')
    expect(await buildButlerLifeCockpitCard({ archive: archiveFor() })()).toContain('截至 10-21')
  })
})

describe('扫描器', () => {
  it('没有登记表:什么都不做', async () => {
    clock = at('2026-10-20T21:10:00')
    await archiveFor().appendRecord({ stream: 'health.weight', fields: { kg: 70 }, source: { kind: 'user' } })
    await sweeper().runOnce()
    expect(sent).toEqual([])
  })

  it('21 点签到:当天只问一次;驾驶舱卡记下签到时刻', async () => {
    clock = at('2026-10-20T21:10:00')
    const a = archiveFor()
    await a.ensureRegistry()
    const s = sweeper()
    await s.runOnce()
    expect(sent).toEqual([LIFE_CHECKIN_TEXT])
    await s.runOnce()
    expect(sent).toHaveLength(1)
    expect(await buildButlerLifeCockpitCard({ archive: a })()).toContain('今天 21:10已发出心境签到')
    // 第二天卡上不再提
    clock = at('2026-10-21T10:00:00')
    expect(await buildButlerLifeCockpitCard({ archive: archiveFor() })()).not.toContain('已发出心境签到')
  })

  it('签到被闸丢弃(当日上限)不记已发,窗口内下一轮再试;投递失败交出不重推,但卡上不说已发出', async () => {
    clock = at('2026-10-20T21:05:00')
    const a = archiveFor()
    await a.ensureRegistry()
    const s = sweeper()
    pushResult = { delivered: false, reason: 'dropped_cap' }
    await s.runOnce()
    expect(await buildButlerLifeCockpitCard({ archive: a })()).not.toContain('已发出心境签到')
    pushResult = { delivered: false, reason: 'send_failed', queued: true } // outbox 已接手
    clock = at('2026-10-20T21:20:00')
    await s.runOnce()
    clock = at('2026-10-20T21:35:00')
    await s.runOnce()
    expect(sent).toEqual([LIFE_CHECKIN_TEXT, LIFE_CHECKIN_TEXT])
    // 成员没看到的签到:不能让阿同把之后的话当成回答
    expect(await buildButlerLifeCockpitCard({ archive: a })()).not.toContain('已发出心境签到')
  })

  it('签到窗口按成员本地钟判(生产传免打扰闸的钟),与档案时区无关', async () => {
    // 服务器在 UTC:按档案钟此刻 13:05,不在窗口;成员本地(+8)是 21:05,该问
    clock = at('2026-10-20T21:05:00')
    const a = openLifeArchive({ dir: join(root, 'user', 'u1', 'life'), timeZone: 'UTC', now: () => clock })
    await a.ensureRegistry()
    await sweeper({ timeZone: 'UTC' }).runOnce()
    expect(sent).toEqual([])
    const plus8 = (ms: number) => {
      const d = new Date(ms + 8 * 3_600_000)
      return { hour: d.getUTCHours(), time: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` }
    }
    await sweeper({ timeZone: 'UTC', memberClock: plus8 }).runOnce()
    expect(sent).toEqual([LIFE_CHECKIN_TEXT])
    expect(await buildButlerLifeCockpitCard({ archive: a })()).toContain('今天 21:05已发出心境签到')
  })

  it('今天已记过心境就不问;过了窗口(22 点)不补', async () => {
    clock = at('2026-10-20T20:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await a.appendRecord({ stream: 'mind.mood', fields: { mood: 7 }, source: { kind: 'user' } })
    clock = at('2026-10-20T21:20:00')
    await sweeper().runOnce()
    expect(sent).toEqual([])

    clock = at('2026-10-21T22:15:00')
    await sweeper().runOnce()
    expect(sent).toEqual([])
  })

  it('推送型提醒按 id 只推一次;非推送型不推', async () => {
    clock = at('2026-10-18T12:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    for (const d of ['2026-10-16', '2026-10-17', '2026-10-18']) {
      await a.appendRecord({ stream: 'mind.mood', fields: { mood: 3 }, at: d, source: { kind: 'user' } })
    }
    await a.appendRecord({ stream: 'health.workout', fields: { type: '跑步', minutes: 30 }, at: '2026-10-10', source: { kind: 'user' } })
    const s = sweeper()
    await s.runOnce()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('【心境与精力】')
    expect(sent[0]).not.toContain('训练') // health-no-workout 是非推送型
    await s.runOnce()
    expect(sent).toHaveLength(1)
  })

  it('签到没排上队(落盘失败):不记已发,窗口内下一轮再试', async () => {
    clock = at('2026-10-20T21:05:00')
    await archiveFor().ensureRegistry()
    pushResult = { delivered: false, reason: 'send_failed' }
    const s = sweeper()
    await s.runOnce()
    clock = at('2026-10-20T21:20:00')
    await s.runOnce()
    expect(sent).toEqual([LIFE_CHECKIN_TEXT, LIFE_CHECKIN_TEXT])
  })

  it('提醒投递失败也记为已交出(outbox 会重投),不每 15 分钟重推', async () => {
    clock = at('2026-10-18T12:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    for (const d of ['2026-10-16', '2026-10-17', '2026-10-18']) {
      await a.appendRecord({ stream: 'mind.mood', fields: { mood: 3 }, at: d, source: { kind: 'user' } })
    }
    pushResult = { delivered: false, reason: 'unknown_member' }
    const s = sweeper()
    await s.runOnce()
    clock = at('2026-10-18T12:15:00')
    await s.runOnce()
    expect(sent).toHaveLength(1)
  })

  it('周一推上周回顾,落 reviews/;同一周不重复;上周没记录就不发', async () => {
    clock = at('2026-10-14T12:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await a.appendRecord({ stream: 'health.weight', fields: { kg: 72 }, source: { kind: 'user' } })
    await a.appendRecord({ stream: 'finance.tx', fields: { amount: 30, direction: '支出', category: '餐饮' }, source: { kind: 'user' } })
    clock = at('2026-10-19T09:30:00') // 周一
    const s = sweeper()
    await s.runOnce()
    const review = sent.find((t) => t.includes('生活档案小结'))
    expect(review).toBeDefined()
    expect(review).toContain('10-12 ~ 10-18')
    expect(review).toContain('健康:本周记了 1 条')
    expect(existsSync(join(root, 'user', 'u1', 'life', 'reviews', '2026-W42.md'))).toBe(true)
    expect(readFileSync(join(root, 'user', 'u1', 'life', 'reviews', '2026-W42.md'), 'utf8')).toContain('数字由代码计算')
    const n = sent.length
    await s.runOnce()
    expect(sent.length).toBe(n)

    // 下一周一,上周一条都没有 ⇒ 不发
    clock = at('2026-10-26T10:00:00')
    await sweeper().runOnce()
    expect(sent.filter((t) => t.includes('生活档案小结'))).toHaveLength(1)
  })
})

describe('档案文件读不出来', () => {
  /** chmod 用例只在权限位真的拦得住读的地方跑(Windows 不认 POSIX 位,root 无视它)。 */
  const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0
  /**
   * 把文件换成同名目录:读它得到 EISDIR——文件在、但读不出来。原文件挪到一旁,
   * 返回的恢复函数把它放回去(「修好」之后内容还在)。
   */
  const blockWithDir = (userId: string, ...rel: string[]) => {
    const p = join(root, 'user', userId, 'life', ...rel)
    const aside = `${p}.aside`
    if (existsSync(p)) renameSync(p, aside)
    mkdirSync(p, { recursive: true })
    return () => {
      rmSync(p, { recursive: true, force: true })
      if (existsSync(aside)) renameSync(aside, p)
    }
  }
  const capture = () => {
    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = []
    const logger = {
      info: () => {},
      error: () => {},
      debug: () => {},
      warn: (msg: string, meta?: Record<string, unknown>) => warns.push({ msg, ...(meta ? { meta } : {}) }),
    } as never
    return { warns, logger, failed: () => warns.filter((w) => w.msg === 'butler life: member sweep failed') }
  }
  const idx = async () => '【知识库索引】x'

  it('驾驶舱卡:登记表读不到 → 不出卡、记一次日志,别的卡照常', async () => {
    clock = at('2026-10-20T10:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    const warns: Array<Record<string, unknown> | undefined> = []
    const card = buildButlerLifeCockpitCard({ archive: a, logger: { warn: (_m, meta) => warns.push(meta) } })
    expect(await card()).toContain('【生活档案】')
    const restore = blockWithDir('u1', 'registry.json')
    expect(await card()).toBeNull()
    expect(await card()).toBeNull()
    expect(warns).toHaveLength(1) // 每轮都会调,只记一次
    expect(String(warns[0]?.err)).toContain('生活档案文件 registry.json 读不出来')
    expect(await composeStableCards(idx, card)()).toBe('【知识库索引】x')
    // 修好之后卡回来
    restore()
    expect(await card()).toContain('【生活档案】')
  })

  // 评审实测:今天的 state.json 已经算过(心境还没记录)→ 另一本的文件坏了 → 记一条心境,
  // 落盘成功但重算失败。留着旧 state.json 的话,卡会一直说心境「暂无记录」。
  it('驾驶舱卡:写入后重算失败 → 不拿写入之前的旧状态说「暂无记录」;修好后卡上有这条', async () => {
    clock = at('2026-10-20T10:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    const card = buildButlerLifeCockpitCard({ archive: a })
    const mindLine = (text: string | null) => text?.split('\n').find((l) => l.includes('心境与精力')) ?? ''
    expect(mindLine(await card())).toContain('暂无记录') // 夹具自检:旧状态确实说没记过
    const restore = blockWithDir('u1', 'finance', 'dossier.json')
    await a.appendRecord({ stream: 'mind.mood', fields: { mood: 6 }, source: { kind: 'user' } })
    expect(await card()).toBeNull()
    restore()
    const healed = mindLine(await card())
    expect(healed).toContain('最近记录 10-20')
    expect(healed).not.toContain('暂无记录')
  })

  it('驾驶舱卡:换日重算时有流水读不到 → 不出卡,不拿空流水算一张「暂无记录」的卡', async () => {
    clock = at('2026-10-20T10:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await a.appendRecord({ stream: 'health.weight', fields: { kg: 72 }, source: { kind: 'user' } })
    blockWithDir('u1', 'health', 'weight.jsonl')
    clock = at('2026-10-21T08:00:00')
    const card = buildButlerLifeCockpitCard({ archive: archiveFor() })
    expect(await card()).toBeNull()
    expect(await composeStableCards(idx, card)()).toBe('【知识库索引】x')
  })

  // state.json 是派生的:它自己读不出来不等于档案读不出来,重算一份就是真话。
  it.skipIf(!canDenyRead)('驾驶舱卡:只有 state.json 读不到 → 从流水重算,卡照常', async () => {
    clock = at('2026-10-20T10:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await a.appendRecord({ stream: 'health.weight', fields: { kg: 72 }, source: { kind: 'user' } })
    const file = join(root, 'user', 'u1', 'life', 'state.json')
    chmodSync(file, 0o000)
    const text = await buildButlerLifeCockpitCard({ archive: a })()
    expect(text).toContain('最近记录 10-20')
    expect(JSON.parse(readFileSync(file, 'utf8')).today).toBe('2026-10-20') // 重算把它重写成可读的了
  })

  it('扫描:一位成员的档案读不到 → 记日志跳过他(什么都不推),别的成员照常,下一轮不崩', async () => {
    clock = at('2026-10-20T21:10:00')
    await archiveFor('u1').ensureRegistry()
    await archiveFor('u2').ensureRegistry()
    const restore = blockWithDir('u1', 'career', 'project.jsonl')
    const pushed: Array<[string, string]> = []
    const { logger, failed } = capture()
    const s = new ButlerLifeSweeper({
      memoryRoot: root,
      timeZone: TZ,
      now: () => clock,
      logger,
      push: async (userId, text) => {
        pushed.push([userId, text])
        return { delivered: true }
      },
    })
    await s.runOnce()
    // u1 排在前面、先失败:u2 的签到照发,u1 一条都没有(不会拿空档案去问「今天怎么样」)
    expect(pushed).toEqual([['u2', LIFE_CHECKIN_TEXT]])
    const skipped = failed()
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.meta).toMatchObject({ userId: 'u1' })
    expect(String(skipped[0]!.meta?.err)).toContain('生活档案文件 career/project.jsonl 读不出来')
    // 没有为 u1 写任何记账:修好之前不会记成「今天问过了」
    expect(existsSync(join(root, 'user', 'u1', 'life', 'push-state.json'))).toBe(false)

    clock = at('2026-10-20T21:25:00')
    await s.runOnce()
    expect(pushed).toHaveLength(1)
    expect(failed()).toHaveLength(2)

    // 修好之后这位成员恢复正常
    restore()
    clock = at('2026-10-20T21:40:00')
    await s.runOnce()
    expect(pushed).toEqual([['u2', LIFE_CHECKIN_TEXT], ['u1', LIFE_CHECKIN_TEXT]])
  })

  it('扫描:登记表读不到同样是跳过并记日志,不是当成「没启用」悄悄略过', async () => {
    clock = at('2026-10-20T21:10:00')
    await archiveFor('u1').ensureRegistry()
    blockWithDir('u1', 'registry.json')
    const { logger, failed } = capture()
    await sweeper({ logger }).runOnce()
    expect(sent).toEqual([])
    expect(failed()).toHaveLength(1)
  })

  // `user/` 下散落的普通文件不是成员。读它底下的登记表是 ENOTDIR——读失败如实报错之后,
  // 不过滤的话每 15 分钟一条「成员扫描失败」的假警告。
  it('扫描:user/ 下的普通文件(.DS_Store)不当成成员,不产生警告', async () => {
    clock = at('2026-10-20T21:10:00')
    await archiveFor('u1').ensureRegistry()
    writeFileSync(join(root, 'user', '.DS_Store'), 'x')
    writeFileSync(join(root, 'user', 'notes.txt'), 'x')
    const { logger, warns } = capture()
    await sweeper({ logger }).runOnce()
    expect(sent).toEqual([LIFE_CHECKIN_TEXT])
    expect(warns).toEqual([])
  })

  // 评审实测:push-state.json 读不到被当成「还没记过账」→ 签到照发 → 记账写不回去(路径上是
  // 目录)→ 下一轮又当成没发过。窗口内每 15 分钟问一遍「今天过得怎么样」。
  it('扫描:记账文件读不到 → 跳过这位成员并记日志,不当成没推过再推一遍', async () => {
    clock = at('2026-10-20T21:10:00')
    await archiveFor('u1').ensureRegistry()
    const restore = blockWithDir('u1', 'push-state.json')
    const { logger, failed } = capture()
    const s = sweeper({ logger })
    await s.runOnce()
    clock = at('2026-10-20T21:25:00')
    await s.runOnce()
    expect(sent).toEqual([])
    expect(failed()).toHaveLength(2)
    expect(failed()[0]!.meta).toMatchObject({ userId: 'u1' })
    expect(String(failed()[0]!.meta?.err)).toMatch(/^生活档案文件 push-state\.json 读不出来\(E[A-Z]+\)$/)

    restore()
    clock = at('2026-10-20T21:40:00')
    await s.runOnce()
    expect(sent).toEqual([LIFE_CHECKIN_TEXT])
  })

  it('扫描:还没有记账文件仍然是「没推过」,照常推', async () => {
    clock = at('2026-10-20T21:10:00')
    await archiveFor('u1').ensureRegistry()
    expect(existsSync(join(root, 'user', 'u1', 'life', 'push-state.json'))).toBe(false)
    await sweeper().runOnce()
    expect(sent).toEqual([LIFE_CHECKIN_TEXT])
  })

  // 实测(2026-12-30):目录只读时记账读得到(或还没有)、但写不进去,3 轮扫描发了 3 次签到。
  // 磁盘满是同一种情形。没写成的账留在内存里,下一轮不重推,并继续试着写。
  it.skipIf(!canDenyRead)('扫描:记账写不进去 → 这一轮记日志,之后不重推;能写了就补上', async () => {
    clock = at('2026-10-20T20:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await a.recomputeState() // 今天的 state.json 已在盘上:之后重算内容不变,不需要写盘
    const lifeDir = join(root, 'user', 'u1', 'life')
    const { logger, failed } = capture()
    const s = sweeper({ logger })
    chmodSync(lifeDir, 0o500)
    try {
      for (const t of ['21:10', '21:25', '21:40']) {
        clock = at(`2026-10-20T${t}:00`)
        await s.runOnce()
      }
    } finally {
      chmodSync(lifeDir, 0o700)
    }
    expect(sent).toEqual([LIFE_CHECKIN_TEXT]) // 只问一次
    expect(failed()).toHaveLength(3) // 每一轮都如实记下「账没写成」
    expect(existsSync(join(lifeDir, 'push-state.json'))).toBe(false)

    clock = at('2026-10-20T21:55:00')
    await s.runOnce()
    expect(sent).toHaveLength(1)
    expect(failed()).toHaveLength(3)
    const ps = JSON.parse(readFileSync(join(lifeDir, 'push-state.json'), 'utf8'))
    expect(ps.checkin).toMatchObject({ lastSentDate: '2026-10-20', lastSentTime: '21:10' })
  })

  // 内存里的欠账只在「盘上还没有这份账」时有意义。盘上一旦有了同样的内容、或者档案整个没了,
  // 就得放下——否则之后有人手工清空记账文件,会被内存里的旧账盖回去。
  describe('内存欠账的了结', () => {
    const lifeDir = () => join(root, 'user', 'u1', 'life')
    /** 造出欠账:签到推出去了,记账没写成。返回这台扫描器。 */
    const owing = async () => {
      clock = at('2026-10-20T20:00:00')
      const a = archiveFor()
      await a.ensureRegistry()
      await a.recomputeState()
      const s = sweeper()
      chmodSync(lifeDir(), 0o500)
      try {
        clock = at('2026-10-20T21:10:00')
        await s.runOnce()
      } finally {
        chmodSync(lifeDir(), 0o700)
      }
      expect(sent).toEqual([LIFE_CHECKIN_TEXT])
      expect(existsSync(join(lifeDir(), 'push-state.json'))).toBe(false)
      return s
    }

    it.skipIf(!canDenyRead)('盘上被恢复成同样的账 → 欠账了结;之后手工清空记账,不会被旧账盖回去', async () => {
      const s = await owing()
      const file = join(lifeDir(), 'push-state.json')
      writeFileSync(file, `${JSON.stringify({ checkin: { lastSentDate: '2026-10-20', lastSentTime: '21:10' } }, null, 2)}\n`)
      clock = at('2026-10-20T21:25:00')
      await s.runOnce()
      expect(sent).toHaveLength(1)
      // 运维清空记账:意思就是「当作没推过」。照盘上的来,签到再问一次。
      rmSync(file)
      clock = at('2026-10-20T21:40:00')
      await s.runOnce()
      expect(sent).toEqual([LIFE_CHECKIN_TEXT, LIFE_CHECKIN_TEXT])
      expect(JSON.parse(readFileSync(file, 'utf8')).checkin.lastSentTime).toBe('21:40')
    })

    it.skipIf(!canDenyRead)('档案整个删掉又重建 → 旧欠账不带进新档案', async () => {
      const s = await owing()
      rmSync(lifeDir(), { recursive: true })
      clock = at('2026-10-20T21:25:00')
      await s.runOnce() // 没有登记表:什么都不做
      expect(sent).toHaveLength(1)
      await archiveFor().ensureRegistry()
      clock = at('2026-10-20T21:40:00')
      await s.runOnce()
      expect(sent).toEqual([LIFE_CHECKIN_TEXT, LIFE_CHECKIN_TEXT])
      expect(JSON.parse(readFileSync(join(lifeDir(), 'push-state.json'), 'utf8')).checkin.lastSentTime).toBe('21:40')
    })
  })

  // 记账文件只给卡贡献一行「今天已发出签到」:它读不到时不该丢掉整张卡。
  it('驾驶舱卡:记账文件读不到 → 照常出卡,只是不带签到提示,记一次日志', async () => {
    clock = at('2026-10-20T21:10:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await sweeper().runOnce()
    const warns: string[] = []
    const card = buildButlerLifeCockpitCard({ archive: a, logger: { warn: (msg) => warns.push(msg) } })
    expect(await card()).toContain('今天 21:10已发出心境签到') // 夹具自检
    const restore = blockWithDir('u1', 'push-state.json')
    for (let i = 0; i < 2; i++) {
      const text = await card()
      expect(text).toContain('【生活档案】')
      expect(text).not.toContain('已发出心境签到')
    }
    expect(warns).toEqual(['butler life cockpit card: push state unreadable, check-in hint omitted'])
    restore()
    expect(await card()).toContain('今天 21:10已发出心境签到')
  })

  // 提醒先推、记账在最后。周回顾要再读一遍档案:它读失败时,前面已经交出去的提醒也得记下,
  // 否则修好之后同一条提醒会原样再推一遍。
  it('扫描:提醒推出去之后周回顾读失败 → 提醒照样记账,修好后不重推', async () => {
    clock = at('2026-10-14T12:00:00')
    const a = archiveFor()
    await a.ensureRegistry()
    await a.appendRecord({ stream: 'health.weight', fields: { kg: 72 }, source: { kind: 'user' } })
    for (const d of ['2026-10-16', '2026-10-17', '2026-10-18']) {
      clock = at(`${d}T12:00:00`)
      await a.appendRecord({ stream: 'mind.mood', fields: { mood: 3 }, source: { kind: 'user' } })
    }
    clock = at('2026-10-19T09:30:00') // 周一,回顾到点
    const { logger, failed } = capture()
    let restore: (() => void) | undefined
    const s = new ButlerLifeSweeper({
      memoryRoot: root,
      timeZone: TZ,
      now: () => clock,
      logger,
      push: async (_u, text) => {
        sent.push(text)
        // 提醒交出去的那一刻文件坏掉:重算已经过了,周回顾还没读
        if (!restore) restore = blockWithDir('u1', 'health', 'weight.jsonl')
        return { delivered: true }
      },
    })
    await s.runOnce()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('【心境与精力】')
    expect(failed()).toHaveLength(1)
    const ps = JSON.parse(readFileSync(join(root, 'user', 'u1', 'life', 'push-state.json'), 'utf8'))
    expect(ps.alertsSent).toHaveLength(1)
    expect(ps.reviewWeek).toBeUndefined() // 回顾没发成,不记成发过

    restore!()
    clock = at('2026-10-19T09:45:00')
    await s.runOnce()
    expect(sent.filter((t) => t.includes('【心境与精力】'))).toHaveLength(1)
    expect(sent.filter((t) => t.includes('生活档案小结'))).toHaveLength(1)
  })
})
