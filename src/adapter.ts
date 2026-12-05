import { splitChannelText, sessionKeyFor } from '@agnes/plugin-runtime/channel-contract'
import type {
  ApprovalView,
  ChannelAdapter,
  ChannelCheckpointPort,
  ChannelCredential,
  ChannelEvent,
  ChannelManifest,
  ChannelMessage,
  ChatTarget,
  ConnectOptions,
  MessageRef,
} from '@agnes/plugin-runtime/channel-contract'
import type { ContentBlock, JsonValue, UINode } from '@agnes/protocol'
import { accountKey, digest, REPLY_WINDOW_MS, routeId, sourceCommandId } from './identity.js'
import { TencentApi, TencentError, TencentGateway, type TencentDirectMessage } from './tencent.js'

const MAX_RECENT_MESSAGES = 64
const DUPLICATE = 40054005
const TERMINAL_CODES = new Set([
  304103, 40034005, 40034006, 40034024, 40034128, 40054004, 40054007, 40054013,
])

type Anchor = { id: string; at: number; digest: string; closed: boolean }

function isAnchor(value: JsonValue): value is Anchor {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.id === 'string' &&
    typeof value.at === 'number' &&
    typeof value.digest === 'string' &&
    typeof value.closed === 'boolean'
}

type Live = {
  options: ConnectOptions
  abort: AbortController
  signal: AbortSignal
  appId: string
  appSecret: string
  owner: string
  accountId: string
  anchors: Map<string, Anchor>
  connected: boolean
}

export class QQBotAdapter implements ChannelAdapter {
  private live?: Live
  private tail: Promise<unknown> = Promise.resolve()

  constructor(
    readonly manifest: ChannelManifest,
    private readonly api: Pick<TencentApi, 'sendText'> = new TencentApi(),
    private readonly gateway: Pick<TencentGateway, 'start' | 'stop'> = new TencentGateway(),
    private readonly now = Date.now,
  ) {}

  async connect(options: ConnectOptions) {
    const { appId, appSecret, ownerOpenid, firstMessageId, firstMessageAt, firstMessageDigest } =
      options.credentials
    if (!appId || !appSecret || !ownerOpenid) throw new Error('QQ Bot requires a verified owner and app credentials')
    if (this.live) throw new Error('QQ Bot adapter is already connected')
    const accountId = accountKey(appId, ownerOpenid)
    const abort = new AbortController()
    const live: Live = {
      options,
      abort,
      signal: AbortSignal.any([abort.signal, options.signal]),
      appId,
      appSecret,
      owner: ownerOpenid,
      accountId,
      anchors: await this.loadAnchors(options.checkpoint, accountId),
      connected: false,
    }
    options.signal.throwIfAborted()
    this.live = live
    if (firstMessageId && firstMessageAt && firstMessageDigest && !live.anchors.has(firstMessageId)) {
      const at = Date.parse(firstMessageAt)
      if (this.isCurrentAt(at)) {
        live.anchors.set(firstMessageId, {
          id: firstMessageId, at, digest: firstMessageDigest, closed: false,
        })
        await this.persist(live)
      }
    }
    try {
      await this.gateway.start({
        credentials: { appId, appSecret },
        signal: live.signal,
        onMessage: (message) => this.receive(live, message),
        onState: (state) => {
          if (this.live !== live) return
          live.connected = state.status === 'connected'
          options.onStateChange?.({ ...state, accountId })
        },
      })
      options.signal.throwIfAborted()
      live.connected = true
    } catch (error) {
      await this.disconnect()
      throw error
    }
  }

  async disconnect() {
    this.live?.abort.abort()
    this.live = undefined
    await this.gateway.stop()
    await this.tail
  }

  async listChats() {
    const live = this.live
    return {
      chats: live?.connected
        ? [{ id: live.owner, routeId: routeId(live.owner), chatType: 'dm' as const }]
        : [],
    }
  }

  capabilities() {
    return { ...this.manifest.capabilities, read: { chats: true } }
  }

  toSession(event: ChannelEvent, context: { tenant: string; agent: string }) {
    const live = this.live
    if (
      !live ||
      event.kind !== 'message' ||
      event.accountId !== live.accountId ||
      event.chat.type !== 'dm' ||
      event.chat.id !== live.owner ||
      event.sender.userId !== live.owner
    ) return null
    return {
      sessionKey: sessionKeyFor({
        ...context,
        channel: this.manifest.id,
        chat: { type: 'dm', id: routeId(live.owner) },
      }),
      eventId: event.eventId,
      messageId: event.messageId,
      credential: this.credentialOf(event),
      kind: 'message' as const,
      content: [{ type: 'text' as const, text: event.text }],
    }
  }

  resolveScope(event: ChannelEvent) {
    return { scope: event.chat.id, isDirectMessage: event.chat.type === 'dm' }
  }

  credentialOf(event: ChannelEvent): ChannelCredential {
    return {
      kind: 'channel',
      channel: this.manifest.id,
      accountId: event.accountId,
      userId: event.sender.userId,
      chatId: event.chat.id,
      chatType: event.chat.type,
      raw: {},
    }
  }

  render() { return null }

  renderApproval(approval: ApprovalView): ChannelMessage {
    return { blocks: [{ kind: 'text', markdown: approval.summary }] }
  }

  onApprovalAction() { return null }

