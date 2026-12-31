/**
 * LarkBridge coverage — official long connection
 * (`@larksuiteoapi/node-sdk` WSClient).
 *
 * Strategy: inject a fake `connectionFactory`. The factory captures the
 * `onMessageReceive` callback the bridge wired in `start()`, so a test
 * can `emit()` a synthetic `im.message.receive_v1` event exactly as the
 * real SDK would deliver it over the socket — no real SDK, no network,
 * no port. Dispatch, dedup, mention-strip, and the anti-loop skip are
 * all exercised through that single seam.
 *
 * sendMessage tests use a `FakeLarkClient` that records each call; no
 * fetch involved. The REST send path is unchanged from the webhook era.
 */

import type { ImMessage } from '@gotong/im-adapter'
import { afterEach, describe, expect, it } from 'vitest'

import {
  IMAGE_DESCRIBE_FAILED,
  LarkBridge,
  VOICE_TRANSCRIBE_FAILED,
  renderImageDescription,
  type LarkConnectionFactory,
  type LarkConnectionFactoryParams,
} from '../src/bridge.js'
import type { LarkCallOptions, LarkClient } from '../src/client.js'
import type { LarkMessageReceiveEvent } from '../src/types.js'

const SENDER_OPEN_ID = 'ou_alice'
const CHAT_ID = 'oc_room1'

class FakeLarkClient implements LarkClient {
  calls: Array<{
    method: string
    path: string
    options?: LarkCallOptions
  }> = []

  uploads: Array<{
    fileType: string
    fileName: string
    durationMs?: number
    byteLength: number
  }> = []

  /** Set to make uploadFile reject (voice-leg fallback tests). */
  uploadError: Error | null = null

  downloads: Array<{ messageId: string; fileKey: string; type: string }> = []

  /** Bytes downloadResource resolves with (ASR-M2 voice-note tests). */
  downloadBytes: Uint8Array = new Uint8Array([1, 2, 3])

  /** Set to make downloadResource reject. */
  downloadError: Error | null = null

  async call<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    options?: LarkCallOptions,
  ): Promise<T> {
    this.calls.push({ method, path, options })
    return { code: 0, msg: 'ok' } as unknown as T
  }

  async uploadFile(input: {
    fileType: string
    fileName: string
    durationMs?: number
    bytes: Buffer | Uint8Array
  }): Promise<string> {
    if (this.uploadError) throw this.uploadError
    this.uploads.push({
      fileType: input.fileType,
      fileName: input.fileName,
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      byteLength: input.bytes.length,
    })
    return 'file_key_test'
  }

  async downloadResource(messageId: string, fileKey: string, type: 'file' | 'image'): Promise<Uint8Array> {
    if (this.downloadError) throw this.downloadError
    this.downloads.push({ messageId, fileKey, type })
    return this.downloadBytes
  }

  invalidateToken(): void {
    /* noop */
  }
}

/**
 * A fake long connection. The factory captures the params the bridge
 * hands it (appId/appSecret/onMessageReceive/onError); `emit` feeds an
 * event through the captured callback as the SDK would over the socket.
 */
function fakeConnection(): {
  factory: LarkConnectionFactory
  emit: (event: LarkMessageReceiveEvent) => Promise<void>
  params: () => LarkConnectionFactoryParams | null
  startCount: () => number
  stopCount: () => number
} {
  let captured: LarkConnectionFactoryParams | null = null
  let startCount = 0
  let stopCount = 0
  const factory: LarkConnectionFactory = (params) => {
    captured = params
    return {
      start(): void {
        startCount += 1
      },
      stop(): void {
        stopCount += 1
      },
    }
  }
  return {
    factory,
    emit: async (event) => {
      if (!captured) throw new Error('connection not started — call start() first')
      await captured.onMessageReceive(event)
    },
    params: () => captured,
    startCount: () => startCount,
    stopCount: () => stopCount,
  }
}

/**
 * Build the `im.message.receive_v1` event body the SDK's dispatcher
 * hands the handler — `{ sender, message }`, no webhook envelope.
 */
