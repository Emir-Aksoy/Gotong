/**
 * Core types for `@gotong/inbox` — the member task inbox.
 *
 * A workflow (or any agent) dispatches a Task to the `gotong.human/v1`
 * capability with a {@link HumanTaskPayload}. The `HumanInboxParticipant`
 * broker records an {@link InboxItem} and suspends the task. The assigned
 * member sees the item in their `/me` inbox, submits an {@link InboxDecision},
 * and the task resumes with that decision as its output.
 *
 * This module is pure data + the {@link InboxStore} contract — zero runtime
 * deps. `FileInboxStore` is the default backend; a SQLite one can slot in
 * behind the same interface later.
 */

/** What kind of decision the human is being asked to make. */
export type InboxKind = 'approval' | 'choice' | 'edit'

/** One pickable option for a `kind: 'choice'` item. */
export interface InboxChoiceOption {
  value: string
  label?: string
}

/** Field hints for a `kind: 'edit'` item (the member edits free text). */
export interface InboxEditField {
  label?: string
  placeholder?: string
  defaultValue?: string
  /** Render a multi-line textarea instead of a single-line input. */
  multiline?: boolean
}

/**
 * The payload a workflow / agent dispatches to `gotong.human/v1`. The
 * `human:` step sugar (workflow schema) and a raw dispatch both produce this
 * shape; the broker validates it in `handleTask`.
 */
export interface HumanTaskPayload {
  /** The v4 user id who must act. */
  assignee: string
  kind: InboxKind
  /** The question / instruction shown to the member. */
  prompt: string
  /** Short display title; falls back to `prompt`. */
  title?: string
  /** Required for `kind: 'choice'`. */
  options?: InboxChoiceOption[]
  /** Optional hints for `kind: 'edit'`. */
  editField?: InboxEditField
}

/**
 * The decision a member submits. The whole object becomes the human step's
 * output, so downstream `$step.output.*` refs are ergonomic
 * (`$gate.output.approved == true`, `$pick.output.value`, …). Carries its own
 * `kind` discriminant so a resolve handler can check it matches the item.
 */
export type InboxDecision =
  // inbox-gov M3 — three outcomes on one approval axis. `changesRequested` is
  // ADDITIVE (the binary `approved` contract is unchanged, so existing
  // workflows / `$gate.output.approved` refs keep working): approve →
  // {approved:true}; request changes → {approved:false, changesRequested:true,
  // comment}; reject → {approved:false}. Authors branch with
  // `when: $gate.output.changesRequested == true` to loop back to a revise step.
  | { kind: 'approval'; approved: boolean; changesRequested?: boolean; comment?: string }
  | { kind: 'choice'; value: string }
  | { kind: 'edit'; value: string }

/**
 * The immediate parent that dispatched the human task — the last ancestry
 * node. `by` is the dispatcher's participant id; for a workflow human step
 * it's `workflow:<id>`, which is what `resolve` resumes after the child.
 */
export interface InboxParent {
  taskId: string
  by: string
}

/**
 * One entry in an item's action trail (inbox-gov M1+). The `audit_log` table
 * is the authoritative by-identity record; this lives ON the item so the
 * `/me` panel can show a self-contained history ("resolved by you", later
 * "delegated to …") without a cross-table join. Append-only.
 */
export interface InboxEvent {
  /** What happened. Extended by later inbox-gov milestones (claim …). */
  type: 'resolved' | 'delegated'
  /** The user who performed the action (the assignee resolving; the delegator). */
  actor?: string
  /** The new assignee, for a `delegated` event. */
  to?: string
  /** Optional free-text note (an approval comment, or a handoff reason). */
  note?: string
  at: number
}

/**
 * One inbox item — persisted as `<spaceRoot>/inbox/<itemId>.json`. `itemId`
 * IS the suspended human Task's id, so `resolve` can look up the parked
 * `suspended_tasks` row by it directly.
 */
