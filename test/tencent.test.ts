import { describe, expect, it, vi } from 'vitest'
import { startTencentQr, TencentApi, TencentGateway, type TencentQrConnector } from '../src/tencent.js'

const credentials = { appId: '1000', appSecret: 'fixture-secret' }
const timestamp = '2026-12-05T15:30:00+08:00'
const signal = new AbortController().signal

class FakeSocket extends EventTarget {
  outgoing: unknown[] = []

  send(data: string): void {
    this.outgoing.push(JSON.parse(data))
  }

  close(code = 1000): void {
    this.dispatchEvent(new CloseEvent('close', { code }))
  }

  receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
  }
}

function setupGateway() {
  const sockets: FakeSocket[] = []
  const states = vi.fn()
  const message = vi.fn()
  const gateway = new TencentGateway({
    api: {
      gateway: async () => 'wss://api.bot.qq.com/websocket',
      accessToken: async () => 'fixture-access',
    },
    socket() {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
    reconnectDelayMs: 1,
  })
  const start = (signal: AbortSignal) =>
    gateway.start({ credentials, signal, onMessage: message, onState: states })
  return { sockets, states, message, gateway, start }
}

function hello(socket: FakeSocket): void {
  socket.receive({ op: 10, d: { heartbeat_interval: 30_000 } })
}

function ready(socket: FakeSocket): void {
  socket.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'qq-session' } })
}

function dm(socket: FakeSocket, s = 2): void {
  socket.receive({
    op: 0, s, id: 'outer-id', t: 'C2C_MESSAGE_CREATE',
    d: { id: 'actual-msg-id', author: { user_openid: 'owner' }, content: '你好', timestamp },
  })
}

