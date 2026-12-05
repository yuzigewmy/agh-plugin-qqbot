import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const OPEN_API = 'https://api.bot.qq.com'
const QQ_GATEWAY_HOSTS = new Set(['api.bot.qq.com', 'api.sgroup.qq.com'])
const QQ_CONNECTOR = '@tencent-connect/qqbot-connector'
const QQ_CONNECTOR_VERSION = '1.2.0'
const GROUP_AND_C2C_EVENT = 1 << 25
const MAX_PASSIVE_SEQUENCE = 4
const HTTP_TIMEOUT = 10_000
const HANDSHAKE_TIMEOUT = 15_000
const MAX_RECONNECT_DELAY = 30_000

export type TencentCredentials = { appId: string; appSecret: string }
export type TencentQrCredentials = TencentCredentials & { userOpenid: string }
export type TencentDirectMessage = {
  eventId: string
  messageId: string
  userOpenid: string
  text: string
  timestamp: string
}

export class TencentError extends Error {
  constructor(readonly code: string, readonly vendorCode?: number) {
    super(code)
  }
}

type QrInput = {
  signal: AbortSignal
  onQr: (url: string) => void
  onExpired: () => void
  onSuccess: (credentials: TencentQrCredentials) => void
  onFailure: (error: TencentError) => void
}

export type TencentQrConnector = (
  callbacks: {
    onQrDisplayed: (url: string) => void
    onQrExpired: () => void
    onSuccess: (credentials: Array<TencentCredentials & { userOpenid?: string }>) => void
    onFailure: (error: Error) => void
  },
  options: { displayQrCodeToConsole: false; signal: AbortSignal },
) => () => void

