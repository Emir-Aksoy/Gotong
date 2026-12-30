/**
 * HostInboxService — host-side orchestration for the member task inbox.
 *
 * Implements the web layer's duck-typed `InboxSurface` *structurally* (no
 * import — web stays zero-dep on `@gotong/inbox`). This is the only place the
 * concrete `Hub` + `IdentityStore` meet, so the two-step resume lives here:
 *
 *   resolve(itemId, userId, decision):
 *     1. load + ownership + pending checks (typed errors → HTTP status)
 *     2. validate the decision against the item's kind
 *     3. markResolved — the RACE GUARD: a second / concurrent resolve is
 *        rejected here, BEFORE any hub.resumeTask runs
 *     4. resume the CHILD broker task with `{ answer: decision }` → its ok
 *        result lands in the transcript → remove its parked row
 *     5. resume the PARENT workflow run (if any) → its
 *        refreshSuspendedStepRecord reads the child's ok → the human step's
 *        output becomes the decision → the run continues (or re-suspends on
 *        another human step) → remove the parent row only if it didn't
 *        re-suspend
 *
 * Child strictly BEFORE parent: until the child resumes, the parent's
 * `hub.taskResult(childTaskId)` is still `suspended`, so resuming the parent
 * first just re-parks it (harmless, but no progress).
 */

import type { Hub, Task, TaskResult } from '@gotong/core'
import {
  InboxError,
  type InboxDecision,
  type InboxExpectation,
  type InboxItem,
  type InboxStore,
} from '@gotong/inbox'
import { AUDIT_ACTIONS, type WriteAuditLogInput } from '@gotong/identity'

/**
 * Fired after an item is fully resolved (child — and, for a workflow parent, the
 * parent — resumed). `childResult` is the resumed broker task's outcome (an
 * approval-gated butler turn's closing message, say) or `null` when the child
 * wasn't parked. The butler push-back (S1-M3) uses this to deliver the outcome to
 * the member's IM. Best-effort by contract: the callback must never throw back
 * into resolve (the decision is already committed).
 */
export type InboxResolvedHook = (ctx: {
  item: InboxItem
  decision: InboxDecision
  childResult: TaskResult | null
}) => void

/** One parked row, as `SuspendedTaskLookup` hands it back. */
type SuspendedTaskRow = NonNullable<ReturnType<SuspendedTaskLookup['getSuspendedTask']>>

/** What HostInboxService needs from the identity store. */
export interface SuspendedTaskLookup {
  getSuspendedTask(
    taskId: string,
  ): { agentId: string; state: unknown; taskJson: string; corrupt?: boolean } | null
  removeSuspendedTask(taskId: string): number
  /**
   * R9 — compare-and-set claim (`SET claimed_at WHERE task_id=? AND claimed_at
   * IS NULL`). Returns true iff THIS caller won it.
   *
   * REQUIRED, not optional (unlike the two sinks below): it is the mutex that
   * keeps two sibling human steps of one workflow run from resuming that run
   * twice (Codex 九轮 H1b). An optional method a test double may omit is a
   * security gate a test double may silently switch off — every real caller
   * passes the IdentityStore, which has had this since R9.
   */
  claimSuspendedTask(taskId: string, claimedAt: number): boolean
  /**
   * inbox-gov M1 — optional governance audit sink. The real IdentityStore
   * satisfies it; tests can omit it. Resolve writes one `inbox_resolve` row so
   * the generic audit query/export surfaces "who decided this human step". An
   * audit fault must NEVER fail an already-committed decision (best-effort).
   */
  writeAuditLog?(input: WriteAuditLogInput): unknown
  /**
   * inbox-gov M2 — resolve a delegate target by email. The member hands a task
   * off by typing an email (never a user id), so we never expose the directory.
   * Optional only so tests can supply a fake; the real store always has it.
   */
  getUserByEmail?(email: string): { id: string } | null
}

/** Minimal logger shape — the host's structured logger satisfies it. */
interface InboxLogger {
  warn(msg: string, data?: Record<string, unknown>): void
  error(msg: string, data?: Record<string, unknown>): void
}

