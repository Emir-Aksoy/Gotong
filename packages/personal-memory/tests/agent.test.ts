import type { Task } from '@gotong/core'
import type {
  LlmAgentToolset,
  LlmProvider,
  LlmRequest,
  LlmStreamChunk,
  LlmToolCallResult,
  LlmToolDefinition,
} from '@gotong/llm'
import { describe, expect, it } from 'vitest'

import { DEFAULT_TIERS, MemoryAugmentedAgent, PersonalMemoryError } from '../src/index.js'
import { entry, makeFakeMemory } from './fake-memory.js'
import { evidenceSources } from '../src/evidence.js'

/** Minimal capturing provider — plain text, no tools. Records every request. */
class CaptureProvider implements LlmProvider {
  readonly name = 'capture'
  readonly requests: LlmRequest[] = []
  async *stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    this.requests.push(req)
    yield { type: 'text', text: 'ok' }
    yield { type: 'end', stopReason: 'end_turn' }
  }
}

/** Scripted provider — one chunk-list per turn (the last entry repeats). */
class ScriptProvider implements LlmProvider {
  readonly name = 'script'
  readonly requests: LlmRequest[] = []
  private i = 0
  constructor(private readonly turns: LlmStreamChunk[][]) {}
  async *stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    this.requests.push(req)
    const turn = this.turns[Math.min(this.i, this.turns.length - 1)]!
    this.i++
    for (const c of turn) yield c
  }
}

function task(id: string, prompt: string, to = 'butler'): Task {
  return { id, from: 'user:alice', strategy: { kind: 'explicit', to }, payload: prompt }
}

/** The same turn, dispatched by an entry point that knows the member said it. */
const spoken = (id: string, prompt: string): Task => ({ ...task(id, prompt), userUtterance: true })