function loadQrConnector(): TencentQrConnector {
  const nodeRequire = createRequire(import.meta.url)
  try {
    // Resolve relative to this plugin or NODE_PATH. The pinned package labels its CJS files
    // as ESM, so load the corresponding ESM entry after finding the package.
    const entry = nodeRequire.resolve(QQ_CONNECTOR)
    const root = resolve(dirname(entry), '../..')
    const metadata = record(JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')))
    if (metadata?.version !== QQ_CONNECTOR_VERSION || metadata?.name !== QQ_CONNECTOR) {
      throw new TencentError('connector-unavailable')
    }
    // Let Node load the SDK's ESM entry and its legacy CommonJS dependencies natively.
    const connector = record(nodeRequire(resolve(root, 'dist/esm/index.js')))?.startQrConnect
    if (typeof connector === 'function') return connector as TencentQrConnector
  } catch {
    throw new TencentError('connector-unavailable')
  }
  throw new TencentError('connector-unavailable')
}

export function startTencentQr(input: QrInput, connector?: TencentQrConnector): () => void {
  const abort = new AbortController()
  const signal = AbortSignal.any([input.signal, abort.signal])
  let dispose: (() => void) | undefined
  let finished = false
  const stop = () => {
    finished = true
    input.signal.removeEventListener('abort', stop)
    abort.abort()
    dispose?.()
    dispose = undefined
  }
  const fail = (code: string) => {
    if (signal.aborted || finished) return
    stop()
    input.onFailure(new TencentError(code))
  }

  if (!signal.aborted) {
    input.signal.addEventListener('abort', stop, { once: true })
    queueMicrotask(() => {
      if (signal.aborted) return
      try {
        const start = connector ?? loadQrConnector()
        dispose = start({
          onQrDisplayed(url) {
            if (signal.aborted || finished) return
            if (!isTencentQrUrl(url)) {
              fail('pairing-failed')
              return
            }
            input.onQr(url)
          },
          onQrExpired() {
            if (!signal.aborted && !finished) input.onExpired()
          },
          onSuccess(rows) {
            if (signal.aborted || finished) return
            const row = rows.length === 1 ? rows[0] : undefined
            if (!nonEmpty(row?.appId) || !nonEmpty(row?.appSecret)) {
              fail('pairing-failed')
              return
            }
            if (!nonEmpty(row.userOpenid)) {
              fail('owner-unverified')
              return
            }
            stop()
            input.onSuccess({ appId: row.appId, appSecret: row.appSecret, userOpenid: row.userOpenid })
          },
          onFailure() {
            fail('pairing-failed')
          },
        }, { displayQrCodeToConsole: false, signal })
        // A connector can complete before returning its disposer.
        if (finished) {
          dispose()
          dispose = undefined
        }
      } catch (error) {
        fail(error instanceof TencentError ? error.code : 'pairing-failed')
      }
    })
  }
  return stop
}

function isTencentQrUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.origin === 'https://q.qq.com' && !url.username && !url.password
  } catch {
    return false
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

type Token = TencentCredentials & { accessToken: string; refreshAt: number }

export class TencentApi {
  private token: Token | undefined

  constructor(private readonly options: { fetch?: typeof fetch; now?: () => number } = {}) {}

  private async request(path: string, init: RequestInit, signal: AbortSignal): Promise<Record<string, unknown>> {
    const request = this.options.fetch ?? fetch
    const timeout = AbortSignal.timeout(HTTP_TIMEOUT)
    const requestSignal = AbortSignal.any([signal, timeout])
    let response: Response
    try {
      response = await request(`${OPEN_API}${path}`, { ...init, signal: requestSignal, redirect: 'error' })
    } catch {
      signal.throwIfAborted()
      throw new TencentError('api-network')
    }
    const json = record(await response.json().catch(() => undefined))
    signal.throwIfAborted()
    const error = json?.err_code ?? json?.code
    const vendorCode = typeof error === 'number' && Number.isSafeInteger(error) ? error : undefined
    if (vendorCode && [100007, 100016, 10004].includes(vendorCode) && path === '/app/getAppAccessToken') {
      throw new TencentError('auth-expired', vendorCode)
    }
    if (response.status === 401) throw new TencentError('api-unauthorized', vendorCode)
    if (!response.ok || vendorCode) throw new TencentError('api-rejected', vendorCode)
    if (!json) throw new TencentError('api-invalid-response')
    return json
  }

  async accessToken(credentials: TencentCredentials, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const now = this.options.now ?? Date.now
    const token = this.token
    if (token?.appId === credentials.appId && token.appSecret === credentials.appSecret &&
        token.refreshAt > now()) {
      return token.accessToken
    }
    const response = await this.request('/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: credentials.appId, clientSecret: credentials.appSecret }),
    }, signal)
    const expires = typeof response.expires_in === 'string' || typeof response.expires_in === 'number'
      ? Number(response.expires_in) : Number.NaN
    if (!nonEmpty(response.access_token) || !Number.isFinite(expires) || expires <= 0) {
      throw new TencentError('api-invalid-response')
    }
    this.token = {
      ...credentials,
      accessToken: response.access_token,
      refreshAt: now() + Math.max(0, expires * 1000 - 30_000),
    }
    return this.token.accessToken
  }

  private async authenticated(
    credentials: TencentCredentials, path: string, init: RequestInit, signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const request = (token: string) => this.request(path, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: `QQBot ${token}` },
    }, signal)
    const token = await this.accessToken(credentials, signal)
    try {
      return await request(token)
    } catch (error) {
      if (!(error instanceof TencentError) || error.code !== 'api-unauthorized') throw error
      if (this.token?.accessToken === token) this.token = undefined
      return request(await this.accessToken(credentials, signal))
    }
  }

  async gateway(credentials: TencentCredentials, signal: AbortSignal): Promise<string> {
    const response = await this.authenticated(credentials, '/gateway/bot', { method: 'GET' }, signal)
    if (!nonEmpty(response.url)) throw new TencentError('api-invalid-response')
    let url: URL
    try {
      url = new URL(response.url)
    } catch {
      throw new TencentError('api-invalid-response')
    }
    if (url.protocol !== 'wss:' || !QQ_GATEWAY_HOSTS.has(url.host) || url.username || url.password) {
      throw new TencentError('api-invalid-response')
    }
    return url.href
  }

  async sendText(input: {
    credentials: TencentCredentials
    userOpenid: string
    messageId: string
    sequence: number
    text: string
    signal: AbortSignal
  }): Promise<string> {
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(input.userOpenid) || !nonEmpty(input.messageId) || !nonEmpty(input.text) ||
        !Number.isSafeInteger(input.sequence) || input.sequence < 1 || input.sequence > MAX_PASSIVE_SEQUENCE) {
      throw new TencentError('invalid-reply')
    }
    const response = await this.authenticated(
      input.credentials, `/v2/users/${encodeURIComponent(input.userOpenid)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: input.text, msg_type: 0, msg_id: input.messageId, msg_seq: input.sequence }),
      }, input.signal,
    )
    if (!nonEmpty(response.id)) throw new TencentError('api-invalid-response')
    return response.id
  }
}

type GatewayStatus = 'connecting' | 'connected' | 'reconnecting' | 'auth-expired' | 'disconnected'
type GatewayStart = {
  credentials: TencentCredentials
  signal: AbortSignal
  onMessage: (message: TencentDirectMessage) => void
  onState?: (state: { status: GatewayStatus; code?: string }) => void
}

export type TencentSocket = Pick<WebSocket, 'addEventListener' | 'removeEventListener' | 'send' | 'close'>
type GatewayOptions = {
  api?: Pick<TencentApi, 'gateway' | 'accessToken'>
  socket?: (url: string) => TencentSocket
  reconnectDelayMs?: number
}

type Resume = { sessionId?: string; sequence?: number }
type AttemptEnd = { closeCode: number; error?: TencentError }

export class TencentGateway {
  private readonly api: Pick<TencentApi, 'gateway' | 'accessToken'>
  private active: { abort: AbortController; done: Promise<void> } | undefined

  constructor(private readonly options: GatewayOptions = {}) {
    this.api = options.api ?? new TencentApi()
  }

  async start(input: GatewayStart): Promise<void> {
    input.signal.throwIfAborted()
    if (this.active) throw new TencentError('gateway-already-started')
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, input.signal])
    let resolveReady!: () => void
    let rejectReady!: (error: unknown) => void
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    let started = false
    const connected = () => {
      started = true
      resolveReady()
      input.onState?.({ status: 'connected' })
    }
    const done = Promise.resolve().then(() => this.run(input, signal, connected)).catch((error: unknown) => {
      if (!started) rejectReady(error)
    }).finally(() => {
      this.active = undefined
      if (signal.aborted) input.onState?.({ status: 'disconnected' })
    })
    this.active = { abort, done }
    return ready
  }

  async stop(): Promise<void> {
    const active = this.active
    active?.abort.abort()
    await active?.done
  }

  private async run(input: GatewayStart, signal: AbortSignal, connected: () => void): Promise<void> {
    const resume: Resume = {}
    let failures = 0
    input.onState?.({ status: 'connecting' })
    while (!signal.aborted) {
      let ended: AttemptEnd
      try {
        const gateway = await this.api.gateway(input.credentials, signal)
        const token = await this.api.accessToken(input.credentials, signal)
        signal.throwIfAborted()
        const socket = (this.options.socket ?? ((url) => new WebSocket(url)))(gateway)
        ended = await this.runSocket(socket, token, input, signal, resume, () => {
          failures = 0
          connected()
        })
      } catch (error) {
        ended = { closeCode: 0, error: error instanceof TencentError ? error : new TencentError('gateway-network') }
      }
      if (signal.aborted) break
      const code = ended.closeCode
      const error = ended.error ?? new TencentError(`gateway-close-${code}`)
      if (error.code === 'auth-expired') {
        input.onState?.({ status: 'auth-expired', code: error.code })
        throw error
      }
      if (error.code === 'gateway-identify-rejected' || error.code === 'api-unauthorized' ||
          [4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915].includes(code) ||
          (error.vendorCode !== undefined && [11253, 11254, 11265].includes(error.vendorCode))) {
        input.onState?.({ status: 'disconnected', code: error.code })
        throw error
      }
      if ([4006, 4007].includes(code) || (code >= 4900 && code <= 4913)) {
        delete resume.sessionId
        delete resume.sequence
      }
      input.onState?.({ status: 'reconnecting', code: error.code })
      const delay = this.options.reconnectDelayMs ?? 1_000
      await wait(Math.min(MAX_RECONNECT_DELAY, delay * 2 ** Math.min(failures++, 5)), undefined, { signal })
    }
    signal.throwIfAborted()
  }

  private runSocket(
    socket: TencentSocket,
    accessToken: string,
    input: GatewayStart,
    signal: AbortSignal,
    resume: Resume,
    connected: () => void,
  ): Promise<AttemptEnd> {
    return new Promise((complete) => {
      let heartbeat: ReturnType<typeof setInterval> | undefined
      let awaitingAck = false
      let authenticated = false
      let resuming = false
      let hello = false
      let closeError: TencentError | undefined
      let closing = false
      const close = (error?: TencentError) => {
        if (closing) return
        closing = true
        closeError = error
        socket.close()
      }
      const handshake = setTimeout(() => close(new TencentError('gateway-handshake-timeout')), HANDSHAKE_TIMEOUT)
      const onAbort = () => close()
      const onClose = (event: CloseEvent) => {
        clearTimeout(handshake)
        clearInterval(heartbeat)
        signal.removeEventListener('abort', onAbort)
        socket.removeEventListener('message', onMessage)
        socket.removeEventListener('close', onClose)
        complete({ closeCode: event.code, ...(closeError ? { error: closeError } : {}) })
      }
      const send = (op: number, data: unknown) => {
        try {
          socket.send(JSON.stringify({ op, d: data }))
        } catch {
          close(new TencentError('gateway-network'))
        }
      }
      const beat = () => {
        if (closing || signal.aborted) return
        if (awaitingAck) {
          close(new TencentError('gateway-heartbeat-timeout'))
          return
        }
        awaitingAck = true
        send(1, resume.sequence ?? null)
      }
      const onMessage = (frame: MessageEvent<unknown>) => {
        if (signal.aborted || closing || typeof frame.data !== 'string') return
        let packet: Record<string, unknown> | undefined
        try {
          packet = record(JSON.parse(frame.data))
        } catch {
          return
        }
        if (!packet) return
        const data = record(packet.d)
        switch (packet.op) {
          case 10: {
            const period = data?.heartbeat_interval
            if (hello || typeof period !== 'number' || !Number.isSafeInteger(period) ||
                period <= 0 || period > 2_147_483_647) return
            hello = true
            resuming = resume.sessionId !== undefined && resume.sequence !== undefined
            const token = `QQBot ${accessToken}`
            if (resuming) {
              send(6, { token, session_id: resume.sessionId, seq: resume.sequence })
            } else {
              send(2, { token, intents: GROUP_AND_C2C_EVENT, shard: [0, 1], properties: {} })
            }
            heartbeat = setInterval(beat, period)
            return
          }
          case 1:
            if (hello) send(1, resume.sequence ?? null)
            return
          case 11:
            awaitingAck = false
            return
          case 7:
            close(new TencentError('gateway-reconnect-requested'))
            return
          case 9:
            delete resume.sessionId
            delete resume.sequence
            close(new TencentError(resuming ? 'gateway-invalid-session' : 'gateway-identify-rejected'))
            return
          case 0:
            if (!hello) return
            if (!authenticated && (packet.t === 'READY' && !resuming && nonEmpty(data?.session_id) ||
                packet.t === 'RESUMED' && resuming)) {
              if (packet.t === 'READY' && nonEmpty(data?.session_id)) resume.sessionId = data.session_id
              const sequence = packet.s
              if (typeof sequence === 'number' && Number.isSafeInteger(sequence)) {
                resume.sequence = Math.max(resume.sequence ?? 0, sequence)
              }
              authenticated = true
              clearTimeout(handshake)
              connected()
              return
            }
            // The service can replay missed dispatches before sending RESUMED.
            if (authenticated || resuming) {
              const sequence = packet.s
              if (typeof sequence === 'number' && Number.isSafeInteger(sequence)) {
                resume.sequence = Math.max(resume.sequence ?? 0, sequence)
              }
              const message = directMessage(packet, data)
              if (message) input.onMessage(message)
            }
        }
      }

      signal.addEventListener('abort', onAbort, { once: true })
      socket.addEventListener('close', onClose)
      socket.addEventListener('message', onMessage)
      if (signal.aborted) onAbort()
    })
  }
}

function directMessage(
  packet: Record<string, unknown>, data: Record<string, unknown> | undefined,
): TencentDirectMessage | undefined {
  if (packet.t !== 'C2C_MESSAGE_CREATE' || !data) return undefined
  const author = record(data.author)
  if (author?.bot === true || !nonEmpty(author?.user_openid) || !nonEmpty(data.id) ||
      !nonEmpty(data.content) || !nonEmpty(data.timestamp) || !Number.isFinite(Date.parse(data.timestamp))) {
    return undefined
  }
  return {
    eventId: nonEmpty(packet.id) ? packet.id : data.id,
    messageId: data.id,
    userOpenid: author.user_openid,
    text: data.content,
    timestamp: data.timestamp,
  }
}
