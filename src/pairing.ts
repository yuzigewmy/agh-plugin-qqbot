import type { ChannelAdapterLog, ChannelAuthFlow, ChannelAuthStep } from '@agnes/plugin-runtime/channel-contract'
import { accountKey, digest } from './identity.js'
import {
  startTencentQr,
  TencentGateway,
  type TencentDirectMessage,
  type TencentQrCredentials,
} from './tencent.js'

const GATEWAY_START_TIMEOUT_MS = 30_000

export function beginPairing(
  signal: AbortSignal,
  deps: {
    startQr?: typeof startTencentQr
    gateway?: Pick<TencentGateway, 'start' | 'stop'>
    now?: () => number
    log?: ChannelAdapterLog
  } = {},
): ChannelAuthFlow {
  signal.throwIfAborted()
  const controller = new AbortController()
  const gateway = deps.gateway ?? new TencentGateway()
  const now = deps.now ?? Date.now
  let current: ChannelAuthStep | undefined
  let waiting: ((next: ChannelAuthStep) => void) | undefined
  let phase: 'qr' | 'authorize' | 'message' | 'finished' = 'qr'
  let deadline = 0
  const push = (next: ChannelAuthStep) => {
    current = next
    if (waiting) {
      const take = waiting
      waiting = undefined
      take(next)
    }
  }
  const finish = (step: ChannelAuthStep) => {
    if (phase === 'finished') return
    phase = 'finished'
    push(step)
  }
  const stopQr = (deps.startQr ?? startTencentQr)({
    signal: controller.signal,
    onQr(qrPayload) {
      if (phase !== 'qr') return
      deadline = now() + 5 * 60 * 1000
      phase = 'authorize'
      push({ state: 'qr', qrPayload, expiresAt: new Date(deadline).toISOString() })
    },
    onSuccess(claims) {
      if (phase !== 'authorize') return
      if (now() >= deadline) {
        finish({ state: 'expired', message: 'QQ 扫码已过期，请重新绑定。' })
        return
      }
      phase = 'message'
      const authorizedAt = now()
      push({ state: 'scanned', hint: 'QQ 已完成授权，正在连接机器人网关…' })
      queueMicrotask(() => void waitForMessage(claims, authorizedAt))
    },
    onExpired() {
      if (phase !== 'message') finish({ state: 'expired', message: 'QQ 扫码已过期，请重新绑定。' })
    },
    onFailure({ code }) {
      if (phase === 'message') return
      const message =
        code === 'connector-unavailable'
          ? 'AGH 运行环境未找到腾讯 QQ Bot 扫码组件 1.2.0，请按插件说明安装后重试。'
          : code === 'owner-unverified'
            ? '腾讯未返回扫码用户的身份，请在手机 QQ 重新授权。'
            : 'QQ 扫码授权失败，请重新绑定。'
      finish({ state: 'failed', code, message })
    },
  })
  let stopping: Promise<void> | undefined
  const cancel = () => {
    signal.removeEventListener('abort', abort)
    controller.abort()
    stopQr()
    return stopping ??= gateway.stop()
  }
  const abort = () => {
    finish({ state: 'expired', message: 'QQ 绑定已结束。' })
    void cancel()
  }
  signal.addEventListener('abort', abort, { once: true })

  const waitForMessage = async (claims: TencentQrCredentials, authorizedAt: number) => {
    const received = Promise.withResolvers<TencentDirectMessage | undefined>()
    const waitSignal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(0, deadline - now())),
    ])
    const startup = new AbortController()
    const startupTimer = setTimeout(() => startup.abort(), GATEWAY_START_TIMEOUT_MS)
    let lastGatewayCode: string | undefined
    const timeout = () => received.resolve(undefined)
    waitSignal.addEventListener('abort', timeout, { once: true })
    try {
      await gateway.start({
        credentials: claims,
        signal: AbortSignal.any([waitSignal, startup.signal]),
        onState: ({ status, code }) => {
          if (code) lastGatewayCode = code
          if (status === 'auth-expired' || status === 'disconnected') received.resolve(undefined)
        },
        onMessage(message) {
          const sentAt = Date.parse(message.timestamp)
          if (
            message.userOpenid === claims.userOpenid &&
            message.text.trim() &&
            sentAt >= authorizedAt - 5000 &&
            sentAt <= now() + 5000
          ) received.resolve(message)
        },
      })
      clearTimeout(startupTimer)
      if (!waitSignal.aborted && phase !== 'finished')
        push({ state: 'scanned', hint: '请在手机 QQ 给刚授权的机器人发一条普通私聊。' })
      const message = await received.promise
      if (!message) return finish({ state: 'expired', message: '未收到该授权 QQ 账号的私聊，请重新绑定。' })
      await gateway.stop()
      const text = message.text.trim()
      finish({
        state: 'completed',
        credentials: {
          appId: claims.appId,
          appSecret: claims.appSecret,
          ownerOpenid: claims.userOpenid,
          firstMessageId: message.messageId,
          firstMessageAt: message.timestamp,
          firstMessageDigest: digest(text),
        },
        accountMeta: { accountId: accountKey(claims.appId, claims.userOpenid), displayName: 'QQ Bot' },
        firstMessage: {
          messageId: message.messageId,
          chatId: claims.userOpenid,
          userId: claims.userOpenid,
          content: [{ type: 'text', text }],
        },
      })
    } catch {
      if (waitSignal.aborted) {
        finish({ state: 'expired', message: 'QQ 绑定已结束，请重新绑定。' })
      } else {
        deps.log?.warn(`QQ Bot gateway did not become ready: ${lastGatewayCode ?? 'no-ready'}`)
        finish(startup.signal.aborted
          ? { state: 'failed', code: 'gateway-timeout', message: 'QQ 已完成授权，但机器人网关连接超时。请检查网络后重试。' }
          : { state: 'failed', code: 'gateway-unavailable', message: 'QQ 已完成授权，但机器人网关连接失败。请检查机器人的接入权限后重试。' })
      }
    } finally {
      clearTimeout(startupTimer)
      waitSignal.removeEventListener('abort', timeout)
      await gateway.stop()
    }
  }

  return {
    async next(nextSignal) {
      nextSignal.throwIfAborted()
      const onAbort = () => {
        finish({ state: 'expired' })
        void cancel()
      }
      nextSignal.addEventListener('abort', onAbort, { once: true })
      try {
        const step = current ?? await new Promise<ChannelAuthStep>((resolve) => { waiting = resolve })
        if (step.state === 'completed' || step.state === 'failed' || step.state === 'expired') await cancel()
        return step
      } finally {
        nextSignal.removeEventListener('abort', onAbort)
      }
    },
    async cancel() {
      abort()
      await cancel()
    },
  }
}