describe('QQ QR connector', () => {
  it('uses the generic Tencent QR, carries the scanner OpenID, and cancels old callbacks', async () => {
    const cancel = vi.fn()
    const connector = vi.fn<TencentQrConnector>(() => cancel)
    const onQr = vi.fn()
    const onExpired = vi.fn()
    const onSuccess = vi.fn()
    const onFailure = vi.fn()
    const stop = startTencentQr({ signal, onQr, onExpired, onSuccess, onFailure }, connector)
    await Promise.resolve()
    const [callbacks, options] = connector.mock.calls[0]!
    expect(options).toEqual({ displayQrCodeToConsole: false, signal: expect.any(AbortSignal) })
    callbacks.onQrDisplayed('https://q.qq.com/qqbot/openclaw/connect.html?task_id=synth&source=')
    expect(onQr).toHaveBeenCalledWith('https://q.qq.com/qqbot/openclaw/connect.html?task_id=synth&source=')
    callbacks.onQrExpired()
    expect(onExpired).toHaveBeenCalledOnce()
    callbacks.onSuccess([{ ...credentials, userOpenid: 'owner' }])
    callbacks.onFailure(new Error('fixture-secret'))
    stop()
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith({ ...credentials, userOpenid: 'owner' })
    expect(onFailure).not.toHaveBeenCalled()
    expect(options.signal.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('fails closed on missing scanner identity and redacts upstream error text', async () => {
    const onFailure = vi.fn()
    const onSuccess = vi.fn()
    const input = { signal, onQr: vi.fn(), onExpired: vi.fn(), onSuccess, onFailure }
    startTencentQr(input, (callbacks) => {
      callbacks.onSuccess([credentials])
      return () => undefined
    })
    startTencentQr(input, (callbacks) => {
      callbacks.onFailure(new Error('raw fixture-secret from upstream'))
      return () => undefined
    })
    await Promise.resolve()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onFailure.mock.calls.map(([error]) => error.message)).toEqual(['owner-unverified', 'pairing-failed'])
  })

  it('stops when the native authorization window is canceled', async () => {
    const abort = new AbortController()
    const dispose = vi.fn()
    const connector = vi.fn<TencentQrConnector>(() => dispose)
    const onSuccess = vi.fn()
    startTencentQr({ signal: abort.signal, onQr: vi.fn(), onExpired: vi.fn(), onSuccess, onFailure: vi.fn() }, connector)
    await Promise.resolve()
    const [callbacks, options] = connector.mock.calls[0]!
    abort.abort()
    callbacks.onSuccess([{ ...credentials, userOpenid: 'owner' }])
    expect(options.signal.aborted).toBe(true)
    expect(dispose).toHaveBeenCalledOnce()
    expect(onSuccess).not.toHaveBeenCalled()
  })
})

describe('QQ official OpenAPI', () => {
  it('mints a bot access token and uses the exact passive parent id and sequence', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token', expires_in: '7200' }))
      .mockResolvedValueOnce(Response.json({ url: 'wss://api.bot.qq.com/websocket' }))
      .mockResolvedValueOnce(Response.json({ id: 'posted' }))
      .mockResolvedValueOnce(Response.json({ err_code: 40054005, message: 'fixture-secret' }, { status: 400 }))
    const api = new TencentApi({ fetch: request })
    const input = { credentials, userOpenid: 'owner', messageId: 'actual-msg-id', sequence: 1, text: '答复', signal }

    await expect(api.gateway(credentials, signal)).resolves.toBe('wss://api.bot.qq.com/websocket')
    await expect(api.sendText(input)).resolves.toBe('posted')
    await expect(api.sendText(input)).rejects.toMatchObject({
      code: 'api-rejected', vendorCode: 40054005, message: 'api-rejected',
    })
    await expect(api.sendText({ ...input, messageId: '' })).rejects.toMatchObject({ code: 'invalid-reply' })
    await expect(api.sendText({ ...input, sequence: 5 })).rejects.toMatchObject({ code: 'invalid-reply' })

    expect(request.mock.calls.map(([url, opts]) => [url, opts?.method, opts?.headers, opts?.body, opts?.redirect])).toEqual([
      ['https://api.bot.qq.com/app/getAppAccessToken', 'POST', {
        'Content-Type': 'application/json',
      }, JSON.stringify({ appId: '1000', clientSecret: 'fixture-secret' }), 'error'],
      ['https://api.bot.qq.com/gateway/bot', 'GET', {
        'Content-Type': 'application/json', Authorization: 'QQBot test-token',
      }, undefined, 'error'],
      ...[0, 1].map(() => ['https://api.bot.qq.com/v2/users/owner/messages', 'POST', {
        'Content-Type': 'application/json', Authorization: 'QQBot test-token',
      }, JSON.stringify({ content: '答复', msg_type: 0, msg_id: 'actual-msg-id', msg_seq: 1 }), 'error']),
    ])
  })

  it('refreshes rejected tokens and reports bad credentials despite HTTP 200', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'old', expires_in: 7200 }))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ code: 100016, message: 'fixture-secret' }))
    const api = new TencentApi({ fetch: request })
    await expect(api.gateway(credentials, signal)).rejects.toMatchObject({
      code: 'auth-expired', vendorCode: 100016, message: 'auth-expired',
    })
  })

  it('accepts the official legacy WebSocket gateway returned by Tencent', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token', expires_in: 7200 }))
      .mockResolvedValueOnce(Response.json({ url: 'wss://api.sgroup.qq.com/websocket' }))
    await expect(new TencentApi({ fetch: request }).gateway(credentials, signal))
      .resolves.toBe('wss://api.sgroup.qq.com/websocket')
  })

  it('refuses a discovered gateway that could receive the bot token outside Tencent', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token', expires_in: 7200 }))
      .mockResolvedValueOnce(Response.json({ url: 'wss://example.test/websocket' }))
    await expect(new TencentApi({ fetch: request }).gateway(credentials, signal))
      .rejects.toMatchObject({ code: 'api-invalid-response' })
  })
})

