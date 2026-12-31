/**
 * Public type surface for `@gotong/im-adapter`.
 *
 * The contract is deliberately tiny — concrete bridges
 * (@gotong/im-telegram, @gotong/im-matrix, …) implement `ImBridge`
 * and depend on a host-supplied `ImBindingResolver`. The bridge SDK
 * itself has zero runtime deps; the only thing it ships is:
 *
 *   - shape definitions (this file)
 *   - a pure-function command parser (`./command-parser.ts`)
 *
 * Everything else — wallclock, network, persistence — is the concrete
 * bridge's responsibility. Keeping the SDK pure means a bridge can be
 * unit-tested with a fake resolver and a fake message source, no IM
 * accounts required.
 */

// ---------------------------------------------------------------------------
// Wire shapes — what bridges deliver from / send to the IM platform.
// ---------------------------------------------------------------------------

/**
 * One IM-side identity. `platform` is a stable lowercase string
 * picked by the concrete bridge — recommended values:
 *
 *   'telegram' | 'matrix' | 'lark' | 'discord' | 'slack' | 'qq'
 *
 * `platformUserId` is the platform's canonical user id (Telegram's
 * numeric `from.id`, Matrix's `@user:server` mxid, Slack's `U…`, …).
 * Bridges MUST use the canonical form, not the human handle which can
 * change.
 *
 * `displayName` is best-effort: nullable, may be stale, useful only
 * for admin-UI display ("Telegram: Alice").
 */
export interface ImUser {
  platform: string
  platformUserId: string
  displayName?: string | null
}

/**
 * An IM-side attachment that came in with the message. The bridge
 * normalises into one of these three shapes:
 *
 *   - `kind: 'image' | 'audio'` — visual / audio content that the
 *     downstream LlmAgent might want to pass as a multimodal block
 *     (see Phase 9 `LlmImageSource` / `LlmAudioSource`).
 *   - `kind: 'file'` — anything else (PDF, doc, transcript, …) —
 *     stored as an artifact, referenced by `artifact_ref` block.
 *
 * One of `url` or `bytes` MUST be set:
 *
 *   - `url`: the bridge has a CDN-style permalink (Slack, Telegram
 *     file_id resolved via getFile, …). Cheaper — adapter doesn't
 *     hold bytes in memory.
 *   - `bytes`: the bridge fetched the payload itself. Required when
 *     the platform's URL is short-lived or auth-gated.
 *
 * `mime` is best-effort; `null` means "let the consumer sniff."
 * `filename` is best-effort, useful for display.
 */
export interface ImAttachment {
  kind: 'image' | 'audio' | 'file'
  url?: string
  bytes?: Buffer | Uint8Array
  mime?: string | null
  filename?: string | null
}

/** A generated file to hand to a user (see `ImBridge.sendFile`). */
export interface ImOutboundFile {
  bytes: Buffer | Uint8Array
  /** What the user sees, including the extension. */
  filename: string
}

/**
 * One incoming message handed to the bridge from the IM platform.
 *
 * `chatId` distinguishes group chats from DMs — bridges that want to
 * reply in-thread vs in-DM must consult it. The SDK doesn't interpret
 * it; concrete bridges define their own semantics.
 *
 * `messageId` and `ts` are useful for de-dup / reordering / "reply to
 * the original message" rendering. Both may be undefined if the
 * platform doesn't surface them.
 */
export interface ImMessage {
  from: ImUser
  /** Free-form body. May be empty when `attachments` carries the payload. */
  text: string
  /**
   * `text` is not, or not entirely, what the sender typed or said: an image
   * description a vision model wrote, a failure marker, a file name, a message
   * forwarded from someone else, a quoted reply. Consumers must not keep such
   * text as the sender's own words. A voice transcript is NOT derived — it is
   * what they said. Absent = the sender's words, as far as the wire can tell.
   */
  derivedText?: true
  attachments?: ImAttachment[]
  /** Platform-side message id. Useful for "reply to" / de-dup. */
  messageId?: string
  /** Platform-side chat / room id. */
  chatId?: string
  /**
   * GRP — what kind of chat the message arrived in. `'group'` = a shared
   * room where multiple humans see the thread; `'direct'` = a 1:1 DM.
   *
   * Every bridge whose wire can tell the two apart MUST set this
   * (telegram / lark / wechat / qq / slack / discord all do): consumers
   * key session windows AND push routing off it, so a group mislabeled
   * direct records a shared room as someone's personal push address.
   * Absent is reserved for structurally-undiscriminable wires (today:
   * matrix, where "DM" is client-side account data) and malformed
   * payloads — consumers fall back to direct, which for those rooms
   * keeps the pre-GRP behavior. That residual is documented, not silent.
   */
  chatKind?: 'direct' | 'group'
  /** Unix ms when the platform claims the message was sent. */
  ts?: number
}

// ---------------------------------------------------------------------------
// Commands — what `parseImCommand(text)` returns. See `./command-parser.ts`.
// ---------------------------------------------------------------------------

/**
 * One parsed command. `kind: 'free'` is the catch-all for plain text
 * the user sent without a leading `/`; bridges typically route it
 * into a Hub dispatch against the user's default agent / workflow.
 */
