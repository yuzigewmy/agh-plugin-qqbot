import { describe, expect, it, vi } from 'vitest'
import type {
  ChannelCheckpointPort,
  ChannelEvent,
  ChannelManifest,
  ChatTarget,
  ConnectOptions,
} from '@agnes/plugin-runtime/channel-contract'
import type { ContentBlock, JsonValue, UINode } from '@agnes/protocol'
import { QQBotAdapter } from '../src/adapter.js'
import manifest from '../src/channel.json' with { type: 'json' }
import { accountKey, digest, REPLY_WINDOW_MS, sourceCommandId } from '../src/identity.js'
import { TencentError, type TencentApi, type TencentGateway } from '../src/tencent.js'

const NOW = Date.parse('2026-12-05T08:30:00.000Z')
const at = new Date(NOW).toISOString()
const accountId = accountKey('app', 'owner')
const chat: ChatTarget = { chatId: 'owner', chatType: 'dm', accountId }
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const credentials = {
  appId: 'app',
  appSecret: 'synthetic-secret',
  ownerOpenid: 'owner',
  firstMessageId: 'first',
  firstMessageAt: at,
  firstMessageDigest: digest('first input'),
}
const answer = { kind: 'assistant', text: 'final answer' } as Extract<UINode, { kind: 'assistant' }>

function fixture(stored?: JsonValue) {
  let data = stored
  const checkpoint: ChannelCheckpointPort = {
    get: async () => data,
    set: async (next) => { data = next },
    clear: async () => { data = undefined },
  }
  const sendText = vi.fn<TencentApi['sendText']>(async () => 'remote-id')
  const events: ChannelEvent[] = []
  const state: { input?: Parameters<TencentGateway['start']>[0]; time: number } = { time: NOW }
  const gateway = {
    start: async (input: Parameters<TencentGateway['start']>[0]) => {
      state.input = input
      input.onState?.({ status: 'connected' })
    },
    stop: async () => { state.input = undefined },
  }
  const makeAdapter = () => new QQBotAdapter(manifest as ChannelManifest, { sendText }, gateway, () => state.time)
  const connect = (adapter: QQBotAdapter, input = credentials) => adapter.connect({
    credentials: input,
    signal: new AbortController().signal,
    checkpoint,
    onEvent: (event) => events.push(event),
    log,
  } satisfies ConnectOptions)
  const receive = (id: string, text: string, user = 'owner') => state.input?.onMessage({
    eventId: `event-${id}`, messageId: id, userOpenid: user, text, timestamp: at,
  })
  return { state, events, checkpoint, sendText, makeAdapter, connect, receive }
}

const content = (text: string): ContentBlock[] => [{ type: 'text', text }]
function render(adapter: QQBotAdapter, messageId: string, text: string, sessionKey = 'route') {
  return adapter.renderPassiveReply(answer, {
    sessionKey, chat, commandId: sourceCommandId('route', messageId), content: content(text),
  })
}

describe('QQ private chat delivery', () => {
  it('publishes only the verified DM and keeps two input anchors separate', async () => {
    const f = fixture()
    const adapter = f.makeAdapter()
    await f.connect(adapter)
    expect((await adapter.listChats()).chats).toEqual([
      { id: 'owner', chatType: 'dm', routeId: expect.any(String) },
    ])
    f.receive('forged', 'first input', 'someone-else')
    f.receive('second', 'second input')
    await vi.waitFor(() => expect(f.events.map((event) => event.eventId)).toEqual(['event-second']))
    const inbound = adapter.toSession(f.events[0], { tenant: 'local', agent: 'assistant' })
    expect(inbound).toMatchObject({
      messageId: 'second',
      credential: { accountId, userId: 'owner', chatId: 'owner', chatType: 'dm' },
      content: content('second input'),
    })
    const first = render(adapter, 'first', 'first input')
    const second = render(adapter, 'second', 'second input')
    expect(first?.replyTo?.messageId).toBe('first')
    expect(second?.replyTo?.messageId).toBe('second')
    expect(render(adapter, 'first', 'second input')).toBeNull()
    expect(render(adapter, 'first', 'first input', 'different-route')).toBeNull()
    expect(render(adapter, 'forged', 'first input')).toBeNull()
    await adapter.disconnect()
  })

  it('uses the same passive reply sequence after a lost response and restart', async () => {
    const f = fixture()
    let adapter = f.makeAdapter()
    await f.connect(adapter)
    const message = render(adapter, 'first', 'first input')!
    const stableTarget = { ...chat, deliveryKey: 'stable-piece' }
    f.sendText.mockRejectedValueOnce(new TencentError('api-network'))
    await expect(adapter.send(stableTarget, message)).rejects.toThrow('api-network')
    await adapter.disconnect()
    adapter = f.makeAdapter()
    await f.connect(adapter)
    f.sendText.mockRejectedValueOnce(new TencentError('api-rejected', 40054005))
    const receipt = await adapter.send(stableTarget, message)
    expect(receipt.messageId).toMatch(/^qq-receipt-[a-f0-9]{64}$/)
    expect(f.sendText.mock.calls.map(([request]) => [request.messageId, request.sequence])).toEqual([
      ['first', 1], ['first', 1],
    ])
    expect(adapter.canSendPassiveReply({ ...chat, accountId: 'other' }, message)).toBe(false)
    f.state.time += REPLY_WINDOW_MS
    expect(adapter.canSendPassiveReply(chat, message)).toBe(false)
    await adapter.disconnect()
  })

  it('retires a permanent failure while a new private message remains deliverable', async () => {
    const f = fixture()
    const adapter = f.makeAdapter()
    await f.connect(adapter)
    const first = render(adapter, 'first', 'first input')!
    f.sendText.mockRejectedValueOnce(new TencentError('api-rejected', 40034006))
    await expect(adapter.send({ ...chat, deliveryKey: 'blocked' }, first)).rejects.toThrow('api-rejected')
    expect(adapter.canSendPassiveReply(chat, first)).toBe(false)
    f.receive('next', 'next input')
    await vi.waitFor(() => expect(f.events).toHaveLength(1))
    const next = render(adapter, 'next', 'next input')!
    await expect(adapter.send({ ...chat, deliveryKey: 'next' }, next)).resolves.toMatchObject({
      messageId: 'remote-id',
    })
    await adapter.disconnect()
  })
})