  renderPassiveReply(
    node: Extract<UINode, { kind: 'assistant' }>,
    source: { sessionKey: string; chat: ChatTarget; commandId: string; content: ContentBlock[] },
  ): ChannelMessage | null {
    const live = this.live
    const [input] = source.content
    if (!live || !this.ownsTarget(live, source.chat) || source.content.length !== 1 || input?.type !== 'text') return null
    const textDigest = digest(input.text)
    const anchor = [...live.anchors.values()].find((candidate) =>
      candidate.digest === textDigest && sourceCommandId(source.sessionKey, candidate.id) === source.commandId,
    )
    if (!anchor || anchor.closed || !this.isCurrentAt(anchor.at)) return null
    const limit = this.manifest.limits.textChars
    const text = node.text.trim()
    if (!text) return null
    const clipped = text.length > limit ? `${splitChannelText(text, limit - 1)[0]}…` : text
    return {
      blocks: [{ kind: 'text', markdown: clipped }],
      replyTo: { accountId: live.accountId, chatId: live.owner, chatType: 'dm', messageId: anchor.id },
    }
  }

  canSendPassiveReply(target: ChatTarget, message: ChannelMessage): boolean {
    const live = this.live
    return !!live && this.anchorFor(live, target, message) !== undefined
  }

  send(target: ChatTarget, message: ChannelMessage): Promise<MessageRef> {
    return this.inOrder(async () => {
      const live = this.live
      const anchor = live ? this.anchorFor(live, target, message) : undefined
      const [block] = message.blocks
      if (!live || !anchor || !target.deliveryKey || message.blocks.length !== 1 || block?.kind !== 'text')
        throw new Error('QQ Bot send requires a verified reply anchor')
      try {
        const id = await this.api.sendText({
          credentials: { appId: live.appId, appSecret: live.appSecret },
          userOpenid: live.owner,
          messageId: anchor.id,
          sequence: 1,
          text: block.markdown,
          signal: live.signal,
        })
        return { chatId: live.owner, accountId: live.accountId, chatType: 'dm', messageId: id }
      } catch (error) {
        if (error instanceof TencentError && error.vendorCode === DUPLICATE) {
          return { chatId: live.owner, accountId: live.accountId, chatType: 'dm', messageId: `qq-receipt-${digest(anchor.id)}` }
        }
        if (error instanceof TencentError && error.code === 'auth-expired' && this.live === live) {
          live.connected = false
          live.options.onStateChange?.({ status: 'auth-expired', accountId: live.accountId, code: error.code })
        }
        if (error instanceof TencentError && error.vendorCode !== undefined && TERMINAL_CODES.has(error.vendorCode)) {
          await this.closeAnchor(live, anchor)
        }
        throw error
      }
    })
  }

  async update() {
    throw new Error('QQ Bot passive replies cannot be edited')
  }

  private receive(live: Live, message: TencentDirectMessage) {
    if (message.userOpenid !== live.owner || !message.text.trim()) return
    const at = Date.parse(message.timestamp)
    if (!this.isCurrentAt(at)) return
    const text = message.text.trim()
    const queued = this.inOrder(async () => {
      if (this.live !== live || live.signal.aborted) return
      const previous = live.anchors.get(message.messageId)
      const textDigest = digest(text)
      if (previous && previous.digest !== textDigest) return
      if (!previous) {
        const proposed = this.pruned(live.anchors)
        proposed.set(message.messageId, { id: message.messageId, at, digest: textDigest, closed: false })
        const bounded = this.pruned(proposed)
        await this.persist(live, bounded)
        live.anchors = bounded
      }
      if (this.live !== live || live.signal.aborted) return
      live.options.onEvent({
        kind: 'message',
        eventId: message.eventId,
        messageId: message.messageId,
        accountId: live.accountId,
        at: message.timestamp,
        chat: { type: 'dm', id: live.owner },
        sender: { userId: live.owner, raw: {} },
        text,
        attachments: [],
        mentions: { bot: false, replyToBot: false, quoteBot: false },
      })
    })
    void queued.catch(() => live.options.log.warn('QQ Bot could not record the incoming reply anchor'))
  }

  private ownsTarget(live: Live, target: ChatTarget) {
    return target.chatType === 'dm' && target.chatId === live.owner && target.accountId === live.accountId
  }

  private anchorFor(live: Live, target: ChatTarget, message: ChannelMessage): Anchor | undefined {
    const ref = message.replyTo
    if (!ref || !this.ownsTarget(live, target) || !this.ownsTarget(live, ref)) return
    const anchor = live.anchors.get(ref.messageId)
    return anchor && !anchor.closed && this.isCurrentAt(anchor.at) ? anchor : undefined
  }

  private isCurrentAt(at: number) {
    const now = this.now()
    return at > now - REPLY_WINDOW_MS && at <= now + 5000
  }

  private inOrder<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation)
    this.tail = next.catch(() => undefined)
    return next
  }

  private pruned(anchors: Map<string, Anchor>) {
    return new Map([...anchors].filter(([, anchor]) => this.isCurrentAt(anchor.at)).slice(-MAX_RECENT_MESSAGES))
  }

  private async loadAnchors(port: ChannelCheckpointPort | undefined, accountId: string) {
    const data = await port?.get()
    return this.pruned(new Map(
      data && typeof data === 'object' && !Array.isArray(data) &&
      data.accountId === accountId && Array.isArray(data.anchors)
        ? data.anchors.filter(isAnchor).map((anchor) => [anchor.id, anchor])
        : [],
    ))
  }

  private async persist(live: Live, anchors = live.anchors) {
    await live.options.checkpoint?.set({ accountId: live.accountId, anchors: [...anchors.values()] })
  }

  private async closeAnchor(live: Live, anchor: Anchor) {
    const current = live.anchors.get(anchor.id) ?? anchor
    const proposed = new Map(live.anchors).set(anchor.id, { ...current, closed: true })
    await this.persist(live, proposed)
    live.anchors = proposed
  }
}
