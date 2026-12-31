/**
 * 记忆出口的「先问」:外部 agent 申请读一个成员设成「先问」的来源,成员在自己的飞书或
 * `/me` 收件箱里决定;同意后给**这把钥匙 × 这个来源**开一个短窗口,到点自动关闭。
 *
 * 走的是现成的审批通道(管家的敏感动作、hub 管家的二次确认走的都是它):申请被挂成收件箱
 * 里的一项、任务挂起,成员的决定经 `HostInboxService.resolve` 把任务恢复回这里。这里不发明
 * 第二套审批,也不发明第二种短码。
 *
 * # 这条路上不带什么
 *
 * - **不走模型**:申请、建项、发消息、开窗口全是确定性代码。
 * - **不带外部 agent 的自由文本**:它只能给出一个来源 id,先对固定名单核对过才往下走。待批项
 *   和消息里的字只有三种——固定句子、钥匙的名字(成员自己起的,用时再洗一遍)、来源的中文名。
 *   外部 agent 没有任何办法往成员的聊天窗里塞一句自己写的话。
 * - **不带记忆正文**:任务的入参是 {成员, 钥匙, 钥匙名, 来源},结果是 {granted, outcome}。
 *
 * # 为什么消息里不直接写短码
 *
 * 给成员的推送会记进阿同的会话窗(那是「阿同说过的话」)。短码是带密钥的指纹,设计上阿同
 * 自己算不出来;把它写进推送,等于把它交到阿同的上下文里。所以这里与管家的待批通知同一种
 * 写法:只说有一项待定,请成员发 `/inbox` 看——短码只出现在 `/inbox` 的回复里。
 *
 * # 防打扰、防滥用
 *
 * 同一把钥匙 × 同一个来源同时只有一条待批;被拒绝后冷却一小时;每把钥匙每天(成员本地日)
 * 最多发起六次;成员本地 22:00–07:00 不建项、不发消息;待批超过两小时才被同意,不开窗口。
 * 这几条都在成员的状态文件的同一段串行读写里核对,两个并发的申请不会各建一项。
 *
 * # 两道防伪造
 *
 * hub 上任何参与者都能往一个能力派任务。所以:
 * 1. `onTask` 只接受本进程里 `request()` 刚发出的那一张票(一次性、只在内存里),别的派发
 *    直接失败,**不建待批项**——否则谁都能往别人的收件箱里塞一条「想读你的档案」。
 * 2. `onResume` 只在状态文件里确有这条待批时才开窗口。那条记录只有 `request()` 会写。
 */

import { randomUUID } from 'node:crypto'
import {
  SuspendTaskError,
  type Hub,
  type Logger,
  type Participant,
  type ParticipantId,
  type Task,
  type TaskResult,
} from '@gotong/core'
import { cleanEgressKeyLabel } from '@gotong/identity'
import { NEVER_RESUME_AT, type InboxItem, type InboxStore } from '@gotong/inbox'
import { egressSourceLabel, egressVerdict } from '@gotong/personal-butler'
import { sanitizeApprovalText } from './approval-text.js'
import { inQuietHours, nextMorningMs } from './butler-push-gate.js'
import type { ButlerPushResult } from './butler-reachable.js'
import type { EgressAccessRequester } from './memory-egress-server.js'
import type { EgressCaller, EgressResult, MemoryEgressService } from './memory-egress-service.js'
import { DEFAULT_TZ_OFFSET_MIN, memberLocalNow } from './personal-butler-proactive.js'

export const EGRESS_ASK_CAPABILITY = 'gotong.memory-egress.ask/v1'
export const EGRESS_ASK_PARTICIPANT_ID = 'gotong:memory-egress-ask'
/** 待批项上的 `source` 标签。 */
export const EGRESS_ASK_SOURCE = 'memory-egress'
/** 同意后窗口开多久。 */
export const EGRESS_WINDOW_MS = 30 * 60_000
/** 待批多久之后再同意就不算数了。 */
export const EGRESS_ASK_TTL_MS = 2 * 60 * 60_000
/** 被拒绝后多久之内不再发起。 */
export const EGRESS_DENY_COOLDOWN_MS = 60 * 60_000
/** 每把钥匙每天(成员本地日)最多发起几次。 */
export const EGRESS_ASKS_PER_DAY = 6

