/**
 * 记忆出口的挂载点:`/mcp/memory`。
 *
 * 与入站 A2A 同一种接法——web 只认路径、把请求递给 host 注入的 surface,鉴权和协议全在
 * host(`packages/host/src/memory-egress-server.ts`)。所以这里**不**调 `resolveV4Auth`:
 * 那条路径先认浏览器的登录 cookie、再认 `aipk_` / 管理员令牌,而记忆出口只认它自己的
 * 专用钥匙。让请求经过 `resolveV4Auth` 等于给另外三种身份开了门。
 *
 * 挂在 CSRF 门之前:调用方是服务器到服务器的 MCP 客户端,带不出 Origin;这条路径也不读
 * cookie,没有可被跨站借用的身份。surface 没接上时 404,与这条路径不存在一样。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** host 注入:处理一次 `/mcp/memory` 请求(鉴权、限流、MCP 协议、写响应)。 */
export interface MemoryEgressSurface {
  handle(req: IncomingMessage, res: ServerResponse, meta: { ip: string }): Promise<void>
}

export const MEMORY_EGRESS_PATH = '/mcp/memory'

/** 返回 true = 已应答。`ip` 惰性求值:只有路径对上了才去算。 */
export async function handleMemoryEgressRoute(
  surface: MemoryEgressSurface | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  ip: () => string,
): Promise<boolean> {
  if (path !== MEMORY_EGRESS_PATH) return false
  if (!surface) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
    return true
  }
  await surface.handle(req, res, { ip: ip() })
  return true
}