export interface InboxItem {
  /** Stable id = the suspended human Task's id. */
  itemId: string
  /** The user who must act. */
  userId: string
  /**
   * What created this item — a free-form tag the resolve layer can key off. A
   * workflow human step leaves it unset; the resident butler's governed-action
   * park sets `'butler'` so `HostInboxService` can push the outcome back to the
   * member's IM once they resolve it. Additive + optional: unset everywhere else,
   * so it is zero-behaviour-change for every existing item.
   */
  source?: string
  kind: InboxKind
  prompt: string
  title?: string
  options?: InboxChoiceOption[]
  editField?: InboxEditField
  /** The dispatching parent, if any (absent on a context-free direct dispatch). */
  parent?: InboxParent
  /**
   * Whether the parent is a workflow runner (resolve resumes it after the
   * child), a bare agent (resolve only resumes the child — the agent already
   * got its `suspended` result and decides what to do), or none.
   */
  parentKind: 'workflow' | 'agent' | 'none'
  /**
   * IMA-M1 — may this item be resolved from an IM chat (`/approve <id>`)?
   * A WHITELIST flag, fail-closed: only writers that explicitly opt in set it
   * (the workflow human-step broker; the butler park for hub-internal actions).
   * Unset — every pre-existing item, steward parks, any future
   * writer — stays web-only with zero registration needed. Deciding this at
   * WRITE time (not at IM-read time) keeps the risk call in one authoritative
   * place; the IM surface only ever reads the flag.
   *
   * "Whitelist" binds the WRITERS, and a writer that serves a whole tool family
   * owes the same discipline INSIDE itself: the butler park once excluded a few
   * tool-name shapes and let everything else through, so a later milestone's
   * five new tools opted themselves in without anyone deciding (Codex 九轮).
   * `IM_APPROVABLE_TOOLS` in `personal-butler-escalation.ts` is that inner list.
   */
  imApprovable?: true
  /**
   * IMA — does `prompt` already say what `title` says? Set by writers that
   * BUILD the prompt out of the title (the butler park embeds the action title
   * verbatim in its sentence), so a one-line renderer can print the prompt
   * alone instead of `title · prompt` and waste budget saying it twice.
   *
   * Structural on purpose (Codex 九轮). The renderer used to work this out by
   * looking for the framework's own 「title」 delimiters in the body, on the
   * theory that untrusted text has had its 「」 downgraded. That holds for the
   * butler writer — and only for it: `HumanInboxParticipant` stores `prompt` /
   * `title` byte-for-byte, and a workflow human step's prompt can be `$ref`-
   * inlined model output. So the body's delimiters were forgeable, and forging
   * them dropped the human-authored title off the row. The writer knows this
   * fact for certain; the renderer can only guess at it.
   *
   * Unset = "no claim" — render both. Never trust it to mean the opposite.
   */
  titleInPrompt?: true
  /**
   * 只能由 `userId` 本人决定,不能转给别人。由写入方在建项时声明(与 `imApprovable` 同一种
   * 姿态:写入方知道这件事,下游只读这个标记)。
   *
   * 为什么需要:转派之后 `userId` 就换成了接手的人,`resolve` 只认当前的 `userId`——对多数
   * 待批项这正是转派的意义。但有的决定是关于**本人的东西**的(记忆出口的「先问」:要不要让
   * 外部 agent 读你的档案),换一个人来批,等于别人替你同意读你的记忆。
   *
   * 不设 = 可以转派(所有既有的写入方都不设,行为不变)。
   */
  nonDelegable?: true
  status: 'pending' | 'resolved'
  /** Set once resolved — the decision the member submitted. */
  decision?: InboxDecision
  /**
   * Append-only action trail (inbox-gov M1+). Absent on items created before
   * this field existed; `markResolved` seeds the `resolved` entry. Distinct
   * from the `audit_log` table — that is the org-wide by-identity record; this
   * is the per-item timeline the member sees in `/me`.
   */
  history?: InboxEvent[]
  createdAt: number
  resolvedAt?: number
}