const TOOL = 'request_access'
const DAY_MS = 24 * 60 * 60_000

interface EgressAskPayload {
  userId: string
  credentialId: string
  label: string
  source: string
  ticket: string
}

/** 任务入参要过一遍 JSON(挂起、重启、恢复),所以每次用之前都重新核对形状。 */
function parsePayload(raw: unknown): EgressAskPayload {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  for (const field of ['userId', 'credentialId', 'label', 'source', 'ticket'] as const) {
    if (typeof p[field] !== 'string' || p[field] === '') throw new Error(`memory egress ask: payload.${field} is missing`)
  }
  if (egressSourceLabel(p.source as string) === null) throw new Error('memory egress ask: unknown source')
  return p as unknown as EgressAskPayload
}

function extractApproval(state: unknown): { approved: boolean } | null {
  const answer = (state as { answer?: { kind?: unknown; approved?: unknown } } | null)?.answer
  if (answer && typeof answer === 'object' && answer.kind === 'approval' && typeof answer.approved === 'boolean') {
    return { approved: answer.approved }
  }
  return null
}

/** 钥匙的名字放进句子之前再洗一遍:名字是成员起的,但句子的引号是框架的,不能被名字里的引号搅乱。 */
const shownLabel = (label: string): string => sanitizeApprovalText(cleanEgressKeyLabel(label)).trim() || '外部助手'

/** 待批项的标题,也是消息的第一句。只由钥匙名和来源名拼成。 */
export function egressAskTitle(label: string, source: string): string {
  return `外部助手「${shownLabel(label)}」想读你的${egressSourceLabel(source) ?? '记忆'}`
}

const WINDOW_MINUTES = Math.round(EGRESS_WINDOW_MS / 60_000)

export const egressAskPrompt = (label: string, source: string): string =>
  `${egressAskTitle(label, source)}。同意后 ${WINDOW_MINUTES} 分钟内有效。`

/** 发给成员的那一条。不含短码(理由见文件头)。 */
export const egressAskNotice = (label: string, source: string): string =>
  `${egressAskTitle(label, source)}。发 /inbox 查看,再用 /approve 或 /deny 加短码答复;同意后 ${WINDOW_MINUTES} 分钟内有效。`

/** 成员点了同意、却没有放行时发的那一条。`expired` = 等太久了;其余 = 这条申请已经不作数。 */
export const egressAskLapsedNotice = (label: string, source: string, why: 'expired' | 'void'): string =>
  `${egressAskTitle(label, source)}——这条申请${why === 'expired' ? '已过期(超过 2 小时)' : '已失效'},这次没有放行。需要的话让它重新申请。`

type AskStatus = 'pending' | 'granted' | 'denied' | 'quiet_hours' | 'limit_reached'

type AskStep =
  | { status: AskStatus; fresh?: true; itemId?: string; seconds?: number }
  | { status: 'unavailable' }

export interface MemoryEgressApprovalOptions {
  hub: Pick<Hub, 'dispatch'>
  /** 收件箱(与 `/me` 待办、IM `/inbox` 同一个)。 */
  inbox: InboxStore
  service: MemoryEgressService
  /**
   * 给成员本人发一条消息。惰性取:IM 桥在启动的后段才起来。取不到(没接 IM)时不发,
   * 待批项仍在 `/me` 的待办里。
   */
  push?: () => ((userId: string, text: string) => Promise<ButlerPushResult>) | undefined
  /** 成员本地时区(分钟偏移)。与推送闸、主动提醒同一个默认值。 */
  tzOffsetMinutes?: number
  /**
   * 这把钥匙此刻还作数吗(没被吊销、没过期)。成员同意时核对一次:所有者吊销别人的钥匙走的是
   * 凭证管理接口,不经过出口,状态里那条待批还在。不给就不核对。
   */
  keyActive?: (userId: string, credentialId: string) => boolean
  logger: Logger
  now?: () => number
}

export class MemoryEgressApproval implements Participant, EgressAccessRequester {
  readonly kind = 'agent' as const
  readonly id: ParticipantId = EGRESS_ASK_PARTICIPANT_ID
  readonly capabilities: readonly string[] = [EGRESS_ASK_CAPABILITY]