export type ImCommand =
  | { kind: 'help' }
  | { kind: 'bind'; code: string }
  | { kind: 'unbind' }
  | { kind: 'agents' }
  | { kind: 'workflow'; name: string; args: string }
  // IMA-M1 — the approval loop's three verbs. `shortId` is a full 8-char
  // CONTENT fingerprint of the item (see `imShortId`), not an id prefix and
  // not a slot number: one task id gets re-parked with a different action, so
  // a code copied out of the chat log must stop matching once the action
  // changes. The host resolves it within the caller's own pending items.
  | { kind: 'inbox' }
  | { kind: 'approve'; shortId: string }
  | { kind: 'deny'; shortId: string }
  // HANDS-M3 — the credential face. `setkey` is the ONE command whose payload
  // is a secret, so its parse is deliberately un-symmetric with every verb
  // above: a malformed `/setkey …` does NOT fall through to `free` (that path
  // records the raw text into the session window, the transcript and episodic
  // memory) — it returns `mode:'help'` and DROPS the rest on the floor. The
  // rule to keep: nothing that starts with a setkey verb may ever be carried
  // as free text, and no parse result may hold text we didn't recognise.
  | { kind: 'setkey'; mode: 'paste'; target: string; secret: string }
  // `/setkey link` — ask for a one-time web link instead of pasting. Carries
  // nothing: the whole point of this mode is that the secret never enters the
  // chat at all.
  | { kind: 'setkey'; mode: 'link' }
  | { kind: 'setkey'; mode: 'help' }
  | { kind: 'keys' }
  | { kind: 'free'; text: string }

// ---------------------------------------------------------------------------
// Host-supplied glue — what the IM bridge calls back into.
// ---------------------------------------------------------------------------

/**
 * Resolves IM identities to Gotong user ids and consumes binding
 * codes. Concrete impl typically wraps `@gotong/identity`'s
 * `IdentityStore` (sync) and lifts it into Promise form so bridges
 * can `await` uniformly — including future remote / federated
 * resolvers.
 *
 * Failure semantics on `claim`:
 *   - Returns `{ ok: true, userId }` on success.
 *   - Returns `{ ok: false, reason: 'invalid' | 'expired' }` on
 *     known business-logic failure. The bridge maps the reason to a
 *     user-facing IM message (concrete copy lives in the bridge,
 *     not here, so localisations can vary per platform).
 *   - Throws on infrastructure failure (db down, etc.) so the bridge
 *     can surface a generic "try again later" without conflating
 *     with user-correctable issues.
 *
 * This shape — discriminated result, not throw — is deliberate. IM
 * users typing wrong codes is the COMMON path; thrown exceptions on
 * the hot path cost stack-trace cycles and make backpressure on a
 * Telegram bot's update loop fragile.
 */
export interface ImBindingResolver {
  /**
   * Hot-path lookup for routing incoming messages. Returns the
   * Gotong user id bound to this IM identity, or `null` when the
   * user hasn't bound yet (bridges reply with the "send `/bind
   * <code>`" prompt).
   */
  resolveUserId(platform: string, platformUserId: string): Promise<string | null>

  /** Consume a binding code from an IM `/bind <code>` invocation. */
  claim(input: {
    code: string
    platform: string
    platformUserId: string
    displayName?: string | null
  }): Promise<ClaimResult>
}

export type ClaimResult =
  | { ok: true; userId: string }
  | { ok: false; reason: 'invalid' | 'expired' }

// ---------------------------------------------------------------------------
// Bridge — concrete platforms implement this.
// ---------------------------------------------------------------------------

/**
 * Per-bridge lifecycle and outbound API. The concrete bridge:
 *
 *   1. Knows its `platform` string (stable lowercase, e.g.
 *      'telegram'). Used to scope IM bindings + audit log.
 *   2. Holds whatever it needs to talk to the IM platform (HTTP
 *      polling, websocket gateway, webhook handler, …).
 *   3. Delivers each inbound message via `onMessage`. The host wires
 *      a router that parses the command and acts on it.
 *   4. Exposes `sendMessage` for the host to push replies back into
 *      the same IM client.
 *
 * Why no in-tree router or dispatcher: the bridge SDK stays pure-types
 * so this package has zero side-effecty code paths. The router is a
 * host concern (it knows about the Hub, the BindingResolver, the
 * default agent / workflow set). Future `@gotong/im-host` may
 * publish a default router; for now each concrete bridge wires its
 * own.
 *
 * Concrete bridges MUST be idempotent on `start` / `stop` — the host
 * may re-issue both during hot-reload.
 */
export interface ImBridge {
  /** Stable lowercase platform id, e.g. 'telegram'. */
  readonly platform: string

  /** Begin receiving messages (polling, gateway connect, webhook bind, …). */
  start(): Promise<void>

  /** Stop and release resources. Must be safe to call when not started. */
  stop(): Promise<void>

  /**
   * Send a message back to the IM platform. `to` MUST be the same
   * `ImUser` shape as `ImMessage.from` (bridges round-trip the
   * platformUserId; the displayName is informational only).
   *
   * `chatId` lets a bridge that distinguishes group from DM reply
   * in the correct surface — passing the inbound `ImMessage.chatId`
   * is the typical wiring.
   */
  sendMessage(
    to: ImUser,
    text: string,
    options?: { attachments?: ImAttachment[]; chatId?: string },
  ): Promise<void>

  /**
   * Optional: deliver a generated file as a file message. Bridges that can't
   * simply leave this out, so callers can detect the capability up front.
   *
   * Separate from `sendMessage` attachments on purpose: an attachment is an
   * enhancement to a text reply and may degrade to text only, whereas here the
   * file IS the message. Any failure MUST throw so the caller can report it
   * honestly instead of claiming the file was sent.
   */
  sendFile?(to: ImUser, file: ImOutboundFile, options?: { chatId?: string }): Promise<void>

  /**
   * Subscribe to inbound messages. Bridges MUST guarantee delivery
   * is single-threaded per `ImUser` (i.e. no concurrent calls for the
   * same user). Across users, concurrency is allowed.
   *
   * Returns an unsubscribe function. Replacing the listener is
   * undefined behaviour — subscribe at most once.
   */
  onMessage(listener: (msg: ImMessage) => void | Promise<void>): () => void
}