function buildEvent(
  over: Partial<{
    messageId: string
    message: { content?: string; message_type?: string }
    senderType: 'user' | 'app'
    openId: string | null
  }> = {},
): LarkMessageReceiveEvent {
  return {
    sender: {
      sender_type: over.senderType ?? 'user',
      sender_id:
        over.openId === null
          ? {}
          : { open_id: over.openId ?? SENDER_OPEN_ID, user_id: 'u_x', union_id: 'on_x' },
      tenant_key: 'tk',
    },
    message: {
      message_id: over.messageId ?? 'om_1',
      create_time: '1700000000000',
      chat_id: CHAT_ID,
      chat_type: 'p2p',
      message_type: over.message?.message_type ?? 'text',
      content: over.message?.content ?? JSON.stringify({ text: 'hello bot' }),
    },
  }
}

function makeBridge(opts: {
  factory: LarkConnectionFactory
  client?: LarkClient
  onError?: (e: unknown) => void
  stripBotMentions?: boolean
  transcriber?: (bytes: Uint8Array) => Promise<string | null>
  imageDescriber?: (bytes: Uint8Array, mime: string) => Promise<string | null>
}): LarkBridge {
  return new LarkBridge({
    appId: 'cli_x',
    appSecret: 's',
    client: opts.client ?? new FakeLarkClient(),
    connectionFactory: opts.factory,
    onError: opts.onError,
    stripBotMentions: opts.stripBotMentions,
    transcriber: opts.transcriber,
    imageDescriber: opts.imageDescriber,
  })
}