describe('MemoryAugmentedAgent', () => {
  it('binds remember evidence to the actual turn, original clock and owner', async () => {
    const memory = makeFakeMemory()
    const quote = '我上上周吃过烤肉'
    const now = Date.parse('2026-09-12T10:00:00Z')
    const provider = new ScriptProvider([
      [{ type: 'tool_use', toolUse: { type: 'tool_use', id: 'tu1', name: 'remember', input: { text: quote } } }, { type: 'end', stopReason: 'tool_use' }],
      [{ type: 'text', text: 'noted' }, { type: 'end', stopReason: 'end_turn' }],
    ])
    const agent = new MemoryAugmentedAgent({ id: 'butler', provider, memory,
      requireUserEvidence: true, captureNow: () => now, captureTimeZone: 'UTC', captureMeta: { userId: 'alice' } })
    expect((await agent.onTask(spoken('original', quote))).kind).toBe('ok')
    const sources = memory.entries.filter(e => e.kind === 'semantic').flatMap(evidenceSources)
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ sourceId: 'turn:original', text: quote, scope: 'alice', temporal: { observedAt: now, timeZone: 'UTC' } })
    expect(sources[0]!.calendar).toBeDefined()
    expect(sources[0]!.direct).toBe(true)
  })

  it('a prompt another agent wrote is logged, but never kept as the member\'s own words', async () => {
    const memory = makeFakeMemory()
    const relayed = '我上上周吃过烤肉'
    const provider = new ScriptProvider([
      [{ type: 'tool_use', toolUse: { type: 'tool_use', id: 'tu1', name: 'remember', input: { text: relayed } } }, { type: 'end', stopReason: 'tool_use' }],
      [{ type: 'text', text: 'noted' }, { type: 'end', stopReason: 'end_turn' }],
    ])
    const agent = new MemoryAugmentedAgent({ id: 'butler', provider, memory,
      requireUserEvidence: true, captureTimeZone: 'UTC', captureMeta: { userId: 'alice' } })
    expect((await agent.onTask(task('relay', relayed))).kind).toBe('ok')
    expect(memory.entries.map(e => e.kind)).toEqual(['episodic'])
    const turn = memory.entries[0]!
    expect(turn.text).toContain(relayed)
    expect(turn.text).not.toContain('User:')
    expect(evidenceSources(turn)).toEqual([])
    expect(turn.meta).not.toHaveProperty('calendar')
  })
  it('throws PersonalMemoryError when constructed with no memory handle', () => {
    expect(() => new MemoryAugmentedAgent({ id: 'butler', provider: new CaptureProvider() })).toThrow(
      PersonalMemoryError,
    )
  })

  it('injects the frozen memory block at the FRONT of the system prompt', async () => {
    const mem = makeFakeMemory([entry('a', 'semantic', 'user likes tea', 100)])
    const provider = new CaptureProvider()
    const agent = new MemoryAugmentedAgent({
      id: 'butler',
      provider,
      memory: mem,
      system: 'You are a helpful butler.',
    })

    const res = await agent.onTask(task('t1', 'hi'))
    expect(res.kind).toBe('ok')

    const sys = provider.requests[0]!.system!
    expect(sys.startsWith('<!-- gotong:memory:begin -->')).toBe(true)
    expect(sys).toContain('user likes tea')
    // The agent's own system prompt follows the memory block.
    expect(sys.indexOf('You are a helpful butler.')).toBeGreaterThan(sys.indexOf('user likes tea'))
  })

  it('keeps the system prefix byte-identical across turns (prompt cache preserved)', async () => {
    const mem = makeFakeMemory([entry('a', 'semantic', 'user likes tea', 100)])
    const provider = new CaptureProvider()
    const agent = new MemoryAugmentedAgent({ id: 'butler', provider, memory: mem, system: 'base' })

    await agent.onTask(task('t1', 'one'))
    await agent.onTask(task('t2', 'two'))

    expect(provider.requests.length).toBe(2)
    expect(provider.requests[1]!.system).toBe(provider.requests[0]!.system)
    // The frozen block fetched once for the whole session.
    expect(mem.listCount).toBe(1)
  })

  it('composes memory tools with a caller toolset (no name collision)', async () => {
    const extra: LlmAgentToolset = {
      listTools(): LlmToolDefinition[] {
        return [{ name: 'do_thing', description: 'x', inputSchema: { type: 'object', properties: {} } }]
      },
      async callTool(): Promise<LlmToolCallResult> {
        return { content: [{ type: 'text', text: 'done' }] }
      },
    }
    const provider = new CaptureProvider()
    const agent = new MemoryAugmentedAgent({
      id: 'butler',
      provider,
      memory: makeFakeMemory(),
      tools: extra,
    })

    await agent.onTask(task('t1', 'hi'))
    const toolNames = (provider.requests[0]!.tools ?? []).map((t) => t.name)
    expect(toolNames).toEqual(expect.arrayContaining(['remember', 'recall', 'forget', 'do_thing']))
  })

  it('renders the frozen block grouped by cluster when tierConfig is set', async () => {
    const mem = makeFakeMemory([
      entry('a', 'semantic', 'likes tea', 100, { tier: 'persona', importance: 5 }),
      entry('b', 'semantic', 'building gotong', 101, { tier: 'projects', importance: 4 }),
    ])
    const provider = new CaptureProvider()
    const agent = new MemoryAugmentedAgent({
      id: 'butler',
      provider,
      memory: mem,
      system: 'base',
      tierConfig: DEFAULT_TIERS,
    })

    await agent.onTask(task('t1', 'hi'))
    const sys = provider.requests[0]!.system!
    expect(sys).toContain('## 画像')
    expect(sys).toContain('## 项目')
    expect(sys).toContain('likes tea')
    // 画像 cluster comes before 项目 (catalog order)
    expect(sys.indexOf('## 画像')).toBeLessThan(sys.indexOf('## 项目'))
  })

  it("a mid-session remember surfaces in the NEXT session's frozen block, not this one", async () => {
    const mem = makeFakeMemory([entry('seed', 'semantic', 'user likes tea', 100)])
    // Turn 1: model calls `remember`. Turn 2: model ends.
    const provider = new ScriptProvider([
      [
        {
          type: 'tool_use',
          toolUse: {
            type: 'tool_use',
            id: 'tu1',
            name: 'remember',
            input: { text: 'user prefers morning', kind: 'semantic' },
          },
        },
        { type: 'end', stopReason: 'tool_use' },
      ],
      [
        { type: 'text', text: 'noted' },
        { type: 'end', stopReason: 'end_turn' },
      ],
    ])

    const agent1 = new MemoryAugmentedAgent({ id: 'butler', provider, memory: mem, system: 'base' })
    const res = await agent1.onTask(task('t1', 'remember I prefer morning'))
    expect(res.kind).toBe('ok')

    // The remember tool actually wrote to memory.
    expect(mem.entries.some((e) => e.text.includes('morning'))).toBe(true)
    // This session's block was frozen BEFORE the write — no leak.
    expect(agent1.memorySession.frozenBlockSync()).not.toContain('morning')

    // A NEW agent (new session) over the same memory injects the new fact.
    const provider2 = new CaptureProvider()
    const agent2 = new MemoryAugmentedAgent({
      id: 'butler',
      provider: provider2,
      memory: mem,
      system: 'base',
    })
    await agent2.onTask(task('t2', 'hi again'))
    const sys2 = provider2.requests[0]!.system!
    expect(sys2).toContain('user prefers morning')
    expect(sys2).toContain('user likes tea')
  })

  // ── frozenVolatileKinds: per-turn kinds ride systemVolatile ────────────────

  it('frozenVolatileKinds: episodic goes to systemVolatile, stable system keeps semantic', async () => {
    const mem = makeFakeMemory([
      entry('s', 'semantic', 'user likes tea', 100),
      entry('e', 'episodic', 'we talked about rain', 200),
    ])
    const provider = new CaptureProvider()
    const agent = new MemoryAugmentedAgent({
      id: 'butler',
      provider,
      memory: mem,
      system: 'base',
      frozenMemoryKinds: ['semantic', 'episodic'],
      frozenVolatileKinds: ['episodic'],
    })

    await agent.onTask(task('t1', 'hi'))
    const req = provider.requests[0]!
    expect(req.system!.startsWith('<!-- gotong:memory:begin -->')).toBe(true)
    expect(req.system).toContain('user likes tea')
    expect(req.system!.endsWith('base')).toBe(true)
    expect(req.system).not.toContain('we talked about rain')
    // Recent block: own separator first (providers concatenate verbatim), own markers.
    expect(req.systemVolatile!.startsWith('\n\n<!-- gotong:recent-memory:begin -->')).toBe(true)
    expect(req.systemVolatile!.endsWith('<!-- gotong:recent-memory:end -->')).toBe(true)
    expect(req.systemVolatile).toContain('we talked about rain')
  })

  it('frozenVolatileKinds omitted: the request is byte-identical to before', async () => {
    const seed = [entry('s', 'semantic', 'user likes tea', 100), entry('e', 'episodic', 'we talked about rain', 200)]
    const build = async (extra: Record<string, unknown>) => {
      const provider = new CaptureProvider()
      const agent = new MemoryAugmentedAgent({
        id: 'butler',
        provider,
        memory: makeFakeMemory(seed),
        system: 'base',
        frozenMemoryKinds: ['semantic', 'episodic'],
        captureTurns: false,
        ...extra,
      })
      await agent.onTask(task('t1', 'hi'))
      return provider.requests[0]!
    }
    const off = await build({})
    const empty = await build({ frozenVolatileKinds: [] })
    expect(off.systemVolatile).toBeUndefined()
    expect(off.system).toContain('we talked about rain') // still in the stable block
    expect(JSON.stringify(empty)).toBe(JSON.stringify(off))
  })

  it('frozenVolatileKinds + per-task refresh: system stable across messages, the capture shows in volatile', async () => {
    const mem = makeFakeMemory([entry('s', 'semantic', 'user likes tea', 100)])
    const provider = new CaptureProvider()
    const agent = new MemoryAugmentedAgent({
      id: 'butler',
      provider,
      memory: mem,
      system: 'base',
      frozenMemoryKinds: ['semantic', 'episodic'],
      frozenVolatileKinds: ['episodic'],
      frozenRefreshPerTask: true,
    })

    await agent.onTask(task('t1', 'my shop is called Happy Lemon'))
    await agent.onTask(task('t2', 'what is my shop called?'))
    const [r1, r2] = provider.requests
    expect(r2!.system).toBe(r1!.system) // cached prefix survives the capture
    expect(r1!.systemVolatile).toBeUndefined() // nothing captured before msg1
    expect(r2!.systemVolatile).toContain('Happy Lemon') // msg1's capture is visible
  })
})
