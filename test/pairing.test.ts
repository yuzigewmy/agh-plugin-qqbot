import { describe, expect, it, vi } from 'vitest'
import { beginPairing } from '../src/pairing.js'
import { startTencentQr, TencentError, type TencentGateway } from '../src/tencent.js'

const NOW = Date.parse('2026-12-05T08:30:00.000Z')

describe('QQ QR binding', () => {
  it('waits for the gateway and only accepts a new DM from the scanner', async () => {
    let callbacks!: Parameters<typeof startTencentQr>[0]
    let gatewayInput!: Parameters<TencentGateway['start']>[0]
    const ready = Promise.withResolvers<void>()
    const stop = vi.fn(async () => {})
    const signal = new AbortController().signal
    const flow = beginPairing(signal, {
      startQr: (input) => { callbacks = input; return () => {} },
      gateway: {
        start: (input) => { gatewayInput = input; return ready.promise },
        stop,
      },
      now: () => NOW,
    })
    callbacks.onQr('https://q.qq.com/lite/bind')
    await expect(flow.next(signal)).resolves.toMatchObject({ state: 'qr' })
    await expect(flow.next(signal)).resolves.toMatchObject({ state: 'qr' })
    callbacks.onSuccess({ appId: 'bot', appSecret: 'synthetic', userOpenid: 'owner' })
    await expect(flow.next(signal)).resolves.toMatchObject({ state: 'scanned', hint: expect.stringContaining('正在连接') })
    ready.resolve()
    await vi.waitFor(async () => expect(await flow.next(signal)).toMatchObject({
      state: 'scanned', hint: expect.stringContaining('普通私聊'),
    }))
    const send = (userOpenid: string, time: number, text: string) => gatewayInput.onMessage({
      userOpenid, text, timestamp: new Date(time).toISOString(), messageId: text, eventId: text,
    })
    send('other', NOW, ' чужой ')
    send('owner', NOW - 100_000, 'old')
    send('owner', NOW, 'first question')
    await vi.waitFor(async () => expect(await flow.next(signal)).toMatchObject({
      state: 'completed',
      credentials: { ownerOpenid: 'owner', firstMessageId: 'first question' },
      firstMessage: {
        chatId: 'owner', userId: 'owner',
        content: [{ type: 'text', text: 'first question' }],
      },
    }))
    expect(stop).toHaveBeenCalled()
  })

  it('reports a gateway timeout without waiting out the entire QR flow', async () => {
    vi.useFakeTimers()
    const signal = new AbortController().signal
    let callbacks!: Parameters<typeof startTencentQr>[0]
    const stop = vi.fn(async () => {})
    const flow = beginPairing(signal, {
      startQr: (input) => { callbacks = input; return () => {} },
      gateway: {
        start: ({ signal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
        stop,
      },
      now: () => NOW,
    })
    try {
      callbacks.onQr('https://q.qq.com/lite/bind')
      await expect(flow.next(signal)).resolves.toMatchObject({ state: 'qr' })
      callbacks.onSuccess({ appId: 'bot', appSecret: 'synthetic', userOpenid: 'owner' })
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(flow.next(signal)).resolves.toMatchObject({
        state: 'failed', code: 'gateway-timeout', message: expect.stringContaining('已完成授权'),
      })
      expect(stop).toHaveBeenCalled()
    } finally {
      await flow.cancel?.()
      vi.useRealTimers()
    }
  })

  it('reports a missing local connector before presenting a QR', async () => {
    let callbacks!: Parameters<typeof startTencentQr>[0]
    const signal = new AbortController().signal
    const flow = beginPairing(signal, { startQr: (input) => { callbacks = input; return () => {} } })
    callbacks.onFailure(new TencentError('connector-unavailable'))
    await expect(flow.next(signal)).resolves.toMatchObject({
      state: 'failed', code: 'connector-unavailable',
    })
  })
})