export interface HostInboxServiceOptions {
  hub: Pick<Hub, 'resumeTask'>
  store: InboxStore
  identity: SuspendedTaskLookup
  logger?: InboxLogger
  /**
   * Optional post-resolve hook (S1-M3). Fired once, after the child (and any
   * workflow parent) resume, with the child's outcome. Used to push a butler
   * governed-action outcome back to the member's IM. Best-effort — a throw is
   * caught and logged; the decision is already committed.
   */
  onResolved?: InboxResolvedHook
}

/** Public projection of an inbox item — matches web's `InboxItemView`. */
interface InboxItemView {
  itemId: string
  kind: string
  prompt: string
  title?: string
  options?: unknown[]
  editField?: unknown
  createdAt: number
  /** 这一项只能本人决定——界面据此不显示「转派」。 */
  nonDelegable?: true
  /**
   * inbox-gov M2 — the note from the most recent handoff, so the new assignee
   * sees WHY this landed in their inbox ("handed off with context"). Only the
   * note text is surfaced — never the delegator's user id (no directory leak).
   */
  handoffNote?: string
}

export class HostInboxService {
  private readonly hub: Pick<Hub, 'resumeTask'>
  private readonly store: InboxStore
  private readonly identity: SuspendedTaskLookup
  private readonly log: InboxLogger | undefined
  private readonly onResolved: InboxResolvedHook | undefined

  constructor(opts: HostInboxServiceOptions) {
    this.hub = opts.hub
    this.store = opts.store
    this.identity = opts.identity
    this.log = opts.logger
    this.onResolved = opts.onResolved
  }

  async listPending(userId: string): Promise<InboxItemView[]> {
    const items = await this.store.listPending(userId)
    return items.map(toView)
  }

