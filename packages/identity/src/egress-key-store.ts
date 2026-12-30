/**
 * 记忆出口钥匙(`egress_key`)。
 *
 * 为什么不复用 `api_key`:`aipk_` 没有权限范围,等于成员的完整身份(`/api/me/*` 全部,
 * 包括删除记忆)。记忆出口要把一把钥匙交给成员自己用的外部 agent,那把钥匙必须只能做
 * 一件事。所以这是一种单独的凭证:
 *
 *   - 前缀 `amx_`,kind `egress_key`。`IdentityStore.authenticateToken` 的查找语句只认
 *     `admin_token` / `api_key`,这种行它根本找不到——钥匙用在别的接口上不是「被拒绝」,
 *     而是「不存在」。
 *   - 只能由 {@link EgressKeyStore.authenticate} 认,那条路径只返回「是谁、哪把钥匙」,
 *     不建会话行:出口每次调用都校验一次,建会话等于每次读取写一行库。
 *   - 一定有到期时间;吊销按「本人 + 这种 kind」删,删不到别人的、也删不到别的凭证。
 *
 * 不改表结构:`credentials.kind` 是自由文本,`expires_at` 列 SHELL-M1 已有。
 */

import { hashToken } from './credentials.js'
import { type SqliteDb, type SqliteStmt } from './db.js'
import { IdentityError } from './errors.js'
import { newEgressKey, newId } from './tokens.js'

export const EGRESS_KEY_PREFIX = 'amx_'
export const EGRESS_KEY_KIND = 'egress_key'
export const EGRESS_KEY_DEFAULT_TTL_MS = 90 * 24 * 60 * 60 * 1000
export const EGRESS_KEY_MIN_TTL_MS = 60 * 60 * 1000
export const EGRESS_KEY_MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000
/** 每位成员同时最多几把。够给几个 agent 各发一把,又不至于攒出一堆没人记得的钥匙。 */
export const EGRESS_KEY_MAX_PER_USER = 5
export const EGRESS_KEY_LABEL_MAX = 24
/** `last_used_at` 最多多久写一次。出口是高频读,没必要每次调用都落一次库。 */
const LAST_USED_RESOLUTION_MS = 60_000

export interface IssueEgressKeyInput {
  userId: string
  /** 成员给这把钥匙起的名字(交给了哪个 agent)。会被清洗和截断。 */
  label: string
  ttlMs?: number
  now?: number
}

export interface IssuedEgressKey {
  /** 明文,只在签发这一刻存在;库里只有哈希。 */
  key: string
  credentialId: string
  label: string
  expiresAt: number
}

export interface EgressKeyAuth {
  userId: string
  credentialId: string
  label: string
}

export interface EgressKeyView {
  credentialId: string
  label: string
  createdAt: number
  lastUsedAt: number | null
  expiresAt: number
}

interface EgressKeyRow {
  id: string
  user_id: string
  label: string | null
  created_at: number
  last_used_at: number | null
  expires_at: number | null
}

/**
 * 名字会出现在成员的飞书审批消息里,所以只留一行可见字符:控制字符、换行和零宽字符
 * 都去掉,连续空白并成一个。清洗后为空就用默认名。
 */
export function cleanEgressKeyLabel(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : ''
  const cleaned = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const clipped = [...cleaned].slice(0, EGRESS_KEY_LABEL_MAX).join('').trim()
  return clipped || '外部助手'
}

export class EgressKeyStore {
  private readonly stmtInsert: SqliteStmt
  private readonly stmtFind: SqliteStmt
  private readonly stmtTouch: SqliteStmt
  private readonly stmtList: SqliteStmt
  private readonly stmtCount: SqliteStmt
  private readonly stmtRevoke: SqliteStmt

  constructor(db: SqliteDb) {
    this.stmtInsert = db.prepare(
      `INSERT INTO credentials(id, user_id, kind, identifier, secret_hash, label, created_at, last_used_at, expires_at)
       VALUES(?, ?, '${EGRESS_KEY_KIND}', ?, ?, ?, ?, NULL, ?)`,
    )
    this.stmtFind = db.prepare(
      `SELECT id, user_id, label, created_at, last_used_at, expires_at FROM credentials
        WHERE identifier = ? AND kind = '${EGRESS_KEY_KIND}' LIMIT 1`,
    )
    this.stmtTouch = db.prepare('UPDATE credentials SET last_used_at = ? WHERE id = ?')
    this.stmtList = db.prepare(
      `SELECT id, user_id, label, created_at, last_used_at, expires_at FROM credentials
        WHERE user_id = ? AND kind = '${EGRESS_KEY_KIND}' ORDER BY created_at`,
    )
    this.stmtCount = db.prepare(
      `SELECT COUNT(*) AS n FROM credentials WHERE user_id = ? AND kind = '${EGRESS_KEY_KIND}'`,
    )
    this.stmtRevoke = db.prepare(
      `DELETE FROM credentials WHERE id = ? AND user_id = ? AND kind = '${EGRESS_KEY_KIND}'`,
    )
  }

  /** 调用方负责确认 `userId` 是真实成员(`IdentityStore.issueEgressKey` 做了)。 */
  issue(input: IssueEgressKeyInput): IssuedEgressKey {
    const now = input.now ?? Date.now()
    const ttl = input.ttlMs ?? EGRESS_KEY_DEFAULT_TTL_MS
    if (!Number.isFinite(ttl) || ttl < EGRESS_KEY_MIN_TTL_MS || ttl > EGRESS_KEY_MAX_TTL_MS) {
      throw new IdentityError({ code: 'invalid_input', message: 'egress key ttl out of range (1 hour to 365 days)' })
    }
    const held = (this.stmtCount.get(input.userId) as { n: number }).n
    if (held >= EGRESS_KEY_MAX_PER_USER) {
      throw new IdentityError({
        code: 'invalid_input',
        message: `egress key limit reached (${EGRESS_KEY_MAX_PER_USER}); revoke one first`,
      })
    }
    const key = newEgressKey()
    const identifier = hashToken(key)
    const credentialId = newId()
    const label = cleanEgressKeyLabel(input.label)
    const expiresAt = now + Math.floor(ttl)
    this.stmtInsert.run(credentialId, input.userId, identifier, identifier, label, now, expiresAt)
    return { key, credentialId, label, expiresAt }
  }

  /**
   * 认一把钥匙。认不出、过期、没有到期时间(不是本模块签发的行)一律 `null`——
   * 调用方只需要「是或不是」,不需要知道差在哪,也不该把差别告诉对面。
   */
  authenticate(token: unknown, now: number = Date.now()): EgressKeyAuth | null {
    if (typeof token !== 'string' || !token.startsWith(EGRESS_KEY_PREFIX) || token.length > 200) return null
    const row = this.stmtFind.get(hashToken(token)) as EgressKeyRow | undefined
    if (!row || row.expires_at === null || row.expires_at === undefined || row.expires_at <= now) return null
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_RESOLUTION_MS) {
      this.stmtTouch.run(now, row.id)
    }
    return { userId: row.user_id, credentialId: row.id, label: cleanEgressKeyLabel(row.label) }
  }

  list(userId: string): EgressKeyView[] {
    return (this.stmtList.all(userId) as EgressKeyRow[]).map((r) => ({
      credentialId: r.id,
      label: cleanEgressKeyLabel(r.label),
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      expiresAt: r.expires_at ?? 0,
    }))
  }

  /** 只删本人的、这种 kind 的行。返回是否真的删到了。 */
  revoke(userId: string, credentialId: string): boolean {
    return this.stmtRevoke.run(credentialId, userId).changes > 0
  }
}