/**
 * A caller-supplied predicate on the item as it exists *at the moment of the
 * transition*. `false` ⇒ the store refuses with `InboxError('stale_item')` and
 * writes nothing.
 *
 * Why this lives in the store contract and not in the caller (Codex 七轮 H1):
 * an item id is **not** a generation. `write()` overwrites an existing id
 * unconditionally and resets `status` to `pending` — the butler tool-loop does
 * exactly that, re-parking a *different* action under the same `task.id`. So a
 * caller that re-reads the item, checks "is this still the thing I showed the
 * human", and then calls `markResolved(itemId, …)` has a window between its
 * check and the store's write: the pending-only guard cannot see the swap
 * (the new generation is pending too). Only a predicate evaluated inside the
 * store's own atomic transition closes it.
 */
export type InboxExpectation = (item: InboxItem) => boolean

/**
 * Persistence contract for inbox items. `FileInboxStore` is the default;
 * keep this narrow so a SQLite implementation can drop in unchanged.
 */
export interface InboxStore {
  /** Create the on-disk tree if missing. Idempotent. */
  ensureDirs(): void
  /** Persist (create or overwrite) one item, atomically. */
  write(item: InboxItem): Promise<void>
  /** Read one item by id; `null` if absent. */
  get(itemId: string): Promise<InboxItem | null>
  /** All `pending` items for a user, newest first. */
  listPending(userId: string): Promise<InboxItem[]>
  /**
   * Transition an item `pending → resolved` carrying the decision. This is the
   * race guard: it throws `InboxError('already_resolved')` when the item is not
   * pending (so a second `resolve` is rejected BEFORE any `hub.resumeTask`
   * runs), and `InboxError('not_found')` when the item is missing. Returns the
   * updated item.
   *
   * `expect` is the **generation** guard (Codex 七轮 H1) and it must be
   * evaluated *inside* the same atomic transition as the pending check — see
   * {@link InboxExpectation} for why checking it anywhere else is a TOCTOU.
   */
  markResolved(
    itemId: string,
    decision: InboxDecision,
    now?: number,
    expect?: InboxExpectation,
  ): Promise<InboxItem>
  /**
   * inbox-gov M2 — hand a still-`pending` item to a new assignee. Like
   * {@link markResolved} this is a pending-only guarded transition: it throws
   * `InboxError('already_resolved')` when the item is not pending (a resolved
   * item can't be handed off) and `InboxError('not_found')` when missing. It
   * rewrites `userId` to `toUserId` and appends a `delegated` history event
   * (`actor` = the delegator, `to` = the new assignee). The item stays pending;
   * the parked task row is untouched (resume still keys off the item id).
   *
   * `opts.expect` is the same **generation** guard {@link markResolved} takes,
   * for the same reason (Codex 九轮): a handoff is a decision about a specific
   * action — "Bob should look at THIS" — and the pending-only check cannot see
   * a re-park, because the new generation is pending too. Without it Alice can
   * read "read a file", have the butler re-park "send money" under the same id,
   * and hand Bob the second one under her name. Evaluated inside the same
   * atomic transition as the pending check.
   */
  delegate(
    itemId: string,
    toUserId: string,
    opts: { actor: string; note?: string; now?: number; expect?: InboxExpectation },
  ): Promise<InboxItem>
}

// --- Errors ----------------------------------------------------------------

export type InboxErrorCode =
  | 'not_found'
  | 'already_resolved'
  | 'forbidden'
  | 'invalid_decision'
  | 'invalid_payload'
  /** inbox-gov M2 — the delegate target is missing, unknown, or the caller itself. */
  | 'invalid_target'
  /** 这一项声明了 `nonDelegable`:只能本人决定,不能转派。 */
  | 'not_delegable'
  /**
   * The item id still exists and is still pending, but it is no longer the
   * generation the caller was answering — the row was overwritten by a newer
   * park under the same id. Distinct from `already_resolved` on purpose: the
   * honest thing to tell the human is "this one changed, look again", not
   * "someone already decided". See {@link InboxExpectation}.
   */
  | 'stale_item'

/** Typed error so callers map `.code` to an HTTP status instead of parsing strings. */
export class InboxError extends Error {
  readonly code: InboxErrorCode
  constructor(code: InboxErrorCode, message: string) {
    super(message)
    this.name = 'InboxError'
    this.code = code
  }
}
