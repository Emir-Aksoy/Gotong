/**
 * 记忆出口的盘上状态:每位成员一个目录 `<space>/butler/egress/user/<id>/`,三个文件。
 *
 *   policy.json   成员定的规则(哪些来源放行 / 先问 / 拒绝)
 *   state.json    「先问」的运行状态:开着的窗口、待批、冷却、当天申请次数
 *   access.jsonl  访问记录,每次工具调用一行;超过大小上限轮转成 `.1`
 *
 * 这个目录**不在记忆树下**:出口对成员的记忆只读,自己的状态另放,所以「一轮搜索加读取
 * 之后成员记忆目录逐字节不变」是结构上成立的,不靠小心。
 *
 * 失败方向:
 *   - 规则读不出来(文件坏了、权限不对)⇒ 当作没开启。只有文件不存在才是「还没设」,
 *     但两者对外的结果一样:全部拒绝。
 *   - 状态读不出来 ⇒ 没有任何窗口(「先问」的来源一律不可搜)。
 *   - 访问记录写不进去 ⇒ {@link EgressStore.appendLog} 返回 false,调用方不交出内容。
 *
 * 一位成员的写入走一条串行链:规则保存、窗口开关、记录追加互不踩。
 */

import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic, type Logger } from '@gotong/core'
import {
  checkEgressPolicyInput,
  egressPolicyOff,
  egressVerdict,
  readEgressPolicy,
  type EgressPolicy,
  type EgressPolicyCheck,
} from '@gotong/personal-butler'
import { ownerDir } from '@gotong/service-memory-file'

/** 访问记录超过这个大小就轮转(保留一份 `.1`)。 */
export const EGRESS_LOG_ROTATE_BYTES = 4 * 1024 * 1024
/** 记录里问题最多留多少个字。问题是外部 agent 写的,只留够成员认出「它在查什么」的长度。 */
export const EGRESS_LOG_QUERY_CHARS = 200
/** 记录里一个条目 id 最多留多少个字。读取时的 id 是对方传来的,不能让它把一行撑大。 */
export const EGRESS_LOG_ID_CHARS = 120
/** 控制字符、行分隔符、落单的代理项:写进 JSON 每个要转义成六个字节,只会把行撑大。 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|[\ud800-\udfff]/gu
const clip = (text: string, max: number): string => [...text.replace(UNPRINTABLE, ' ')].slice(0, max).join('')
const STATE_VERSION = 1

export interface EgressLogRow {
  /** ISO 时间。 */
  at: string
  /** 钥匙的凭证 id。 */
  key: string
  /** 钥匙的名字(成员起的)。 */
  label: string
  tool: string
  /** 这次调用实际涉及的来源。 */
  sources: string[]
  query?: string
  /** 命中或读取的条目 id。 */
  ids?: string[]
  /** 交给对方的正文字节数。没交出内容时是 0。 */
  bytes: number
  /**
   * 这次调用从钥匙的每日额度里扣了多少。只有过了限量、真正执行了的调用才有——每次至少扣一个
   * 最小值(哪怕什么都没交出),所以一把钥匙一天能留下的行数有上限,刷不满记录。
   */
  cost?: number
  outcome: string
}

/** 一条待批:哪把钥匙想读哪个来源。`itemId` 是收件箱里那一项(也是挂起任务的 id)。 */
export interface EgressPendingAsk {
  itemId: string
  key: string
  source: string
  askedAt: number
}

export interface EgressState {
  version: typeof STATE_VERSION
  /** 开着的窗口:钥匙 → 来源 → 到期时间。 */
  windows: Record<string, Record<string, number>>
  pending: EgressPendingAsk[]
  /** 被拒绝后的冷却:钥匙 → 来源 → 冷却到什么时候。 */
  cooldowns: Record<string, Record<string, number>>
  /** 当天申请次数:钥匙 → { 日期, 次数 }。 */
  asks: Record<string, { day: string; count: number }>
}