  private readonly now: () => number
  private readonly tz: number
  /** `request()` 发出、`onTask` 还没收走的票。 */
  private readonly tickets = new Set<string>()

  constructor(private readonly opts: MemoryEgressApprovalOptions) {
    this.now = opts.now ?? (() => Date.now())
    this.tz = opts.tzOffsetMinutes ?? DEFAULT_TZ_OFFSET_MIN
  }

  // --- 外部 agent 这一侧:request_access --------------------------------------

  async request(caller: EgressCaller, source: string): Promise<EgressResult> {
    const { service } = this.opts
    // 申请也走两道限量、也扣额度:它同样会留一行记录,不能成为刷记录的旁门。
    const refused = await service.admit(caller, TOOL)
    if (refused) return refused

    const known = egressSourceLabel(source) !== null
    const verdict = known ? egressVerdict(await service.readPolicy(caller.userId), source) : 'deny'
    if (verdict !== 'ask' && verdict !== 'allow') {
      // 「拒绝」和「没有这个来源」对外是同一个回答:不让对方靠这个接口探出成员有哪些档案。
      // 记录里也不写对方传来的字——认不出的来源一律记成空。
      await this.log(caller, known ? [source] : [], 'ask_refused')
      return { ok: false, code: 'invalid', message: 'this source cannot be requested' }
    }
    if (verdict === 'allow') return this.answer(caller, source, { status: 'granted' })

    const now = this.now()
    const local = memberLocalNow(now, this.tz)
    const key = caller.credentialId
    const step = await service.store.updateState<AskStep>(caller.userId, async (state): Promise<{ write: boolean; result: AskStep }> => {
      const until = state.windows[key]?.[source] ?? 0
      if (until > now) return { write: false, result: { status: 'granted', seconds: Math.ceil((until - now) / 1000) } }

      const at = state.pending.findIndex((p) => p.key === key && p.source === source)
      let dirty = false
      if (at >= 0) {
        // 状态里记着一条待批,但收件箱里那一项已经不在待定了(比如恢复任务时出了错):
        // 这条记录不该永远挡着后面的申请。
        const item = await this.opts.inbox.get(state.pending[at]!.itemId)
        if (item?.status === 'pending') return { write: false, result: { status: 'pending' } }
        state.pending.splice(at, 1)
        dirty = true
      }
      const cool = state.cooldowns[key]?.[source] ?? 0
      if (cool > now) return { write: dirty, result: { status: 'denied', seconds: Math.ceil((cool - now) / 1000) } }
      if (inQuietHours(local.hour)) {
        return { write: dirty, result: { status: 'quiet_hours', seconds: Math.ceil((nextMorningMs(now, this.tz) - now) / 1000) } }
      }
      const asked = state.asks[key]?.day === local.date ? state.asks[key]!.count : 0
      if (asked >= EGRESS_ASKS_PER_DAY) {
        const shift = this.tz * 60_000
        const midnight = (Math.floor((now + shift) / DAY_MS) + 1) * DAY_MS - shift
        return { write: dirty, result: { status: 'limit_reached', seconds: Math.ceil((midnight - now) / 1000) } }
      }

      const itemId = await this.park(caller, source)
      if (itemId === null) return { write: dirty, result: { status: 'unavailable' } }
      state.pending.push({ itemId, key, source, askedAt: now })
      state.asks[key] = { day: local.date, count: asked + 1 }
      return { write: true, result: { status: 'pending', fresh: true, itemId } }
    }).catch((err: unknown): AskStep => {
      // 状态文件在但读不出来:冷却和当天次数都核对不了,这次不办。
      this.opts.logger.warn('memory egress ask: state unreadable', { userId: caller.userId, err: String(err) })
      return { status: 'unavailable' }
    })

    if (step.status === 'unavailable') {
      await this.log(caller, [source], 'unavailable')
      return { ok: false, code: 'unavailable', message: 'the request could not be recorded; try again later' }
    }
    // 消息在状态落盘之后才发:先发后记,记失败了成员就会收到一条批了也没用的申请。
    if (step.fresh) await this.notify(caller.userId, egressAskNotice(caller.label, source))
    return this.answer(caller, source, step)
  }

