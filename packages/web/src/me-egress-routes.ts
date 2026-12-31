/**
 * 成员自助:记忆出口的开关、规则、钥匙、访问记录(`/api/me/egress*`)。
 *
 * 这里每个接口的 `userId` 都是 `/api/me` 分发器从登录状态里取出来、强制传进来的——没有任何
 * 请求参数能指到别的成员。所以「只有本人能给自己生成钥匙、只有本人能读自己的规则和记录」
 * 不是一条检查,是这组接口的形状:host 的 surface 根本没有「替别人」的入口。
 *
 * hub 所有者能做的只有一件事——吊销(应急),走的是既有的
 * `DELETE /api/admin/identity/credentials/:id`,不在这个文件里。
 *
 * 钥匙的明文只在生成的那一次响应里出现(`cache-control: no-store`),之后任何接口都拿不到。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonBody, sendJson } from './http-helpers.js'

export interface MeEgressSourceView {
  id: string
  /** 给人看的名字(「知识库」「健康档案」)。 */
  label: string
  verdict: 'allow' | 'ask' | 'deny'
}

export interface MeEgressKeyView {
  id: string
  label: string
  createdAt: number
  expiresAt: number
  lastUsedAt: number | null
}

export interface MeEgressLogView {
  at: string
  label: string
  tool: string
  sources: string[]
  query?: string
  /** 这次命中或读取的条目 id(成员想知道「对方到底拿到了哪几条」时用)。 */
  ids?: string[]
  bytes: number
  outcome: string
}

export interface MeEgressOverview {
  enabled: boolean
  /** 可以设规则的全部来源,按固定顺序。敏感档案不在其中。 */
  sources: MeEgressSourceView[]
  keys: MeEgressKeyView[]
  /** 「先问」这一档能不能用(没接收件箱时不能)。 */
  askAvailable: boolean
  /** 面板上要写明的几个固定数字。 */
  limits: {
    keysMax: number
    keyDefaultDays: number
    keyMaxDays: number
    callsPerMinute: number
    dailyKilobytes: number
    windowMinutes: number
    asksPerDay: number
  }
}

export type MeEgressIssueResult =
  | { ok: true; key: string; id: string; label: string; expiresAt: number }
  | { ok: false; code: 'limit' | 'invalid'; error: string }

/** host 注入。每个方法的 `userId` 都是登录的那位成员本人。 */
export interface MeEgressSurface {
  overview(userId: string): Promise<MeEgressOverview>
  savePolicy(userId: string, raw: unknown): Promise<{ ok: true } | { ok: false; error: string }>
  issueKey(userId: string, input: { label: unknown; days: unknown }): Promise<MeEgressIssueResult>
  revokeKey(userId: string, keyId: string): Promise<boolean>
  log(userId: string, limit: number): Promise<MeEgressLogView[]>
}

export interface MeEgressRouteDeps {
  egress: MeEgressSurface | undefined
  /** 与 `/api/me` 其余写接口共用的限流(按成员 × 动作)。 */
  limit: (action: string) => boolean
}

const NOT_WIRED = { error: '外部读取没有启用。', code: 'not_wired' } as const
const TOO_FAST = { error: '操作太频繁了,过一会儿再试。', code: 'rate_limited' } as const

/** 返回 true = 已应答。 */
export async function handleMeEgressRoute(
  deps: MeEgressRouteDeps,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  userId: string,
): Promise<boolean> {
  const { egress } = deps

  // 探测 + 总览:没接 surface 时面板据此整块隐藏。
  if (method === 'GET' && path === '/api/me/egress') {
    if (!egress) sendJson(res, { available: false })
    else sendJson(res, { available: true, endpointPath: '/mcp/memory', ...(await egress.overview(userId)) })
    return true
  }

  if (method === 'GET' && path === '/api/me/egress/log') {
    if (!egress) return sendJson(res, NOT_WIRED, 503), true
    const raw = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('limit') ?? 50)
    const limit = Number.isInteger(raw) && raw >= 1 && raw <= 200 ? raw : 50
    sendJson(res, { rows: await egress.log(userId, limit) })
    return true
  }

  if (method === 'PUT' && path === '/api/me/egress/policy') {
    if (!egress) return sendJson(res, NOT_WIRED, 503), true
    if (!deps.limit('me-egress-policy')) return sendJson(res, TOO_FAST, 429), true
    const body = await readJsonBody(req).catch(() => null)
    const saved = await egress.savePolicy(userId, body)
    if (!saved.ok) sendJson(res, { error: saved.error, code: 'invalid_policy' }, 400)
    else sendJson(res, { ok: true, ...(await egress.overview(userId)) })
    return true
  }

  if (method === 'POST' && path === '/api/me/egress/keys') {
    if (!egress) return sendJson(res, NOT_WIRED, 503), true
    if (!deps.limit('me-egress-key')) return sendJson(res, TOO_FAST, 429), true
    const body = (await readJsonBody(req).catch(() => null)) as { label?: unknown; days?: unknown } | null
    const issued = await egress.issueKey(userId, { label: body?.label, days: body?.days })
    if (!issued.ok) {
      sendJson(res, { error: issued.error, code: issued.code }, issued.code === 'limit' ? 409 : 400)
      return true
    }
    // 明文只出现这一次:不许任何中间层把它存下来。
    res.writeHead(201, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ key: issued.key, id: issued.id, label: issued.label, expiresAt: issued.expiresAt }))
    return true
  }

  const m = method === 'DELETE' ? /^\/api\/me\/egress\/keys\/([^/]+)$/.exec(path) : null
  if (m) {
    if (!egress) return sendJson(res, NOT_WIRED, 503), true
    const removed = await egress.revokeKey(userId, decodeURIComponent(m[1]!))
    // 不是自己的钥匙和不存在的钥匙是同一个回答。
    if (!removed) sendJson(res, { error: '没有这把钥匙。', code: 'not_found' }, 404)
    else sendJson(res, { ok: true })
    return true
  }

  return false
}