describe('QQ official WebSocket', () => {
  it('starts only after READY, emits only authenticated C2C messages, and stops promptly', async () => {
    const { sockets, states, gateway, message, start } = setupGateway()
    const started = start(signal)
    try {
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      const socket = sockets[0]!
      hello(socket)
      expect(socket.outgoing).toEqual([{
        op: 2, d: { token: 'QQBot fixture-access', intents: 1 << 25, shard: [0, 1], properties: {} },
      }])
      dm(socket)
      expect(message).not.toHaveBeenCalled()
      ready(socket)
      await started
      socket.receive({ op: 0, s: 2, t: 'GROUP_AT_MESSAGE_CREATE', d: { content: '@bot no' } })
      dm(socket, 3)
      expect(message).toHaveBeenCalledExactlyOnceWith({
        eventId: 'outer-id', messageId: 'actual-msg-id', userOpenid: 'owner', text: '你好', timestamp,
      })
      expect(states.mock.calls.map(([state]) => state.status)).toEqual(['connecting', 'connected'])
      await gateway.stop()
      dm(socket)
      expect(message).toHaveBeenCalledOnce()
      expect(states).toHaveBeenLastCalledWith({ status: 'disconnected' })
    } finally {
      await gateway.stop()
    }
  })

  it('resumes from the latest sequence and falls back to Identify after an invalid session', async () => {
    const { sockets, states, gateway, message, start } = setupGateway()
    const started = start(signal)
    try {
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      const first = sockets[0]!
      hello(first)
      ready(first)
      await started
      dm(first)
      first.close(4009)
      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      const second = sockets[1]!
      hello(second)
      expect(second.outgoing).toEqual([{
        op: 6, d: { token: 'QQBot fixture-access', session_id: 'qq-session', seq: 2 },
      }])
      second.receive({ op: 0, s: 3, t: 'RESUMED', d: {} })
      expect(states).toHaveBeenLastCalledWith({ status: 'connected' })
      second.close(4006)
      await vi.waitFor(() => expect(sockets).toHaveLength(3))
      const third = sockets[2]!
      hello(third)
      expect(third.outgoing[0]).toMatchObject({ op: 2 })
      dm(first)
      expect(message).toHaveBeenCalledOnce()
    } finally {
      await gateway.stop()
    }
  })

  it('uses the latest dispatch sequence for heartbeats and reconnects when Tencent stops acknowledging', async () => {
    vi.useFakeTimers()
    const { sockets, states, gateway, start } = setupGateway()
    const started = start(signal)
    try {
      await vi.advanceTimersByTimeAsync(0)
      const socket = sockets[0]!
      socket.receive({ op: 10, d: { heartbeat_interval: 100 } })
      ready(socket)
      await started
      dm(socket, 7)
      socket.receive({ op: 0, s: 6, t: 'GROUP_AT_MESSAGE_CREATE', d: {} })
      await vi.advanceTimersByTimeAsync(100)
      expect(socket.outgoing.at(-1)).toEqual({ op: 1, d: 7 })
      socket.receive({ op: 11 })
      await vi.advanceTimersByTimeAsync(100)
      expect(socket.outgoing.at(-1)).toEqual({ op: 1, d: 7 })
      await vi.advanceTimersByTimeAsync(100)
      expect(states).toHaveBeenLastCalledWith({ status: 'reconnecting', code: 'gateway-heartbeat-timeout' })
    } finally {
      await gateway.stop()
      vi.useRealTimers()
    }
  })

  it('treats explicit intent refusal as terminal and cancels an in-flight startup', async () => {
    const denied = setupGateway()
    const refused = expect(denied.start(signal)).rejects.toMatchObject({ code: 'gateway-close-4014' })
    await vi.waitFor(() => expect(denied.sockets).toHaveLength(1))
    denied.sockets[0]!.close(4014)
    await refused
    expect(denied.states).toHaveBeenLastCalledWith({ status: 'disconnected', code: 'gateway-close-4014' })

    const canceled = setupGateway()
    const abort = new AbortController()
    const stopped = expect(canceled.start(abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(canceled.sockets).toHaveLength(1))
    abort.abort()
    await stopped
    await canceled.gateway.stop()
    expect(canceled.states).toHaveBeenLastCalledWith({ status: 'disconnected' })
  })
})