  /** 派一条挂起任务,换回收件箱里那一项的 id。派不成返回 `null`。 */
  private async park(caller: EgressCaller, source: string): Promise<string | null> {
    const ticket = randomUUID()
    this.tickets.add(ticket)
    try {
      const payload: EgressAskPayload = {
        userId: caller.userId,
        credentialId: caller.credentialId,
        label: caller.label,
        source,
        ticket,
      }
      const result = await this.opts.hub.dispatch({
        from: caller.userId,
        // 指名派给自己:按能力派的话,别的参与者登记同一个能力就可能接走这条任务。
        strategy: { kind: 'explicit', to: this.id },
        payload,
        origin: { orgId: 'local', userId: caller.userId },
        title: 'memory egress: access request',
      })
      if (result.kind === 'suspended') return result.taskId
      this.opts.logger.warn('memory egress ask: park did not suspend', { userId: caller.userId, kind: result.kind })
      return null
    } catch (err) {
      this.opts.logger.warn('memory egress ask: park failed', { userId: caller.userId, err: String(err) })
      return null
    } finally {
      this.tickets.delete(ticket)
    }
  }

  private async answer(
    caller: EgressCaller,
    source: string,
    step: { status: AskStatus; fresh?: true; seconds?: number },
  ): Promise<EgressResult> {
    const hints: Record<AskStatus, string> = {
      pending: 'The member has been asked and has not answered yet. Tell the user, then try search_memory again later.',
      granted: 'This source is available now. Call search_memory.',
      denied: 'The member declined. Do not ask again for a while.',
      quiet_hours: "It is night for the member, so they were not asked. Try again after the member's morning.",
      limit_reached: 'This key has asked too many times today. Try again tomorrow.',
    }
    await this.log(caller, [source], step.fresh ? 'ask_sent' : `ask_${step.status}`)
    return {
      ok: true,
      bytes: 0,
      payload: {
        status: step.status,
        source,
        ...(step.status === 'granted' && step.seconds !== undefined ? { expiresInSec: step.seconds } : {}),
        ...(step.status !== 'granted' && step.seconds !== undefined ? { retryAfterSec: step.seconds } : {}),
        hint: hints[step.status],
      },
    }
  }

  // --- 审批通道这一侧 --------------------------------------------------------

  async onTask(task: Task): Promise<TaskResult> {
    const payload = parsePayload(task.payload)
    // 不是 `request()` 刚发出的票 ⇒ 是别的参与者派来的。失败,不建项(见文件头「两道防伪造」)。
    if (!this.tickets.delete(payload.ticket)) throw new Error('memory egress ask: not issued by the egress endpoint')
    const title = egressAskTitle(payload.label, payload.source)
    const item: InboxItem = {
      itemId: task.id,
      userId: payload.userId,
      source: EGRESS_ASK_SOURCE,
      kind: 'approval',
      title,
      prompt: egressAskPrompt(payload.label, payload.source),
      // 正文就是「标题 + 一句固定的话」,一行渲染时只印正文。
      titleInPrompt: true,
      // 固定句式、长度有上限(钥匙名最多 24 字),一行说得全 ⇒ 可以在聊天窗里批。
      imApprovable: true,
      // 这是关于成员本人的记忆的决定,不能转给别人替他批。
      nonDelegable: true,
      parentKind: 'none',
      status: 'pending',
      createdAt: this.now(),
    }
    await this.opts.inbox.write(item)
    throw new SuspendTaskError({ resumeAt: NEVER_RESUME_AT, state: { inboxItemId: item.itemId } })
  }

