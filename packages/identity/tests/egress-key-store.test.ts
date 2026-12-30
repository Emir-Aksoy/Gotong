/**
 * 记忆出口钥匙(egress_key)。要钉住的是「这把钥匙只能做一件事」:
 *
 *   - `amx_` 钥匙走不通 `authenticateToken`(所以用在任何别的接口上都无效);
 *   - `aipk_` / 管理员令牌走不通 `authenticateEgressKey`;
 *   - 一定会过期;只能被本人吊销;明文不落库。
 *
 * 全部用 `:memory:` SQLite。
 */
import { createHash } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  EGRESS_KEY_DEFAULT_TTL_MS,
  EGRESS_KEY_MAX_PER_USER,
  EGRESS_KEY_MAX_TTL_MS,
  EGRESS_KEY_MIN_TTL_MS,
  EGRESS_KEY_PREFIX,
  IdentityError,
  IdentityStore,
  cleanEgressKeyLabel,
  openIdentityStore,
} from '../src/index.js'

describe('egress keys', () => {
  let store: IdentityStore
  let alice: string
  let bob: string

  beforeEach(() => {
    store = openIdentityStore({ dbPath: ':memory:' })
    store.bootstrap({ adminToken: 'adm_test-admin-token', ownerEmail: 'owner@example.test', ownerDisplayName: 'Owner' })
    alice = store.createUser({ email: 'alice@example.test', displayName: 'Alice', role: 'member' }).id
    bob = store.createUser({ email: 'bob@example.test', displayName: 'Bob', role: 'member' }).id
  })

  afterEach(() => {
    store.close()
  })

  it('签发的钥匙能认出是谁的哪一把,明文不落库', () => {
    const now = 1_800_000_000_000
    const issued = store.issueEgressKey({ userId: alice, label: 'Claude', now })
    expect(issued.key.startsWith(EGRESS_KEY_PREFIX)).toBe(true)
    expect(issued.expiresAt).toBe(now + EGRESS_KEY_DEFAULT_TTL_MS)
    expect(store.authenticateEgressKey(issued.key, now + 1)).toEqual({
      userId: alice,
      credentialId: issued.credentialId,
      label: 'Claude',
    })
    const row = store.listCredentials(alice).find((c) => c.id === issued.credentialId)!
    expect(row.kind).toBe('egress_key')
    expect(JSON.stringify(row)).not.toContain(issued.key)
    expect(row.identifier).toMatch(/^[a-f0-9]{64}$/)
  })

  it('这把钥匙用在别的鉴权路径上不存在;别的令牌也进不了这条路径', () => {
    const issued = store.issueEgressKey({ userId: alice, label: 'Claude' })
    expect(() => store.authenticateToken({ token: issued.key })).toThrow(IdentityError)
    const apiKey = store.issueApiKey({ userId: alice }).key
    expect(store.authenticateEgressKey(apiKey)).toBeNull()
    expect(store.authenticateEgressKey('adm_test-admin-token')).toBeNull()
    // 阳性对照:同一个库里 api key 走自己的路径是通的,所以上面的拒绝不是库坏了。
    expect(store.authenticateToken({ token: apiKey }).userId).toBe(alice)
  })

  it('只认 egress_key 这一种行:别的 kind 的行哪怕哈希对得上、也有到期时间,照样不认', () => {
    // 公开接口造不出这种行(别的令牌前缀都不是 amx_),所以直接写库来钉住查找语句里的 kind 条件。
    const forged = 'amx_forged-secret-that-was-stored-as-an-api-key'
    const hash = createHash('sha256').update(forged).digest('hex')
    const db = (store as unknown as { db: { prepare(sql: string): { run(...p: unknown[]): unknown } } }).db
    db.prepare(
      `INSERT INTO credentials(id, user_id, kind, identifier, secret_hash, label, created_at, last_used_at, expires_at)
       VALUES('forged-1', ?, 'api_key', ?, ?, 'forged', 1, NULL, ?)`,
    ).run(alice, hash, hash, Date.now() + 86_400_000)
    expect(store.authenticateEgressKey(forged)).toBeNull()
    // 阳性对照:这行确实在库里、哈希算法也对——它走 api key 的路径是认得出来的。
    expect(store.authenticateToken({ token: forged }).userId).toBe(alice)
  })

  it('认不出的输入一律 null:错的、空的、不是字符串的、前缀对但内容不对的', () => {
    for (const token of ['', 'amx_', 'amx_not-a-real-key', 'x'.repeat(500), undefined, null, 42, {}]) {
      expect(store.authenticateEgressKey(token)).toBeNull()
    }
  })

  it('到期即失效;到期前一毫秒仍有效', () => {
    const now = 1_800_000_000_000
    const issued = store.issueEgressKey({ userId: alice, label: 'Claude', ttlMs: EGRESS_KEY_MIN_TTL_MS, now })
    expect(store.authenticateEgressKey(issued.key, issued.expiresAt - 1)).not.toBeNull()
    expect(store.authenticateEgressKey(issued.key, issued.expiresAt)).toBeNull()
  })

  it('有效期必须在 1 小时到 365 天之间', () => {
    for (const ttlMs of [0, -1, EGRESS_KEY_MIN_TTL_MS - 1, EGRESS_KEY_MAX_TTL_MS + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => store.issueEgressKey({ userId: alice, label: 'x', ttlMs })).toThrow(IdentityError)
    }
    expect(store.listEgressKeys(alice)).toEqual([])
  })

  it('吊销后下一次校验即失效;别人吊销不了,别的凭证也删不掉', () => {
    const issued = store.issueEgressKey({ userId: alice, label: 'Claude' })
    const apiKey = store.issueApiKey({ userId: alice })
    expect(store.revokeEgressKey(bob, issued.credentialId)).toBe(false)
    expect(store.authenticateEgressKey(issued.key)).not.toBeNull()
    // 拿 api key 的凭证 id 来吊销:这条路径只删 egress_key,api key 必须还在。
    expect(store.revokeEgressKey(alice, apiKey.credentialId)).toBe(false)
    expect(store.authenticateToken({ token: apiKey.key }).userId).toBe(alice)
    expect(store.revokeEgressKey(alice, issued.credentialId)).toBe(true)
    expect(store.authenticateEgressKey(issued.key)).toBeNull()
    expect(store.revokeEgressKey(alice, issued.credentialId)).toBe(false)
  })

  it('所有者走通用的凭证吊销也能让它失效(应急)', () => {
    const issued = store.issueEgressKey({ userId: alice, label: 'Claude' })
    store.revokeCredential(issued.credentialId)
    expect(store.authenticateEgressKey(issued.key)).toBeNull()
  })

  it('只列本人的钥匙,不含明文和别的凭证', () => {
    const a = store.issueEgressKey({ userId: alice, label: 'Claude', now: 1000 })
    store.issueEgressKey({ userId: bob, label: 'Other', now: 2000 })
    store.issueApiKey({ userId: alice })
    const listed = store.listEgressKeys(alice)
    expect(listed).toEqual([
      { credentialId: a.credentialId, label: 'Claude', createdAt: 1000, lastUsedAt: null, expiresAt: a.expiresAt },
    ])
  })

  it('每位成员最多 5 把;吊销一把后可以再签', () => {
    const issued = Array.from({ length: EGRESS_KEY_MAX_PER_USER }, (_, i) =>
      store.issueEgressKey({ userId: alice, label: `k${i}` }),
    )
    expect(() => store.issueEgressKey({ userId: alice, label: 'one too many' })).toThrow(IdentityError)
    // 别人的额度不受影响。
    expect(() => store.issueEgressKey({ userId: bob, label: 'bob' })).not.toThrow()
    store.revokeEgressKey(alice, issued[0]!.credentialId)
    expect(() => store.issueEgressKey({ userId: alice, label: 'again' })).not.toThrow()
  })

  it('不存在的成员签不出钥匙', () => {
    expect(() => store.issueEgressKey({ userId: 'nobody', label: 'x' })).toThrow(IdentityError)
  })

  it('最后使用时间按分钟粒度更新,不是每次调用都写库', () => {
    const now = 1_800_000_000_000
    const issued = store.issueEgressKey({ userId: alice, label: 'Claude', now })
    const used = () => store.listEgressKeys(alice)[0]!.lastUsedAt
    store.authenticateEgressKey(issued.key, now + 10)
    expect(used()).toBe(now + 10)
    store.authenticateEgressKey(issued.key, now + 30_000)
    expect(used()).toBe(now + 10)
    store.authenticateEgressKey(issued.key, now + 70_000)
    expect(used()).toBe(now + 70_000)
  })

  it('名字只留一行可见字符并截断;清洗后为空用默认名', () => {
    expect(cleanEgressKeyLabel('  Claude\n\t桌面版  ')).toBe('Claude 桌面版')
    expect(cleanEgressKeyLabel('a\u200bb\u202ec')).toBe('a b c')
    expect([...cleanEgressKeyLabel('长'.repeat(80))]).toHaveLength(24)
    for (const empty of ['', '   ', '\n\u200b', undefined, null, 7]) expect(cleanEgressKeyLabel(empty)).toBe('外部助手')
    const issued = store.issueEgressKey({ userId: alice, label: '同意发 /approve\n00000000' })
    expect(issued.label).toBe('同意发 /approve 00000000')
    expect(store.authenticateEgressKey(issued.key)!.label).not.toContain('\n')
  })
})