describe('LarkBridge', () => {
  let bridge: LarkBridge | null = null
  afterEach(async () => {
    if (bridge) {
      await bridge.stop()
      bridge = null
    }
  })

  it('rejects construction without appId / appSecret', () => {
    expect(
      () =>
        new LarkBridge({
          // @ts-expect-error missing appId
          appSecret: 's',
          client: new FakeLarkClient(),
        }),
    ).toThrow(/appId is required/)
    expect(
      () =>
        new LarkBridge({
          appId: 'cli_x',
          // @ts-expect-error missing appSecret
          client: new FakeLarkClient(),
        }),
    ).toThrow(/appSecret is required/)
  })

  it('start() builds the connection with appId/appSecret and starts it; stop() stops it', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    await bridge.start()
    expect(conn.startCount()).toBe(1)
    expect(conn.params()?.appId).toBe('cli_x')
    expect(conn.params()?.appSecret).toBe('s')
    // idempotent start
    await bridge.start()
    expect(conn.startCount()).toBe(1)
    await bridge.stop()
    expect(conn.stopCount()).toBe(1)
    // idempotent stop
    await bridge.stop()
    expect(conn.stopCount()).toBe(1)
    bridge = null
  })

  it('delivers im.message.receive_v1 events as ImMessage', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    const received: ImMessage[] = []
    bridge.onMessage((m) => {
      received.push(m)
    })
    await bridge.start()
    await conn.emit(buildEvent({}))
    expect(received).toHaveLength(1)
    expect(received[0]!.text).toBe('hello bot')
    expect(received[0]!.from.platformUserId).toBe(SENDER_OPEN_ID)
    expect(received[0]!.chatId).toBe(CHAT_ID)
  })

  it('dedups by message_id (long connection may redeliver on reconnect)', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    const received: ImMessage[] = []
    bridge.onMessage((m) => {
      received.push(m)
    })
    await bridge.start()
    const evt = buildEvent({ messageId: 'om_dup' })
    await conn.emit(evt)
    await conn.emit(evt)
    await conn.emit(evt)
    expect(received).toHaveLength(1)
  })

  it('delivers two distinct message_ids', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    const received: ImMessage[] = []
    bridge.onMessage((m) => {
      received.push(m)
    })
    await bridge.start()
    await conn.emit(buildEvent({ messageId: 'om_a' }))
    await conn.emit(buildEvent({ messageId: 'om_b' }))
    expect(received).toHaveLength(2)
  })

  it('skips events from app senders (anti-loop)', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    const received: ImMessage[] = []
    bridge.onMessage((m) => {
      received.push(m)
    })
    await bridge.start()
    await conn.emit(buildEvent({ senderType: 'app' }))
    expect(received).toEqual([])
  })

  it('strips @bot mentions by default', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    const received: ImMessage[] = []
    bridge.onMessage((m) => {
      received.push(m)
    })
    await bridge.start()
    await conn.emit(
      buildEvent({
        message: {
          content: JSON.stringify({ text: '<at user_id="ou_bot">@Bot</at> /help' }),
        },
      }),
    )
    expect(received[0]!.text).toBe('/help')
  })

  it('preserves mentions when stripBotMentions is false', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, stripBotMentions: false })
    const received: ImMessage[] = []
    bridge.onMessage((m) => {
      received.push(m)
    })
    await bridge.start()
    await conn.emit(
      buildEvent({
        message: { content: JSON.stringify({ text: '<at user_id="ou_bot">@Bot</at> /help' }) },
      }),
    )
    expect(received[0]!.text).toBe('<at user_id="ou_bot">@Bot</at> /help')
  })

  it('listener throw does not stop other listeners', async () => {
    const errors: unknown[] = []
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, onError: (e) => errors.push(e) })
    const goodReceived: ImMessage[] = []
    bridge.onMessage(() => {
      throw new Error('listener boom')
    })
    bridge.onMessage((m) => {
      goodReceived.push(m)
    })
    await bridge.start()
    await conn.emit(buildEvent({}))
    expect(goodReceived).toHaveLength(1)
    expect(errors.some((e) => String(e).includes('listener boom'))).toBe(true)
  })

  it('unsubscribe removes the listener', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    const received: ImMessage[] = []
    const unsub = bridge.onMessage((m) => {
      received.push(m)
      if (received.length === 1) unsub()
    })
    await bridge.start()
    await conn.emit(buildEvent({ messageId: 'om_a' }))
    await conn.emit(buildEvent({ messageId: 'om_b' }))
    expect(received).toHaveLength(1)
  })

  // -------- sendMessage (unchanged REST path) --------

  it('sendMessage POSTs to /open-apis/im/v1/messages with chat_id receive type', async () => {
    const client = new FakeLarkClient()
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client })
    await bridge.sendMessage(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      'hello back',
      { chatId: CHAT_ID },
    )
    expect(client.calls).toHaveLength(1)
    const c = client.calls[0]!
    expect(c.method).toBe('POST')
    expect(c.path).toBe('/open-apis/im/v1/messages')
    expect(c.options?.query?.receive_id_type).toBe('chat_id')
    const body = c.options?.body as { receive_id: string; msg_type: string; content: string }
    expect(body.receive_id).toBe(CHAT_ID)
    expect(body.msg_type).toBe('text')
    expect(JSON.parse(body.content)).toEqual({ text: 'hello back' })
  })

  it('sendMessage falls back to platformUserId (open_id) when no chatId', async () => {
    const client = new FakeLarkClient()
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client })
    await bridge.sendMessage({ platform: 'lark', platformUserId: SENDER_OPEN_ID }, 'dm')
    const c = client.calls[0]!
    expect(c.options?.query?.receive_id_type).toBe('open_id')
    const body = c.options?.body as { receive_id: string }
    expect(body.receive_id).toBe(SENDER_OPEN_ID)
  })

  it('sendMessage signals via onError on unsupported attachments, still sends text', async () => {
    const client = new FakeLarkClient()
    const errors: unknown[] = []
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client, onError: (e) => errors.push(e) })
    await bridge.sendMessage(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      'caption',
      {
        chatId: CHAT_ID,
        attachments: [{ kind: 'image', url: 'lark-image:img1' }],
      },
    )
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toMatch(/only one opus voice attachment/)
    expect(client.calls).toHaveLength(1)
    expect((client.calls[0]!.options?.body as { msg_type: string }).msg_type).toBe('text')
  })

  // -------- sendFile (generated documents) --------

  it.each([
    ['周报.pptx', 'ppt'],
    ['周报.DOCX', 'doc'],
    ['表.xlsx', 'xls'],
    ['合同.pdf', 'pdf'],
    ['无扩展名', 'stream'],
  ])('sendFile uploads %s as file_type %s, then sends msg_type file', async (fileName, fileType) => {
    const client = new FakeLarkClient()
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client })
    await bridge.sendFile(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      { bytes: new Uint8Array([1, 2, 3]), filename: fileName },
    )
    expect(client.uploads).toEqual([{ fileType, fileName, byteLength: 3 }])
    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]?.path).toBe('/open-apis/im/v1/messages')
    expect(client.calls[0]?.options?.query).toEqual({ receive_id_type: 'open_id' })
    const body = client.calls[0]!.options?.body as { receive_id: string; msg_type: string; content: string }
    expect(body.receive_id).toBe(SENDER_OPEN_ID)
    expect(body.msg_type).toBe('file')
    expect(JSON.parse(body.content)).toEqual({ file_key: 'file_key_test' })
  })

  it('sendFile prefers chatId when the route has one', async () => {
    const client = new FakeLarkClient()
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client })
    await bridge.sendFile(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      { bytes: new Uint8Array([1]), filename: 'a.pptx' },
      { chatId: CHAT_ID },
    )
    expect((client.calls[0]!.options?.body as { receive_id: string }).receive_id).toBe(CHAT_ID)
    expect(client.calls[0]?.options?.query).toEqual({ receive_id_type: 'chat_id' })
  })

  it('sendFile throws when the upload fails and sends no message', async () => {
    const client = new FakeLarkClient()
    client.uploadError = new Error('im:resource permission missing')
    const errors: unknown[] = []
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client, onError: (e) => errors.push(e) })
    await expect(
      bridge.sendFile({ platform: 'lark', platformUserId: SENDER_OPEN_ID }, { bytes: new Uint8Array([1]), filename: 'a.docx' }),
    ).rejects.toThrow('im:resource')
    expect(client.calls).toHaveLength(0)
    // The caller reports this failure; it must not also degrade to a text reply path.
    expect(errors).toHaveLength(0)
  })

  it('sendFile throws when the file message itself fails', async () => {
    const client = new FakeLarkClient()
    client.call = async () => {
      throw new Error('code=230002 bot not in chat')
    }
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client })
    await expect(
      bridge.sendFile({ platform: 'lark', platformUserId: SENDER_OPEN_ID }, { bytes: new Uint8Array([1]), filename: 'a.docx' }),
    ).rejects.toThrow('230002')
  })

  it('sendFile refuses empty files, oversize files and a missing receiver', async () => {
    const client = new FakeLarkClient()
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client })
    const to = { platform: 'lark', platformUserId: SENDER_OPEN_ID }
    await expect(bridge.sendFile(to, { bytes: new Uint8Array(), filename: 'a.pptx' })).rejects.toThrow('empty')
    await expect(bridge.sendFile(to, { bytes: new Uint8Array(30 * 1024 * 1024 + 1), filename: 'a.pptx' })).rejects.toThrow('limit')
    await expect(
      bridge.sendFile({ platform: 'lark', platformUserId: '' }, { bytes: new Uint8Array([1]), filename: 'a.pptx' }),
    ).rejects.toThrow('receive_id')
    expect(client.uploads).toHaveLength(0)
  })

  // -------- sendMessage voice leg (VOICE-M2) --------

  /** Minimal ogg page: OggS(4) ver(1) type(1) granule(8 LE) + padding. */
  function oggOpusBytes(granule: bigint): Buffer {
    const b = Buffer.alloc(32)
    b.write('OggS', 0, 'ascii')
    b.writeBigInt64LE(granule, 6)
    return b
  }

  it('an opus voice attachment uploads then sends msg_type audio INSTEAD of text', async () => {
    const client = new FakeLarkClient()
    const errors: unknown[] = []
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client, onError: (e) => errors.push(e) })
    await bridge.sendMessage(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      '好的,我这就去办。',
      {
        chatId: CHAT_ID,
        // 144000 samples at the 48kHz opus clock = exactly 3000ms.
        attachments: [{ kind: 'audio', bytes: oggOpusBytes(144_000n), mime: 'audio/opus' }],
      },
    )
    expect(errors).toHaveLength(0)
    expect(client.uploads).toHaveLength(1)
    expect(client.uploads[0]).toEqual({
      fileType: 'opus',
      fileName: 'voice.opus',
      durationMs: 3000,
      byteLength: 32,
    })
    // Exactly ONE message went out, and it's the voice bubble (no duplicate text).
    expect(client.calls).toHaveLength(1)
    const body = client.calls[0]!.options?.body as { receive_id: string; msg_type: string; content: string }
    expect(body.msg_type).toBe('audio')
    expect(body.receive_id).toBe(CHAT_ID)
    expect(JSON.parse(body.content)).toEqual({ file_key: 'file_key_test' })
  })

  it('a failed upload falls back to the text message (voice never eats a reply)', async () => {
    const client = new FakeLarkClient()
    client.uploadError = new Error('im:resource permission missing')
    const errors: unknown[] = []
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client, onError: (e) => errors.push(e) })
    await bridge.sendMessage(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      'fallback text',
      { chatId: CHAT_ID, attachments: [{ kind: 'audio', bytes: oggOpusBytes(48_000n) }] },
    )
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toMatch(/voice leg failed, falling back to text/)
    expect(client.calls).toHaveLength(1)
    const body = client.calls[0]!.options?.body as { msg_type: string; content: string }
    expect(body.msg_type).toBe('text')
    expect(JSON.parse(body.content)).toEqual({ text: 'fallback text' })
  })

  it('non-ogg audio bytes are refused honestly (no upload) and text goes out', async () => {
    const client = new FakeLarkClient()
    const errors: unknown[] = []
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client, onError: (e) => errors.push(e) })
    await bridge.sendMessage(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      'still text',
      { chatId: CHAT_ID, attachments: [{ kind: 'audio', bytes: Buffer.from('mp3-not-opus') }] },
    )
    expect(client.uploads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toMatch(/not an ogg\/opus clip/)
    expect((client.calls[0]!.options?.body as { msg_type: string }).msg_type).toBe('text')
  })

  it('an audio attachment WITHOUT bytes counts as unsupported (url-only cannot upload)', async () => {
    const client = new FakeLarkClient()
    const errors: unknown[] = []
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory, client, onError: (e) => errors.push(e) })
    await bridge.sendMessage(
      { platform: 'lark', platformUserId: SENDER_OPEN_ID },
      'txt',
      { chatId: CHAT_ID, attachments: [{ kind: 'audio', url: 'lark-audio:fk' }] },
    )
    expect(client.uploads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toMatch(/only one opus voice attachment/)
    expect((client.calls[0]!.options?.body as { msg_type: string }).msg_type).toBe('text')
  })

  it('sendMessage throws when neither chatId nor platformUserId is provided', async () => {
    const conn = fakeConnection()
    bridge = makeBridge({ factory: conn.factory })
    await expect(
      bridge.sendMessage(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { platform: 'lark', platformUserId: '' as any },
        'no target',
      ),
    ).rejects.toThrow(/receive_id/)
  })
})