export const emptyEgressState = (): EgressState => ({
  version: STATE_VERSION,
  windows: {},
  pending: [],
  cooldowns: {},
  asks: {},
})

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT'

/** 嵌套的「钥匙 → 来源 → 时间」表,只留形状对的项。 */
function readTimes(raw: unknown): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  if (!isRecord(raw)) return out
  for (const [key, inner] of Object.entries(raw)) {
    if (!isRecord(inner)) continue
    const row: Record<string, number> = {}
    for (const [source, t] of Object.entries(inner)) {
      if (typeof t === 'number' && Number.isFinite(t)) row[source] = t
    }
    if (Object.keys(row).length > 0) out[key] = row
  }
  return out
}

function readState(raw: unknown): EgressState {
  if (!isRecord(raw) || raw.version !== STATE_VERSION) return emptyEgressState()
  const pending: EgressPendingAsk[] = []
  for (const p of Array.isArray(raw.pending) ? raw.pending : []) {
    if (
      isRecord(p) && typeof p.itemId === 'string' && typeof p.key === 'string' &&
      typeof p.source === 'string' && typeof p.askedAt === 'number'
    ) pending.push({ itemId: p.itemId, key: p.key, source: p.source, askedAt: p.askedAt })
  }
  const asks: EgressState['asks'] = {}
  if (isRecord(raw.asks)) {
    for (const [key, v] of Object.entries(raw.asks)) {
      if (isRecord(v) && typeof v.day === 'string' && typeof v.count === 'number') asks[key] = { day: v.day, count: v.count }
    }
  }
  return { version: STATE_VERSION, windows: readTimes(raw.windows), pending, cooldowns: readTimes(raw.cooldowns), asks }
}

/**
 * 除了 `keep` 认可的来源,窗口和待批都作废。返回有没有改动。
 * 冷却和当天次数不动:它们只会让访问更少。
 */
function voidAsksExcept(state: EgressState, keep: (source: string) => boolean): boolean {
  let dirty = false
  for (const [key, row] of Object.entries(state.windows)) {
    for (const source of Object.keys(row)) {
      if (keep(source)) continue
      delete row[source]
      dirty = true
    }
    if (Object.keys(row).length === 0) delete state.windows[key]
  }
  const kept = state.pending.filter((p) => keep(p.source))
  if (kept.length !== state.pending.length) {
    state.pending = kept
    dirty = true
  }
  return dirty
}

export interface EgressStoreOptions {
  /** `<space>/butler/egress`(见 `butlerEgressRoot`)。 */
  rootDir: string
  logger: Logger
  now?: () => number
}

export class EgressStore {
  private readonly rootDir: string
  private readonly logger: Logger
  private readonly now: () => number
  private readonly chains = new Map<string, Promise<unknown>>()

  constructor(opts: EgressStoreOptions) {
    this.rootDir = opts.rootDir
    this.logger = opts.logger
    this.now = opts.now ?? (() => Date.now())
  }

  /** `ownerDir` 会校验 id(拒绝路径穿越),所以每个入口都先过它。 */
  private dir(userId: string): string {
    return ownerDir(this.rootDir, { kind: 'user', id: userId })
  }

  private serial<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(userId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const tail = next.catch(() => undefined)
    this.chains.set(userId, tail)
    void tail.then(() => {
      if (this.chains.get(userId) === tail) this.chains.delete(userId)
    })
    return next
  }