  async onResume(task: Task, state: unknown): Promise<TaskResult> {
    const decision = extractApproval(state)
    // 没有带决定的唤醒不该发生(挂起时写的是「永不自动恢复」);真发生了就原样挂回去。
    if (decision === null) throw new SuspendTaskError({ resumeAt: NEVER_RESUME_AT, state })
    const payload = parsePayload(task.payload)
    const now = this.now()
    const key = payload.credentialId
    // `resolve` 只认待批项当前的 `userId`,所以「项还在记忆主人名下」就等于「是主人本人批的」。
    // 转派已经被 `nonDelegable` 堵住;这里是第二道——万一有别的路改了归属,也不开窗口。
    const item = await this.opts.inbox.get(task.id)
    const byOwner = item?.userId === payload.userId
    // 等待期间情况可能变了:来源不再是「先问」(改成拒绝、关了总开关),或钥匙被吊销、过期了。
    // 这时再开窗口没有意义,还会让成员以为对方能读了——按「已失效」办,并告诉成员。
    const verdict = egressVerdict(await this.opts.service.readPolicy(payload.userId), payload.source)
    const stillAsk = verdict === 'ask'
    const keyAlive = this.opts.keyActive?.(payload.userId, key) ?? true

    type Outcome = 'granted' | 'denied' | 'expired' | 'not_owner' | 'void'
    const settled = await this.opts.service.store.updateState<Outcome>(payload.userId, (s) => {
      const at = s.pending.findIndex((p) => p.itemId === task.id && p.key === key && p.source === payload.source)
      // 状态里没有这条待批 ⇒ 不是从 `request()` 来的,或已经随规则变动、钥匙吊销清掉了。什么都不开。
      if (at < 0) return { write: false, result: 'void' }
      const [ask] = s.pending.splice(at, 1)
      if (!decision.approved) {
        s.cooldowns[key] = { ...s.cooldowns[key], [payload.source]: now + EGRESS_DENY_COOLDOWN_MS }
        return { write: true, result: 'denied' }
      }
      if (!byOwner) return { write: true, result: 'not_owner' }
      if (!stillAsk || !keyAlive) return { write: true, result: 'void' }
      if (now - ask!.askedAt > EGRESS_ASK_TTL_MS) return { write: true, result: 'expired' }
      s.windows[key] = { ...s.windows[key], [payload.source]: now + EGRESS_WINDOW_MS }
      return { write: true, result: 'granted' }
    }).catch((err: unknown): Outcome => {
      this.opts.logger.warn('memory egress ask: state unreadable on resume', { userId: payload.userId, err: String(err) })
      return 'void'
    })
    // 等待期间成员直接把来源改成了「放行」:窗口不用开,对方本来就能读。这时说「没有放行」是错的。
    const outcome =
      settled === 'void' && decision.approved && byOwner && keyAlive && verdict === 'allow' ? 'already_allowed' : settled

    await this.opts.service.store.appendLog(payload.userId, {
      key,
      label: payload.label,
      tool: TOOL,
      sources: [payload.source],
      bytes: 0,
      outcome: outcome === 'granted' ? 'approved' : outcome === 'already_allowed' ? 'ask_granted' : outcome,
    })
    // 成员点了同意却没有放行:必须让他知道,否则他会以为对方已经能读了。
    if (decision.approved && outcome !== 'granted' && outcome !== 'already_allowed') {
      await this.notify(
        payload.userId,
        egressAskLapsedNotice(payload.label, payload.source, outcome === 'expired' ? 'expired' : 'void'),
      )
    }
    return {
      kind: 'ok',
      taskId: task.id,
      by: this.id,
      output: { granted: outcome === 'granted' || outcome === 'already_allowed', outcome },
      ts: now,
    }
  }

  // --- 共用 ------------------------------------------------------------------

  private async notify(userId: string, text: string): Promise<void> {
    const push = this.opts.push?.()
    if (!push) return
    try {
      const result = await push(userId, text)
      if (!result.delivered && !result.queued) {
        this.opts.logger.info('memory egress ask: member not reachable on IM; the item is in their inbox', {
          userId,
          reason: result.reason,
        })
      }
    } catch (err) {
      this.opts.logger.warn('memory egress ask: notify failed', { userId, err: String(err) })
    }
  }

  /** 记一次申请(每次 `request()` 过了限量之后恰好调一次):扣额度,留一行。 */
  private async log(caller: EgressCaller, sources: string[], outcome: string): Promise<void> {
    await this.opts.service.store.appendLog(caller.userId, {
      key: caller.credentialId,
      label: caller.label,
      tool: TOOL,
      sources,
      bytes: 0,
      cost: this.opts.service.spend(caller.credentialId, 0),
      outcome,
    })
  }
}
