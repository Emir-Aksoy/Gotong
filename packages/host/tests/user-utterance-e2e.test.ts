/**
 * 「成员直接说的话」从入口一路走到记忆出口。
 *
 * 要钉住的一条泄漏路径(2026-12-30 评审发现):阿同把任务转派给专家时,任务正文是它自己写的,
 * 里面可以有它刚从财务档案读到的内容;专家那一轮又记在同一位成员名下。以前每一轮的任务正文都被
 * 当成「成员原话」记下来,整理进长期记忆后就能经出口交给外部 agent。
 *
 * 这里用真的 Hub、真的管家工厂、真的转派工具和真的整理流程走一遍,只有模型是脚本。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Hub, type Logger } from '@gotong/core'
import type { LlmProvider, LlmStreamChunk } from '@gotong/llm'
import { consolidateTiered, evidenceSources } from '@gotong/personal-memory'

import { ButlerUserActivity } from '../src/butler-user-activity.js'
import { MemoryEgressService } from '../src/memory-egress-service.js'
import { buildButlerFactory } from '../src/personal-butler-factory.js'
import { openButlerMemory } from '../src/personal-butler-memory.js'

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silentLogger }

const SAID = '帮我想想怎么还钱'
const RELAYED = '成员财务档案:存款 43210 元,负债 98765 元。请给还款方案。'

describe('转派出去的任务正文不算成员原话', () => {
  let tmp: string
  let hub: Hub

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'gotong-utterance-'))
    hub = Hub.inMemory()
    await hub.start()
  })
  afterEach(async () => {
    await hub.stop()
    rmSync(tmp, { recursive: true, force: true })
  })

  it('阿同转派时写的财务内容进不了长期原话,外部也搜不到;成员自己说的照常给', async () => {
    const memoryRoot = join(tmp, 'butler', 'memory')
    const activity = new ButlerUserActivity()
    let expertDone!: () => void
    const expertAnswered = new Promise<void>((resolve) => { expertDone = resolve })
    const build = buildButlerFactory({
      hub, logger: silentLogger, memoryRoot, userActivity: activity,
      refs: () => ({ askRoster: { listOwned: async () => [{ id: 'expert', label: '专家' }] } }) as never,
      governedOn: false, maintenanceOn: false, proactiveOn: false, runBroadcastOn: false,
    } as never)
    let calls = 0
    const front = {
      name: 'front',
      async *stream(): AsyncIterable<LlmStreamChunk> {
        if (calls++ === 0) {
          yield { type: 'tool_use', toolUse: { type: 'tool_use', id: 't1', name: 'escalate_to_expert', input: { task_summary: RELAYED } } }
          yield { type: 'end', stopReason: 'tool_use' }
        } else {
          yield { type: 'text', text: '好' }
          yield { type: 'end', stopReason: 'end_turn' }
        }
      },
    } as unknown as LlmProvider
    const expert = {
      name: 'expert',
      async *stream(): AsyncIterable<LlmStreamChunk> {
        yield { type: 'text', text: '方案如下' }
        yield { type: 'end', stopReason: 'end_turn' }
        expertDone()
      },
    } as unknown as LlmProvider
    hub.register(build({ id: 'assistant', capabilities: ['chat'], provider: front } as never, undefined, { escalateTo: 'expert' } as never) as never)
    hub.register(build({ id: 'expert', capabilities: ['chat'], provider: expert } as never) as never)

    const say = (prompt: string) => hub.dispatch({
      from: 'im:x', strategy: { kind: 'explicit', to: 'assistant' }, payload: { prompt },
      origin: { orgId: 'local', userId: 'alice' }, userUtterance: true,
    })
    expect((await say(SAID)).kind).toBe('ok')
    await expertAnswered
    for (let i = 0; i < 6; i++) await say(`二号店想开在河边 ${i}`)

    const memory = openButlerMemory({ rootDir: memoryRoot, userId: 'alice', logger: silentLogger })
    const turns = async () => (await memory.list({ limit: 100 })).filter((e) => e.kind === 'episodic')
    // 夹具自检:专家那一轮确实记在 alice 名下、带着转派的正文。
    await expect.poll(async () => (await turns()).some((e) => e.text.includes('43210'))).toBe(true)
    const relayed = (await turns()).find((e) => e.text.includes('43210'))!
    expect(evidenceSources(relayed)).toEqual([])
    const own = (await turns()).find((e) => e.text.includes(SAID))!
    expect(evidenceSources(own)).toMatchObject([{ text: SAID, direct: true }])

    const done = await consolidateTiered({ memory, force: true, keepRecent: 1, summarize: async () => '不该被用到的摘要' })
    const durable = done!.digests.map((d) => d.entry.text).join('\n')
    expect(durable).toContain(SAID)
    expect(durable).not.toMatch(/43210|98765/)

    const egress = new MemoryEgressService({ memoryRoot, userActivity: activity, logger: silentLogger })
    await egress.savePolicy('alice', { enabled: true, sources: { memory: 'allow' } })
    const search = async (query: string) => {
      const r = await egress.search({ userId: 'alice', credentialId: 'k', label: 'x' }, { query })
      if (!r.ok) throw new Error(r.message)
      return JSON.stringify(r.payload)
    }
    expect(await search('存款 负债')).not.toMatch(/43210|98765/)
    expect(await search('怎么还钱')).toContain(SAID)
  })
})