  async resolve(args: {
    itemId: string
    userId: string
    decision: unknown
    /**
     * IMA-M2 — audit channel tag. The web route omits it (audit row keeps
     * 'v4-session' byte-for-byte); the IM approval path passes `im:<platform>`,
     * recorded as actorSource 'im' + metadata.via — "who decided WHERE" stays
     * an honest queryable fact, not flattened away.
     */
    via?: string
    /**
     * Codex 七轮 H1 — the generation the caller believes it is answering,
     * checked INSIDE the store's atomic transition (see `InboxExpectation`).
     * Callers that address an item by something narrower than its id — the IM
     * short code is a content fingerprint — must pass it: everything below
     * (`validateDecision`, the audit row, the resume) is computed from the
     * item read here, and without this guard a re-park between that read and
     * the write would silently retarget all of it.
     */
    expect?: InboxExpectation
  }): Promise<void> {
    const { itemId, userId, decision } = args
    const item = await this.store.get(itemId)
    if (!item) throw new InboxError('not_found', `inbox item '${itemId}' not found`)
    if (item.userId !== userId) {
      throw new InboxError('forbidden', `inbox item '${itemId}' belongs to another user`)
    }
    if (item.status !== 'pending') {
      throw new InboxError('already_resolved', `inbox item '${itemId}' is already ${item.status}`)
    }
    const validated = validateDecision(item, decision)

    // The parked task is read HERE, next to the item every check above ran on
    // (Codex 八轮 H1). It used to be re-read after the commit, by bare itemId —
    // and a park writes the `suspended_tasks` row BEFORE the inbox item
    // (`main.ts` suspendNotifier), so between those two writes a resolve would
    // verify generation N of the item and then resume generation N+1 of the
    // task. The generation guard is worth exactly as much as the thing it
    // guards: if what runs is looked up again afterwards, it guards nothing.
    // Taking the snapshot now means a later re-park is IGNORED rather than
    // silently obeyed — we resume the task the human actually approved.
    const parked = this.identity.getSuspendedTask(itemId)

    // RACE GUARD — flip pending→resolved before any resume. A concurrent or
    // repeat resolve hits already_resolved inside markResolved and never
    // touches the hub. The predicate rides along as the generation guard: both
    // are evaluated under the store's per-item lock, so nothing can slip
    // between the check and the write.
    //
    // Ownership and kind are pinned to the FRESH item too (Codex 八轮 H2).
    // Everything above ran on a snapshot read outside that lock, and `delegate`
    // takes the lock separately: it hands the item to somebody else while
    // leaving it pending and leaving every fingerprinted field untouched. Alice
    // could therefore pass the ownership check, lose the item to Bob, and still
    // land her decision on it. `kind` is pinned for the same reason —
    // `validateDecision` ran against the snapshot's kind.
    //
    // 顺着同一条理由再钉两项(Codex 九轮 L):**下面 resume 用的是快照**。
    // `resumeParent` 完全按 `item.parentKind` / `item.parent` 走,而这两项来自
    // 锁外那次读。它们在提交那一刻若已经不是盘上的样子,这次决定就落在 A 上、
    // 续跑的是 B 的父级。钉住 = 「我批的那一代,和我接着要续跑的那一代,是同一代」。
    const parentTaskId = item.parent?.taskId
    const expect: InboxExpectation = (fresh) =>
      fresh.userId === userId &&
      fresh.kind === item.kind &&
      fresh.parentKind === item.parentKind &&
      fresh.parent?.taskId === parentTaskId &&
      (args.expect?.(fresh) ?? true)
    await this.store.markResolved(itemId, validated, undefined, expect)

    // Governance audit (inbox-gov M1) — record the committed decision right
    // after the race guard, BEFORE resume mechanics, so the row faithfully
    // reflects "this member made this decision" regardless of downstream
    // resume outcome. Best-effort: never fail a committed decision.
    this.recordResolveAudit(item, validated, userId, args.via)

    // Two-step resume — child strictly before parent.
    const child = await this.resumeChild(item, validated, parked)
    if (child.resumed) await this.resumeParent(item)

    // Post-resolve hook (S1-M3) — deliver a butler governed-action outcome back
    // to the member's IM. Best-effort: a hook throw must never surface a failure
    // for an already-committed decision.
    if (this.onResolved) {
      try {
        this.onResolved({ item, decision: validated, childResult: child.result })
      } catch (err) {
        this.log?.warn('inbox resolve: onResolved hook threw; decision already committed', {
          itemId: item.itemId,
          err,
        })
      }
    }
  }

  /** inbox-gov M1 — write one `inbox_resolve` audit row (best-effort). */
  private recordResolveAudit(
    item: InboxItem,
    decision: InboxDecision,
    userId: string,
    via?: string,
  ): void {
    if (typeof this.identity.writeAuditLog !== 'function') return
    try {
      this.identity.writeAuditLog({
        action: AUDIT_ACTIONS.INBOX_RESOLVE,
        // IMA-M2 — the enum stays a closed set ('im' is one value, the FED-M4
        // 'federated' pattern); the channel detail (`im:telegram`) rides in
        // metadata.via. Web path (via unset) keeps 'v4-session' byte-for-byte.
        actorSource: via ? 'im' : 'v4-session',
        actorUserId: userId,
        metadata: {
          itemId: item.itemId,
          kind: item.kind,
          parentKind: item.parentKind,
          outcome: outcomeOf(decision),
          ...(via ? { via } : {}),
        },
        success: true,
      })
    } catch (err) {
      this.log?.warn('inbox resolve: audit write failed; decision already committed', {
        itemId: item.itemId,
        err,
      })
    }
  }

