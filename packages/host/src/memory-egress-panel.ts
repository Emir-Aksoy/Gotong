/**
 * 记忆出口的成员自助面板:web 的 `MeEgressSurface` 在 host 这边的实现。
 *
 * 每个方法的 `userId` 都是登录的那位成员本人(web 从登录状态里取,强制传进来)。这里没有
 * 「替别人」的入口:所有者不能在这里给别人生成钥匙,也读不到别人的规则和记录。
 *
 * 成员自己对出口做的改动(改规则、生成钥匙、吊销钥匙)也记进他的访问记录——那份记录要回答的
 * 是「我的记忆被谁、在什么规则下读过」,规则什么时候变的、钥匙什么时候发的,是答案的一部分。
 * 这几行不进全 hub 的审计日志:那份所有者能读,而规则是成员自己的事。
 */

import type { Logger } from '@gotong/core'
import {
  EGRESS_KEY_DEFAULT_TTL_MS,
  EGRESS_KEY_MAX_PER_USER,
  EGRESS_KEY_MAX_TTL_MS,
  type IdentityStore,
} from '@gotong/identity'
import { egressSourceLabel, egressSources } from '@gotong/personal-butler'
import type { MeEgressIssueResult, MeEgressLogView, MeEgressOverview, MeEgressSurface } from '@gotong/web'
import { EGRESS_ASKS_PER_DAY, EGRESS_WINDOW_MS } from './memory-egress-approval.js'
import { EGRESS_CALLS_PER_MINUTE, EGRESS_DAILY_BYTES, type MemoryEgressService } from './memory-egress-service.js'

const DAY_MS = 24 * 60 * 60_000
/** 不属于哪一把钥匙的记录行(成员改规则)用的钥匙 id。 */
const SELF = ''

export interface MemoryEgressPanelOptions {
  identity: Pick<IdentityStore, 'issueEgressKey' | 'listEgressKeys' | 'revokeEgressKey'>
  service: MemoryEgressService
  /** 「先问」这一档能不能用(接了收件箱才能)。 */
  askAvailable: boolean
  logger: Logger
}

export class MemoryEgressPanel implements MeEgressSurface {
  constructor(private readonly opts: MemoryEgressPanelOptions) {}

  async overview(userId: string): Promise<MeEgressOverview> {
    const policy = await this.opts.service.readPolicy(userId)
    return {
      enabled: policy.enabled,
      sources: egressSources().map((id) => ({
        id,
        label: egressSourceLabel(id) ?? id,
        verdict: policy.sources[id] ?? 'deny',
      })),
      keys: this.opts.identity.listEgressKeys(userId).map((k) => ({
        id: k.credentialId,
        label: k.label,
        createdAt: k.createdAt,
        expiresAt: k.expiresAt,
        lastUsedAt: k.lastUsedAt,
      })),
      askAvailable: this.opts.askAvailable,
      limits: {
        keysMax: EGRESS_KEY_MAX_PER_USER,
        keyDefaultDays: Math.round(EGRESS_KEY_DEFAULT_TTL_MS / DAY_MS),
        keyMaxDays: Math.round(EGRESS_KEY_MAX_TTL_MS / DAY_MS),
        callsPerMinute: EGRESS_CALLS_PER_MINUTE,
        dailyKilobytes: Math.round(EGRESS_DAILY_BYTES / 1024),
        windowMinutes: Math.round(EGRESS_WINDOW_MS / 60_000),
        asksPerDay: EGRESS_ASKS_PER_DAY,
      },
    }
  }

  async savePolicy(userId: string, raw: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
    const checked = await this.opts.service.savePolicy(userId, raw)
    if (!checked.ok) return { ok: false, error: checked.error }
    const open = Object.entries(checked.policy.sources)
      .filter(([, verdict]) => verdict !== 'deny')
      .map(([source]) => source)
    await this.note(userId, SELF, '', 'policy', checked.policy.enabled ? 'saved_on' : 'saved_off', open)
    return { ok: true }
  }

  async issueKey(userId: string, input: { label: unknown; days: unknown }): Promise<MeEgressIssueResult> {
    const maxDays = Math.round(EGRESS_KEY_MAX_TTL_MS / DAY_MS)
    let ttlMs = EGRESS_KEY_DEFAULT_TTL_MS
    if (input.days !== undefined && input.days !== null) {
      if (typeof input.days !== 'number' || !Number.isInteger(input.days) || input.days < 1 || input.days > maxDays) {
        return { ok: false, code: 'invalid', error: `有效期要填 1 到 ${maxDays} 之间的整数天。` }
      }
      ttlMs = input.days * DAY_MS
    }
    if (input.label !== undefined && typeof input.label !== 'string') {
      return { ok: false, code: 'invalid', error: '名字要是一段文字。' }
    }
    // 先数一遍再生成:数量满了是一句人话,不是把身份库的英文错误原样抛给页面。
    // (身份库自己也有同一道上限,这里漏了它也会拒绝。)
    if (this.opts.identity.listEgressKeys(userId).length >= EGRESS_KEY_MAX_PER_USER) {
      return { ok: false, code: 'limit', error: `最多同时有 ${EGRESS_KEY_MAX_PER_USER} 把钥匙。先吊销一把不用的。` }
    }
    try {
      const issued = this.opts.identity.issueEgressKey({ userId, label: (input.label as string | undefined) ?? '', ttlMs })
      await this.note(userId, issued.credentialId, issued.label, 'key', 'issued')
      return { ok: true, key: issued.key, id: issued.credentialId, label: issued.label, expiresAt: issued.expiresAt }
    } catch (err) {
      this.opts.logger.warn('memory egress: key issue failed', { userId, err: String(err) })
      return { ok: false, code: 'invalid', error: '钥匙没有生成成功,请再试一次。' }
    }
  }

  async revokeKey(userId: string, keyId: string): Promise<boolean> {
    const label = this.opts.identity.listEgressKeys(userId).find((k) => k.credentialId === keyId)?.label
    // 身份库的删除语句同时按「id + 成员 + 类型」匹配:别人的钥匙、别的类型的凭证都删不到。
    if (!this.opts.identity.revokeEgressKey(userId, keyId)) return false
    // 这把钥匙留下的窗口、待批、冷却一并清掉——吊销之后不该还有任何东西挂在它名下。
    await this.opts.service.forgetKey(userId, keyId)
    await this.note(userId, keyId, label ?? '', 'key', 'revoked')
    return true
  }

  async log(userId: string, limit: number): Promise<MeEgressLogView[]> {
    const rows = await this.opts.service.readLog(userId, limit)
    return rows.map((r) => ({
      at: r.at,
      label: r.label,
      tool: r.tool,
      sources: r.sources,
      ...(r.query !== undefined ? { query: r.query } : {}),
      ...(r.ids && r.ids.length > 0 ? { ids: r.ids } : {}),
      bytes: r.bytes,
      outcome: r.outcome,
    }))
  }

  private async note(userId: string, key: string, label: string, tool: string, outcome: string, sources: string[] = []): Promise<void> {
    await this.opts.service.store.appendLog(userId, { key, label, tool, sources, bytes: 0, outcome })
  }
}
