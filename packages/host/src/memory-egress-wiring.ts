/**
 * 记忆出口的装配:把服务、协议面、「先问」审批接成 web 要的 surface。放在这里而不是
 * main.ts——那个文件有行数预算,这里的逻辑也用不着读它的其余部分。
 *
 * 开关在哪:没有环境变量。surface 永远接上(有身份库就接),但成员不生成钥匙、不打开
 * 自己的规则,这条路就对任何请求返回 401 / 403——默认关闭是每位成员自己的状态。
 */

import type { Hub, Logger } from '@gotong/core'
import type { IdentityStore } from '@gotong/identity'
import type { InboxStore } from '@gotong/inbox'
import type { MeEgressSurface, MemoryEgressSurface } from '@gotong/web'
import type { ButlerPushResult } from './butler-reachable.js'
import type { ButlerUserActivity } from './butler-user-activity.js'
import { MemoryEgressApproval } from './memory-egress-approval.js'
import { MemoryEgressPanel } from './memory-egress-panel.js'
import { MemoryEgressServer } from './memory-egress-server.js'
import { MemoryEgressService } from './memory-egress-service.js'

export interface MemoryEgressWiringDeps {
  hub: Pick<Hub, 'dispatch' | 'register'>
  /** 没有身份库就没有钥匙可认,整条出口不接。 */
  identity: IdentityStore | undefined
  /** 收件箱。缺席 = 没有「先问」这条路:设成「先问」的来源就只是不可读,也不能申请。 */
  inbox: InboxStore | undefined
  /** 管家的记忆根目录(与工厂、记忆面板同一个)。 */
  memoryRoot: string
  /** main 里那一个共享实例。 */
  userActivity: ButlerUserActivity
  /** 给成员本人发消息的出口,惰性取(IM 桥比这里晚起)。 */
  push?: () => ((userId: string, text: string) => Promise<ButlerPushResult>) | undefined
  logger: Logger
}

export interface MemoryEgressSurfaces {
  /** `POST /mcp/memory`——外部 agent 进来的那扇门。 */
  memoryEgress?: MemoryEgressSurface
  /** `/api/me/egress*`——成员自己管这扇门的面板。 */
  meEgress?: MeEgressSurface
}

/**
 * 要在 IM 桥启动**之前**调:审批的 broker 在这里登记到 hub。重启之后成员一回 `/approve`,
 * 挂起的申请就要恢复到这个 broker 上;它还没登记的话,那次批准就落空了。
 */
export function buildMemoryEgressSurfaces(deps: MemoryEgressWiringDeps): MemoryEgressSurfaces {
  const identity = deps.identity
  if (!identity) return {}
  const logger = deps.logger.child({ comp: 'memory-egress' })
  const service = new MemoryEgressService({ memoryRoot: deps.memoryRoot, userActivity: deps.userActivity, logger })
  let access: MemoryEgressApproval | undefined
  if (deps.inbox) {
    access = new MemoryEgressApproval({
      hub: deps.hub,
      inbox: deps.inbox,
      service,
      ...(deps.push ? { push: deps.push } : {}),
      keyActive: (userId, credentialId) =>
        identity.listEgressKeys(userId).some((k) => k.credentialId === credentialId && k.expiresAt > Date.now()),
      logger,
    })
    deps.hub.register(access)
  }
  const server = new MemoryEgressServer({ identity, service, ...(access ? { access } : {}), logger })
  const panel = new MemoryEgressPanel({ identity, service, askAvailable: access !== undefined, logger })
  return { memoryEgress: server, meEgress: panel }
}
