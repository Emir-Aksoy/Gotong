import type { NewMemoryEntry } from '@gotong/services-sdk'

let n = 0

/**
 * 一条带证据封装的长期记忆,形状与整理、`remember` 落盘的相同(`personal-memory` 的
 * `packEvidence`):正文就是成员原话,封装里记着原话的位置和「成员直接说的」标记(`direct`)。
 *
 * 出口只给这种条目。真正由整理产生的条目能不能过,在 memory-egress-service.test.ts 里另有
 * 一条走真实整理流程的用例守着,免得这里的手写形状与实际脱节。
 */
export function quoted(text: string): NewMemoryEntry {
  return {
    kind: 'semantic',
    text,
    meta: { evidence: { v: 1, sources: [{ sourceId: `src-${++n}`, speaker: 'user', start: 0, end: text.length, direct: true }] } },
  }
}