  /**
   * inbox-gov M2 — hand a pending item off to another member, identified by
   * email (never a user id — the directory is never exposed to members). The
   * item stays pending under the new assignee; no resume happens. Throws a
   * typed error (`.code`) the route maps to an HTTP status.
   */
  async delegate(args: {
    itemId: string
    userId: string
    toEmail: string
    note?: string
  }): Promise<void> {
    const { itemId, userId, toEmail, note } = args
    const item = await this.store.get(itemId)
    if (!item) throw new InboxError('not_found', `inbox item '${itemId}' not found`)
    if (item.userId !== userId) {
      throw new InboxError('forbidden', `inbox item '${itemId}' belongs to another user`)
    }
    if (item.status !== 'pending') {
      throw new InboxError('already_resolved', `inbox item '${itemId}' is already ${item.status}`)
    }
    // 先于查邮箱拒绝:否则「这一项不能转派」会被「没有这个邮箱」盖住,还顺带让人能试探邮箱。
    // 权威的那一道在 store 的锁里(同一个判据),这里只是早点说清楚。
    if (item.nonDelegable === true) {
      throw new InboxError('not_delegable', `inbox item '${itemId}' can only be decided by its owner`)
    }

    // Resolve the target by email, fail-closed. A member can only hand off to a
    // real user, and never to themselves (that would be a no-op handoff).
    const email = typeof toEmail === 'string' ? toEmail.trim() : ''
    if (email.length === 0) throw new InboxError('invalid_target', 'a target email is required')
    const target =
      typeof this.identity.getUserByEmail === 'function'
        ? this.identity.getUserByEmail(email)
        : null
    if (!target) throw new InboxError('invalid_target', `no user with email '${email}'`)
    if (target.id === userId) {
      throw new InboxError('invalid_target', 'cannot delegate an item to yourself')
    }

    // Generation guard (Codex 九轮). Everything checked above ran on a snapshot
    // read OUTSIDE the store's per-item lock, and an item id is not a
    // generation: the butler tool-loop re-parks a DIFFERENT action under the
    // same task id, and the store's pending-only check waves that through
    // because the new generation is pending too. A handoff is a decision about
    // a specific action — "Bob should look at this one" — so if the item is no
    // longer the one Alice read, refuse rather than hand Bob something she
    // never saw, under her name.
    //
    // Pinned fields = ownership + the four the IM short code fingerprints
    // (`imShortId`), so the two paths agree on what "the same item" means.
    const expect: InboxExpectation = (fresh) =>
      fresh.userId === userId &&
      fresh.kind === item.kind &&
      fresh.createdAt === item.createdAt &&
      fresh.title === item.title &&
      fresh.prompt === item.prompt
    await this.store.delegate(itemId, target.id, { actor: userId, note, expect })
    this.recordDelegateAudit(item, userId, target.id, note)
  }

  /** inbox-gov M2 — write one `inbox_delegate` audit row (best-effort). */
  private recordDelegateAudit(
    item: InboxItem,
    fromUserId: string,
    toUserId: string,
    note: string | undefined,
  ): void {
    if (typeof this.identity.writeAuditLog !== 'function') return
    try {
      this.identity.writeAuditLog({
        action: AUDIT_ACTIONS.INBOX_DELEGATE,
        actorSource: 'v4-session',
        actorUserId: fromUserId,
        // The handoff reason itself stays in the item history (visible to the
        // two members); the audit row records only that a note was attached.
        metadata: {
          itemId: item.itemId,
          kind: item.kind,
          from: fromUserId,
          to: toUserId,
          hasNote: typeof note === 'string' && note.length > 0,
        },
        success: true,
      })
    } catch (err) {
      this.log?.warn('inbox delegate: audit write failed; handoff already committed', {
        itemId: item.itemId,
        err,
      })
    }
  }

