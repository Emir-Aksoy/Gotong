/**
 * 记忆出口的装配:把服务、协议面接成 web 要的 surface。放在这里而不是 main.ts——那个文件有
 * 行数预算,这里的逻辑也用不着读它的其余部分。
 *
 * 开关在哪:没有环境变量。surface 永远接上(有身份库就接),但成员不生成钥匙、不打开
 * 自己的规则,这条路就对任何请求返回 401 / 403——默认关闭是每位成员自己的状态。
 */

import type { Logger } from '@gotong/core'
import type { IdentityStore } from '@gotong/identity'
import type { MemoryEgressSurface } from '@gotong/web'
import type { ButlerUserActivity } from './butler-user-activity.js'
import { MemoryEgressServer } from './memory-egress-server.js'
import { MemoryEgressService } from './memory-egress-service.js'

export interface MemoryEgressWiringDeps {
  /** 没有身份库就没有钥匙可认,整条出口不接。 */
  identity: IdentityStore | undefined
  /** 管家的记忆根目录(与工厂、记忆面板同一个)。 */
  memoryRoot: string
  /** main 里那一个共享实例。 */
  userActivity: ButlerUserActivity
  logger: Logger
}

export interface MemoryEgressSurfaces {
  memoryEgress?: MemoryEgressSurface
}

export function buildMemoryEgressSurfaces(deps: MemoryEgressWiringDeps): MemoryEgressSurfaces {
  if (!deps.identity) return {}
  const logger = deps.logger.child({ comp: 'memory-egress' })
  const service = new MemoryEgressService({ memoryRoot: deps.memoryRoot, userActivity: deps.userActivity, logger })
  const server = new MemoryEgressServer({ identity: deps.identity, service, logger })
  return { memoryEgress: server }
}