  private async readJson(file: string): Promise<unknown> {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as unknown
    } catch (err) {
      // 不存在 = 还没设过;其余(读不了、解析不了)记一笔。两种对外都按「没有」处理——
      // 这里的「没有」永远意味着更少的访问,所以往这个方向失败是安全的。
      if (!missing(err)) this.logger.warn('memory egress: file unreadable, treated as absent', { file, err: String(err) })
      return null
    }
  }

  private async writeJson(userId: string, name: string, value: unknown): Promise<void> {
    const dir = this.dir(userId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFileAtomic(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 0o600)
  }

  async readPolicy(userId: string): Promise<EgressPolicy> {
    const raw = await this.readJson(join(this.dir(userId), 'policy.json'))
    return raw === null ? egressPolicyOff() : readEgressPolicy(raw)
  }

  /**
   * 校验通过才落盘;不通过原样返回原因,盘上的规则不变。
   *
   * 只有保存前后**都**是「先问」的来源,上面的窗口和待批才留着,其余作废(总开关关掉 ⇒ 全部
   * 作废)。否则成员同意之后改成拒绝、半小时内又改回先问,那个窗口会原样复活——对方不用再申请
   * 就能读。两头都查,是因为离开「先问」那次的清理可能没写成。
   *
   * 清理写不成时:没有来源要新变成「先问」就照样保存规则——成员要关掉出口,不能被一个状态文件
   * 挡住,旧窗口在非「先问」的来源上不起作用,下次变回「先问」时还会再清一遍。有来源要新变成
   * 「先问」就不保存、抛出:那时留着旧窗口等于替成员放行。
   */
  async savePolicy(userId: string, raw: unknown): Promise<EgressPolicyCheck> {
    const checked = checkEgressPolicyInput(raw)
    if (!checked.ok) return checked
    await this.serial(userId, async () => {
      const before = await this.readPolicy(userId)
      const isAsk = (policy: EgressPolicy, source: string): boolean => egressVerdict(policy, source) === 'ask'
      const opensAsk = Object.keys(checked.policy.sources).some((s) => isAsk(checked.policy, s) && !isAsk(before, s))
      try {
        let state: EgressState
        let dirty: boolean
        try {
          state = await this.loadState(userId)
          dirty = voidAsksExcept(state, (s) => isAsk(before, s) && isAsk(checked.policy, s))
        } catch (err) {
          // 状态读不出来:成员正在明确地重设规则,借这一步把它重置成空(没有窗口、没有待批)。
          this.logger.warn('memory egress: state unreadable on policy save, reset', { userId, err: String(err) })
          state = emptyEgressState()
          dirty = true
        }
        if (dirty) await this.writeJson(userId, 'state.json', state)
      } catch (err) {
        if (opensAsk) throw err
        this.logger.warn('memory egress: could not clear windows on policy save', { userId, err: String(err) })
      }
      await this.writeJson(userId, 'policy.json', checked.policy)
    })
    return checked
  }

  /** 宽松地读:读不出来按空状态算(没有窗口 ⇒ 更少的访问)。只用于「现在能读什么」。 */
  async readState(userId: string): Promise<EgressState> {
    return readState(await this.readJson(join(this.dir(userId), 'state.json')))
  }

  /**
   * 严格地读,给「读-改-写」用:只有文件不存在才算空。读不了、解析不了都抛出——空状态里
   * 没有冷却、没有当天次数,把它当真再写回去,就把这两道限制清零了。
   */
  private async loadState(userId: string): Promise<EgressState> {
    let text: string
    try {
      text = await readFile(join(this.dir(userId), 'state.json'), 'utf8')
    } catch (err) {
      if (missing(err)) return emptyEgressState()
      throw err
    }
    return readState(JSON.parse(text) as unknown)
  }

  /**
   * 读-改-写一次状态,整个过程在这位成员的串行链上。`write: false` 表示不必写。
   *
   * `change` 可以是异步的(「先问」要在同一段里核对、建待批项、再记下它)。**里面不能再调本
   * store 的任何方法**:它们排在同一条链上,等的正是这一段结束。
   *
   * 状态文件在但读不出来时抛出(见 {@link loadState}),调用方按「现在办不了」处理。
   */
  async updateState<T>(
    userId: string,
    change: (state: EgressState) => { write: boolean; result: T } | Promise<{ write: boolean; result: T }>,
  ): Promise<T> {
    return this.serial(userId, async () => {
      const state = await this.loadState(userId)
      const { write, result } = await change(state)
      if (write) await this.writeJson(userId, 'state.json', state)
      return result
    })
  }

  /**
   * 追加一行访问记录。**返回写没写成**——出口据此决定交不交内容(留不下记录就不放行)。
   *
   * `entry` 可以是一个函数,轮到这一行时才调:它和 {@link savePolicy} 排在同一条链上,所以在里面
   * 读到的规则就是此刻的规则,要么保存还没开始、要么已经存完。它抛出按没写成算。**里面不能再调
   * 本 store 排队的方法**(`readPolicy` / `readState` 不排队,可以)。
   */
  async appendLog(
    userId: string,
    entry: Omit<EgressLogRow, 'at'> | (() => Promise<Omit<EgressLogRow, 'at'>>),
  ): Promise<boolean> {
    return this.serial(userId, async () => {
      try {
        const row = typeof entry === 'function' ? await entry() : entry
        const dir = this.dir(userId)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const file = join(dir, 'access.jsonl')
        try {
          if ((await stat(file)).size > EGRESS_LOG_ROTATE_BYTES) await rename(file, `${file}.1`)
        } catch (err) {
          if (!missing(err)) throw err
        }
        const line: EgressLogRow = {
          at: new Date(this.now()).toISOString(),
          ...row,
          ...(row.query !== undefined ? { query: clip(row.query, EGRESS_LOG_QUERY_CHARS) } : {}),
          ...(row.ids !== undefined ? { ids: row.ids.map((id) => clip(id, EGRESS_LOG_ID_CHARS)) } : {}),
        }
        await appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 })
        return true
      } catch (err) {
        this.logger.warn('memory egress: access log append failed', { userId, err: String(err) })
        return false
      }
    })
  }

  /** 最近的记录,新的在前。读当前文件,不够再读轮转出去的那份。 */
  async readLog(userId: string, limit = 50): Promise<EgressLogRow[]> {
    const dir = this.dir(userId)
    const rows: EgressLogRow[] = []
    for (const name of ['access.jsonl', 'access.jsonl.1']) {
      if (rows.length >= limit) break
      let raw: string
      try {
        raw = await readFile(join(dir, name), 'utf8')
      } catch (err) {
        if (!missing(err)) this.logger.warn('memory egress: access log unreadable', { userId, err: String(err) })
        continue
      }
      const lines = raw.split('\n').filter(Boolean).reverse()
      for (const line of lines) {
        if (rows.length >= limit) break
        try {
          const row = JSON.parse(line) as EgressLogRow
          if (isRecord(row) && typeof row.at === 'string' && typeof row.key === 'string') rows.push(row)
        } catch {
          // 断电留下的半行:跳过,不让一行坏数据挡住整份记录。
        }
      }
    }
    return rows
  }

  /**
   * 一把钥匙在某一天已经用掉多少额度(各行 `cost` 之和)。重启后用它把当天用量接回来——每日
   * 上限不能因为进程重启就清零。`day` 是记录里 ISO 时间的日期前缀(UTC 日)。
   */
  async spentOn(userId: string, key: string, day: string): Promise<number> {
    const dir = this.dir(userId)
    let total = 0
    for (const name of ['access.jsonl', 'access.jsonl.1']) {
      let raw: string
      try {
        raw = await readFile(join(dir, name), 'utf8')
      } catch (err) {
        if (missing(err)) continue
        // 记录在但读不出来:算不出今天用了多少,就按用完算——宁可今天不给,也不让上限失效。
        this.logger.warn('memory egress: access log unreadable, daily budget treated as spent', { userId, err: String(err) })
        return Number.POSITIVE_INFINITY
      }
      for (const line of raw.split('\n')) {
        if (!line.includes(day)) continue
        try {
          const row = JSON.parse(line) as EgressLogRow
          if (row.key === key && typeof row.at === 'string' && row.at.startsWith(day)) {
            // 老格式的行(没有 cost)按交出的字节算。
            const spent = typeof row.cost === 'number' ? row.cost : row.bytes
            if (typeof spent === 'number' && Number.isFinite(spent) && spent > 0) total += spent
          }
        } catch {
          // 半行,跳过。
        }
      }
    }
    return total
  }
}