  /**
   * Resume the parked broker task, injecting the decision as its answer.
   * Returns `{ resumed: false, result: null }` when the child wasn't parked
   * (nothing to resume → leave the parent alone too; the decision is still
   * recorded), else the resumed broker's `result` (the outcome the post-resolve
   * hook pushes back).
   */
  private async resumeChild(
    item: InboxItem,
    decision: InboxDecision,
    /** The row read alongside the item this decision was checked against (八轮 H1). */
    row: SuspendedTaskRow | null,
  ): Promise<{ resumed: boolean; result: TaskResult | null }> {
    if (!row || row.corrupt) {
      this.log?.warn('inbox resolve: child task not parked; decision recorded only', {
        itemId: item.itemId,
      })
      return { resumed: false, result: null }
    }
    let childTask: Task
    try {
      childTask = JSON.parse(row.taskJson) as Task
    } catch (err) {
      this.log?.error('inbox resolve: child task_json corrupt', { itemId: item.itemId, err })
      return { resumed: false, result: null }
    }
    // Merge the persisted park state UNDER `{ answer }`. The human-step broker /
    // approval gate only read `.answer` (returning the decision / forwarding the
    // send), so the extra fields are inert for them. But a participant whose
    // handleResume needs its carried state — the resident butler re-finds the
    // parked tool call and its tool-loop conversation from `row.state` — gets
    // both the state AND the decision in one payload.
    const result = await this.hub.resumeTask(row.agentId, childTask, {
      ...asObject(row.state),
      answer: decision,
    })
    // Remove the child row only when the broker actually settled. A lifecycle-
    // aware outbound participant (e.g. an approval-gated A2A agent whose remote
    // returns a `working` Task) RE-parks on this very resume — approving it kicks
    // off the poll loop. The notifier already wrote a fresh row (INSERT OR
    // REPLACE under the same id) with a FINITE resumeAt; removing it here would
    // strand the poll. Mirror resumeParent's same guard. We still `return true`:
    // for a workflow parent, resumeParent re-reads the (now re-suspended) child,
    // re-parks the run at that finite resumeAt, and the sweep converges both.
    if (result.kind !== 'suspended') this.identity.removeSuspendedTask(item.itemId)
    return { resumed: true, result }
  }

  /** Resume the parent workflow run, if the dispatcher was a workflow. */
  private async resumeParent(item: InboxItem): Promise<void> {
    if (item.parentKind !== 'workflow' || !item.parent) return
    const parent = item.parent
    const row = this.identity.getSuspendedTask(parent.taskId)
    if (!row || row.corrupt) {
      this.log?.warn('inbox resolve: parent workflow not parked', {
        itemId: item.itemId,
        parentTaskId: parent.taskId,
      })
      return
    }
    // Cross-check by DATA, not ancestry position: the parked row's agent must
    // equal the parent we recorded. Guards a taskId collision / corrupt item
    // from resuming the wrong participant.
    if (row.agentId !== parent.by) {
      this.log?.error('inbox resolve: parent agent mismatch; skipping parent resume', {
        itemId: item.itemId,
        expected: parent.by,
        got: row.agentId,
      })
      return
    }
    let parentTask: Task
    try {
      parentTask = JSON.parse(row.taskJson) as Task
    } catch (err) {
      this.log?.error('inbox resolve: parent task_json corrupt', { itemId: item.itemId, err })
      return
    }
    // MUTEX (Codex 九轮 H1b). The child resume is protected — one item, one
    // per-item lock in the store, one `already_resolved` guard. The PARENT is
    // not: a workflow run with two parallel human steps parks ONE row that
    // BOTH items point at, and two members resolving their own steps at the
    // same second each read that row, each pass every check above, and each
    // call `resumeTask` — the run advances twice off one parking.
    //
    // The claim is the same compare-and-set the resume sweep uses, so the two
    // paths exclude each other as well (a due sweep can't re-enter a run an
    // inbox resolve is already resuming). Losing the claim is not an error:
    // somebody else owns this resume.
    //
    // No release on the failure path — deliberately the same posture as the
    // sweep: a claimant that dies between claim and terminal-remove leaves the
    // row claimed, and `reclaimStaleSuspendedClaims` (wired in main.ts, runs
    // over ALL claimed rows, not just due ones) returns it to the pool. Adding
    // a release here would be a second, weaker copy of that mechanism.
    if (!this.identity.claimSuspendedTask(parent.taskId, Date.now())) {
      this.log?.warn('inbox resolve: parent resume already claimed; skipping', {
        itemId: item.itemId,
        parentTaskId: parent.taskId,
      })
      return
    }
    const result = await this.hub.resumeTask(parent.by, parentTask, row.state)
    // Remove the parent row only when the run finished. If it re-suspended on
    // ANOTHER human step, the notifier already wrote a fresh row (INSERT OR
    // REPLACE) — removing it here would lose that parking.
    if (result.kind !== 'suspended') this.identity.removeSuspendedTask(parent.taskId)
  }
}

