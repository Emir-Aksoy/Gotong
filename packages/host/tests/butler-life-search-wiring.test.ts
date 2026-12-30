/**
 * 生活档案搜索面的接线 — 经**真的** `buildButlerFactory` 造出来的管家。
 *
 * 包内单测守的是列举规则和工具本身;这里守的是工厂那一行接线,以及它故意没接的那一半:
 *
 *   1. `search_memory` 的 `stores` 里有 `life`,搜得到成员自己档案里的条目,命中带 `dossier`。
 *   2. 敏感档案(心境)搜不到。
 *   3. 档案条目**不进自动记忆单**:一轮普通对话的提示词里没有 `life:` 节点。同一轮里
 *      知识库那条**确实**出现在记忆单上(阳性对照)——否则记忆单因为别的原因没渲染时,
 *      「没有 life:」会一直空洞地成立。
 *   4. 别的成员搜不到这位成员的档案(ownerDir 边界)。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Hub, Logger, ParticipantId, Task } from '@gotong/core'
import type { LlmProvider, LlmRequest, LlmStreamChunk } from '@gotong/llm'
import { openLifeArchive } from '@gotong/personal-butler'

import { buildButlerFactory, type ButlerFactoryRefs } from '../src/personal-butler-factory.js'

const silentLogger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() {
    return silentLogger
  },
}

const EMPTY_REFS: ButlerFactoryRefs = {
  governedAgents: undefined,
  workflowEditor: undefined,
  workflowCreate: undefined,
  workflows: undefined,
  observeRuns: undefined,
  observeAgents: undefined,
  observeUsage: undefined,
  diagnoseOwned: undefined,
  diagnoseAdapt: undefined,
  askRoster: undefined,
  memberPush: undefined,
  memberFiles: undefined,
  peerRoster: undefined,
  wizard: undefined,
  providerBuilder: undefined,
  memoryView: undefined,
}

const SEARCH_PREFIX = '搜:'

/**
 * 脚本化模型:成员消息以「搜:」开头就调 `search_memory`(只搜 life),把工具结果原样
 * 记下来;别的消息直接回话。每次请求的提示词和工具 schema 都留档。
 */
class SearchScriptProvider implements LlmProvider {
  readonly name = 'life-search-wiring-script'
  readonly systems: string[] = []
  readonly results: string[] = []
  searchSchema: unknown

  async *stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    this.systems.push((req.system ?? '') + (req.systemVolatile ?? ''))
    this.searchSchema = (req.tools ?? []).find((t) => t.name === 'search_memory')?.inputSchema ?? this.searchSchema
    const last = [...req.messages].reverse().find((m) => m.role === 'user')
    const content = last?.content
    if (Array.isArray(content) && content.some((b) => (b as { type?: string }).type === 'tool_result')) {
      this.results.push(JSON.stringify(content))
      yield { type: 'text', text: '查到了。' }
      yield { type: 'end', stopReason: 'end_turn' }
      return
    }
    const text = typeof content === 'string' ? content : ''
    if (text.startsWith(SEARCH_PREFIX)) {
      yield {
        type: 'tool_use',
        toolUse: {
          type: 'tool_use',
          id: `search-${this.results.length}`,
          name: 'search_memory',
          input: { query: text.slice(SEARCH_PREFIX.length), stores: ['life'] },
        },
      }
      yield { type: 'end', stopReason: 'tool_use' }
      return
    }
    yield { type: 'text', text: '好的。' }
    yield { type: 'end', stopReason: 'end_turn' }
  }
}

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gotong-life-search-wiring-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const task = (id: string, userId: string, payload: string): Task => ({
  id: id as Task['id'],
  from: `user:${userId}` as Task['from'],
  strategy: { kind: 'explicit', to: 'chat-agent' as ParticipantId },
  payload,
  origin: { orgId: 'local', userId },
  createdAt: 1,
})

describe('生活档案搜索面 — 经真实管家工厂', () => {
  it('搜得到自己的非敏感档案,搜不到敏感档案和别人的档案,条目不进自动记忆单', async () => {
    // 成员 u1 的档案:一条事业项目(可搜)、一条心境(敏感)。
    const archive = openLifeArchive({ dir: join(root, 'user', 'u1', 'life') })
    await archive.ensureRegistry()
    await archive.appendRecord({
      stream: 'career.project',
      fields: { name: '咖啡店二店', status: '搁置', resumeWhen: '租金谈下来' },
      source: { kind: 'user' },
    })
    await archive.appendRecord({ stream: 'mind.mood', fields: { mood: 2, note: '和合伙人吵架了' }, source: { kind: 'user' } })
    // 阳性对照:知识库里一篇讲同一件事的笔记。网在第一轮建好后缓存,所以要先放好。
    mkdirSync(join(root, 'user', 'u1', 'knowledge'), { recursive: true })
    writeFileSync(join(root, 'user', 'u1', 'knowledge', 'coffee.md'), '咖啡店二店选址笔记:候选三处,租金对比。\n')

    const provider = new SearchScriptProvider()
    const factory = buildButlerFactory({
      hub: { dispatch: async () => ({ kind: 'ok' }) } as unknown as Hub,
      logger: silentLogger,
      memoryRoot: root,
      governedOn: false,
      maintenanceOn: false,
      proactiveOn: false,
      runBroadcastOn: false,
      refs: () => EMPTY_REFS,
    })
    const butler = factory({
      id: 'chat-agent' as ParticipantId,
      provider,
      capabilities: ['chat'],
      system: '你是这位成员的管家。',
    })

    // 1. 非敏感档案:搜得到,命中指回 career。
    const r1 = await butler.onTask(task('t1', 'u1', `${SEARCH_PREFIX}咖啡店二店`))
    expect((r1 as { kind: string }).kind).toBe('ok')
    expect(JSON.stringify(provider.searchSchema)).toContain('"life"')
    expect(provider.results[0]).toContain('life:career.project/')
    expect(provider.results[0]).toContain('career')
    expect(provider.results[0]).toContain('租金谈下来')

    // 2. 敏感档案:同一位成员也搜不到。
    const r2 = await butler.onTask(task('t2', 'u1', `${SEARCH_PREFIX}合伙人吵架`))
    expect((r2 as { kind: string }).kind).toBe('ok')
    expect(provider.results[1]).not.toContain('life:')
    expect(provider.results[1]).not.toContain('吵架')

    // 3. 普通一轮对话提到同一件事:记忆单渲染了(知识库那条在),但里面没有档案节点。
    const r3 = await butler.onTask(task('t3', 'u1', '咖啡店二店最近怎么样了'))
    expect((r3 as { kind: string }).kind).toBe('ok')
    const sys3 = provider.systems[provider.systems.length - 1]!
    expect(sys3).toContain('[knowledge:coffee.md;')
    expect(sys3).not.toMatch(/\[life:/)
    expect(sys3).not.toContain('life:career')

    // 4. 另一位成员走同一个 router,搜不到 u1 的档案。
    const r4 = await butler.onTask(task('t4', 'u2', `${SEARCH_PREFIX}咖啡店二店`))
    expect((r4 as { kind: string }).kind).toBe('ok')
    expect(provider.results[2]).not.toContain('life:')
    expect(provider.results[2]).not.toContain('租金谈下来')
  })
})