/**
 * ASR-M2 — inbound voice-note transcription (docs/zh/ATONG-VOICE.md).
 *
 * What must hold:
 *  ① opt-in: no transcriber ⇒ byte-identical passthrough (empty text, no
 *    download, opaque lark-audio: URI untouched).
 *  ② the transcript replaces the text and flows down the NORMAL listener
 *    path; the audio attachment stays (transcript is a rendering, not the
 *    recording).
 *  ③ failure is honest, never silent: download / transcribe problems set
 *    the fixed "(语音消息,转写失败)" marker and surface via onError.
 *  ④ the download pairs message_id + file_key exactly (Lark's resource
 *    endpoint needs BOTH) with type='file' (voice notes are files).
 */
describe('LarkBridge ASR-M2 — voice-note transcription', () => {
  const AUDIO_EVENT = (messageId = 'om_voice1') =>
    buildEvent({
      messageId,
      message: {
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'fk_voice1', duration: 1500 }),
      },
    })

  async function run(opts: {
    client?: FakeLarkClient
    transcriber?: (bytes: Uint8Array) => Promise<string | null>
    onError?: (e: unknown) => void
    event?: LarkMessageReceiveEvent
  }): Promise<{ messages: ImMessage[]; client: FakeLarkClient }> {
    const client = opts.client ?? new FakeLarkClient()
    const conn = fakeConnection()
    const bridge = makeBridge({
      factory: conn.factory,
      client,
      transcriber: opts.transcriber,
      onError: opts.onError,
    })
    const messages: ImMessage[] = []
    bridge.onMessage((m) => {
      messages.push(m)
    })
    await bridge.start()
    await conn.emit(opts.event ?? AUDIO_EVENT())
    await bridge.stop()
    return { messages, client }
  }

  it('② downloads the note, transcribes it, and delivers the transcript as text', async () => {
    const seen: Uint8Array[] = []
    const { messages, client } = await run({
      transcriber: async (bytes) => {
        seen.push(bytes)
        return '明天上午十点提醒我开会'
      },
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe('明天上午十点提醒我开会')
    // A transcript is what the sender said, so it stays their own words.
    expect(messages[0].derivedText).toBeUndefined()
    // ④ message_id + file_key as a PAIR, type='file' (voice notes are files).
    expect(client.downloads).toEqual([{ messageId: 'om_voice1', fileKey: 'fk_voice1', type: 'file' }])
    // The transcriber saw exactly the downloaded bytes.
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(client.downloadBytes)
    // ② the attachment survives — transcript is a rendering, not the recording.
    expect(messages[0].attachments?.[0]?.kind).toBe('audio')
    expect(messages[0].attachments?.[0]?.url).toBe('lark-audio:fk_voice1')
  })

  it('① no transcriber ⇒ byte-identical passthrough: empty text, zero downloads', async () => {
    const { messages, client } = await run({})
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe('')
    expect(client.downloads).toHaveLength(0)
  })

  it('③ transcriber returning null ⇒ honest failure marker, message still delivered', async () => {
    const { messages } = await run({ transcriber: async () => null })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe(VOICE_TRANSCRIBE_FAILED)
    expect(messages[0].derivedText).toBe(true)
  })

  it('③ download failure ⇒ marker + onError, never a dropped message', async () => {
    const client = new FakeLarkClient()
    client.downloadError = new Error('resource gone')
    const errors: unknown[] = []
    const { messages } = await run({
      client,
      transcriber: async () => 'should not be reached',
      onError: (e) => {
        errors.push(e)
      },
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe(VOICE_TRANSCRIBE_FAILED)
    expect(messages[0].derivedText).toBe(true)
    expect(errors).toHaveLength(1)
  })

  it('③ transcriber throwing ⇒ marker + onError (fail-soft, listener still runs)', async () => {
    const errors: unknown[] = []
    const { messages } = await run({
      transcriber: async () => {
        throw new Error('ASR down')
      },
      onError: (e) => {
        errors.push(e)
      },
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe(VOICE_TRANSCRIBE_FAILED)
    expect(messages[0].derivedText).toBe(true)
    expect(errors).toHaveLength(1)
  })

  it('text messages never touch the transcriber (text is non-empty)', async () => {
    let called = 0
    const { messages, client } = await run({
      transcriber: async () => {
        called += 1
        return 'nope'
      },
      event: buildEvent({ messageId: 'om_text1' }),
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe('hello bot')
    expect(messages[0].derivedText).toBeUndefined()
    expect(called).toBe(0)
    expect(client.downloads).toHaveLength(0)
  })
})

/**
 * VIS-M2 — inbound image description (mirror of the ASR-M2 block).
 *
 * What must hold:
 *  ① opt-in: no describer ⇒ byte-identical passthrough (empty text, no
 *    download, opaque lark-image: URI untouched).
 *  ② the description lands as an explicit "(图片: …)" frame and flows down
 *    the NORMAL listener path; the image attachment stays (the description
 *    is a rendering, not the picture).
 *  ③ failure is honest, never silent: download / describe problems set the
 *    fixed "(图片,识别失败)" marker and surface via onError.
 *  ④ the download pairs message_id + file_key exactly with type='image',
 *    and the describer receives the attachment's mime (sticker=webp).
 */
describe('LarkBridge VIS-M2 — inbound image description', () => {
  const IMAGE_EVENT = (messageId = 'om_img1') =>
    buildEvent({
      messageId,
      message: {
        message_type: 'image',
        content: JSON.stringify({ image_key: 'ik_photo1' }),
      },
    })

  async function run(opts: {
    client?: FakeLarkClient
    imageDescriber?: (bytes: Uint8Array, mime: string) => Promise<string | null>
    onError?: (e: unknown) => void
    event?: LarkMessageReceiveEvent
  }): Promise<{ messages: ImMessage[]; client: FakeLarkClient }> {
    const client = opts.client ?? new FakeLarkClient()
    const conn = fakeConnection()
    const bridge = makeBridge({
      factory: conn.factory,
      client,
      imageDescriber: opts.imageDescriber,
      onError: opts.onError,
    })
    const messages: ImMessage[] = []
    bridge.onMessage((m) => {
      messages.push(m)
    })
    await bridge.start()
    await conn.emit(opts.event ?? IMAGE_EVENT())
    await bridge.stop()
    return { messages, client }
  }

  it('② downloads the image, describes it, and delivers the framed description', async () => {
    const seen: Array<{ bytes: Uint8Array; mime: string }> = []
    const { messages, client } = await run({
      imageDescriber: async (bytes, mime) => {
        seen.push({ bytes, mime })
        return '一张超市小票,合计 RM 45.80'
      },
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe('(图片: 一张超市小票,合计 RM 45.80)')
    expect(messages[0].text).toBe(renderImageDescription('一张超市小票,合计 RM 45.80'))
    expect(messages[0].derivedText).toBe(true)
    // ④ message_id + file_key as a PAIR, type='image'.
    expect(client.downloads).toEqual([{ messageId: 'om_img1', fileKey: 'ik_photo1', type: 'image' }])
    // The describer saw exactly the downloaded bytes + the attachment mime.
    expect(seen).toHaveLength(1)
    expect(seen[0]!.bytes).toBe(client.downloadBytes)
    expect(seen[0]!.mime).toBe('image/jpeg')
    // ② the attachment survives — the description is a rendering, not the picture.
    expect(messages[0].attachments?.[0]?.kind).toBe('image')
    expect(messages[0].attachments?.[0]?.url).toBe('lark-image:ik_photo1')
  })

  it('④ a sticker rides the same leg with its webp mime', async () => {
    const mimes: string[] = []
    const { messages } = await run({
      imageDescriber: async (_bytes, mime) => {
        mimes.push(mime)
        return '一个比心的卡通表情'
      },
      event: buildEvent({
        messageId: 'om_sticker1',
        message: { message_type: 'sticker', content: JSON.stringify({ file_key: 'fk_sticker1' }) },
      }),
    })
    expect(mimes).toEqual(['image/webp'])
    expect(messages[0].text).toBe(renderImageDescription('一个比心的卡通表情'))
  })

  it('① no describer ⇒ byte-identical passthrough: empty text, zero downloads', async () => {
    const { messages, client } = await run({})
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe('')
    expect(client.downloads).toHaveLength(0)
  })

  it('③ describer returning null ⇒ honest failure marker, message still delivered', async () => {
    const { messages } = await run({ imageDescriber: async () => null })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe(IMAGE_DESCRIBE_FAILED)
    expect(messages[0].derivedText).toBe(true)
  })

  it('③ download failure ⇒ marker + onError, never a dropped message', async () => {
    const client = new FakeLarkClient()
    client.downloadError = new Error('resource gone')
    const errors: unknown[] = []
    const { messages } = await run({
      client,
      imageDescriber: async () => 'should not be reached',
      onError: (e) => {
        errors.push(e)
      },
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe(IMAGE_DESCRIBE_FAILED)
    expect(messages[0].derivedText).toBe(true)
    expect(errors).toHaveLength(1)
  })

  it('③ describer throwing ⇒ marker + onError (fail-soft, listener still runs)', async () => {
    const errors: unknown[] = []
    const { messages } = await run({
      imageDescriber: async () => {
        throw new Error('vision down')
      },
      onError: (e) => {
        errors.push(e)
      },
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe(IMAGE_DESCRIBE_FAILED)
    expect(messages[0].derivedText).toBe(true)
    expect(errors).toHaveLength(1)
  })

  it('text messages never touch the describer (no image attachment)', async () => {
    let called = 0
    const { messages, client } = await run({
      imageDescriber: async () => {
        called += 1
        return 'nope'
      },
      event: buildEvent({ messageId: 'om_text2' }),
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe('hello bot')
    expect(messages[0].derivedText).toBeUndefined()
    expect(called).toBe(0)
    expect(client.downloads).toHaveLength(0)
  })

  it('a voice note never touches the describer (audio rides the ASR leg only)', async () => {
    let called = 0
    const { messages, client } = await run({
      imageDescriber: async () => {
        called += 1
        return 'nope'
      },
      event: buildEvent({
        messageId: 'om_voice2',
        message: { message_type: 'audio', content: JSON.stringify({ file_key: 'fk_v2' }) },
      }),
    })
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toBe('')
    expect(called).toBe(0)
    expect(client.downloads).toHaveLength(0)
  })
})