/** Spread-safe view of a persisted park state (object → itself, else `{}`). */
function asObject(state: unknown): Record<string, unknown> {
  return state && typeof state === 'object' ? (state as Record<string, unknown>) : {}
}

/**
 * inbox-gov M1 — a SHORT outcome label for the audit row. Approval → the
 * verdict; choice → the picked option (already short, validated against the
 * offered set). Edit free-text is deliberately NOT put in the audit metadata
 * (the column is for small facts, not blobs) — just `'edited'`.
 */
function outcomeOf(decision: InboxDecision): string {
  if (decision.kind === 'approval') {
    if (decision.changesRequested) return 'changes_requested'
    return decision.approved ? 'approved' : 'rejected'
  }
  if (decision.kind === 'choice') return decision.value
  return 'edited'
}

function toView(item: InboxItem): InboxItemView {
  const v: InboxItemView = {
    itemId: item.itemId,
    kind: item.kind,
    prompt: item.prompt,
    createdAt: item.createdAt,
  }
  if (item.title !== undefined) v.title = item.title
  if (item.options !== undefined) v.options = item.options
  if (item.editField !== undefined) v.editField = item.editField
  if (item.nonDelegable === true) v.nonDelegable = true
  // Surface the latest handoff note (if any) so the recipient sees the context.
  for (let i = (item.history?.length ?? 0) - 1; i >= 0; i--) {
    const e = item.history![i]!
    if (e.type === 'delegated') {
      if (typeof e.note === 'string' && e.note.length > 0) v.handoffNote = e.note
      break
    }
  }
  return v
}

/**
 * Validate the submitted decision against the item's kind, returning the
 * normalised `InboxDecision` that becomes the human step's output. Throws
 * `InboxError('invalid_decision')` on a mismatch so the route returns 400.
 */
function validateDecision(item: InboxItem, raw: unknown): InboxDecision {
  if (!raw || typeof raw !== 'object') {
    throw new InboxError('invalid_decision', 'decision must be an object')
  }
  const d = raw as Record<string, unknown>
  if (d.kind !== item.kind) {
    throw new InboxError(
      'invalid_decision',
      `decision.kind '${String(d.kind)}' must match item kind '${item.kind}'`,
    )
  }
  if (item.kind === 'approval') {
    if (typeof d.approved !== 'boolean') {
      throw new InboxError('invalid_decision', "approval decision requires a boolean 'approved'")
    }
    const out: InboxDecision = { kind: 'approval', approved: d.approved }
    // inbox-gov M3 — "request changes" is approved=false PLUS an explicit flag,
    // and (unlike a bare reject) MUST carry a comment so the revise step has
    // something to act on. Reject "approve + request changes" as incoherent.
    if (d.changesRequested === true) {
      if (d.approved) {
        throw new InboxError(
          'invalid_decision',
          'cannot approve and request changes in the same decision',
        )
      }
      if (typeof d.comment !== 'string' || d.comment.trim().length === 0) {
        throw new InboxError(
          'invalid_decision',
          'requesting changes requires a comment describing what to change',
        )
      }
      out.changesRequested = true
    }
    if (typeof d.comment === 'string') out.comment = d.comment
    return out
  }
  if (item.kind === 'choice') {
    if (typeof d.value !== 'string') {
      throw new InboxError('invalid_decision', "choice decision requires a string 'value'")
    }
    const allowed = (item.options ?? []).map((o) => o.value)
    if (allowed.length > 0 && !allowed.includes(d.value)) {
      throw new InboxError('invalid_decision', `choice value '${d.value}' is not an offered option`)
    }
    return { kind: 'choice', value: d.value }
  }
  // edit
  if (typeof d.value !== 'string') {
    throw new InboxError('invalid_decision', "edit decision requires a string 'value'")
  }
  return { kind: 'edit', value: d.value }
}
