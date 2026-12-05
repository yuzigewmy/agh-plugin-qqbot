// src/adapter.ts
import { splitChannelText, sessionKeyFor } from "@agnes/plugin-runtime/channel-contract";

// src/identity.ts
import { createHash } from "node:crypto";
var REPLY_WINDOW_MS = 60 * 60 * 1e3;
function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}
function accountKey(appId, ownerOpenid) {
  return `qq-${digest(JSON.stringify([appId, ownerOpenid])).slice(0, 48)}`;
}
function routeId(ownerOpenid) {
  return digest(ownerOpenid).slice(0, 48);
}
function sourceCommandId(sessionKey, messageId) {
  return `channel:${digest(`${sessionKey}
${messageId}`)}`;
}

// src/tencent.ts
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
var OPEN_API = "https://api.bot.qq.com";
var QQ_GATEWAY_HOSTS = /* @__PURE__ */ new Set(["api.bot.qq.com", "api.sgroup.qq.com"]);
var QQ_CONNECTOR = "@tencent-connect/qqbot-connector";
var QQ_CONNECTOR_VERSION = "1.2.0";
var GROUP_AND_C2C_EVENT = 1 << 25;
var MAX_PASSIVE_SEQUENCE = 4;
var HTTP_TIMEOUT = 1e4;
var HANDSHAKE_TIMEOUT = 15e3;
var MAX_RECONNECT_DELAY = 3e4;
var TencentError = class extends Error {
  constructor(code, vendorCode) {
    super(code);
    this.code = code;
    this.vendorCode = vendorCode;
  }
  code;
  vendorCode;
};
function loadQrConnector() {
  const nodeRequire = createRequire(import.meta.url);
  try {
    const entry = nodeRequire.resolve(QQ_CONNECTOR);
    const root = resolve(dirname(entry), "../..");
    const metadata = record(JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")));
    if (metadata?.version !== QQ_CONNECTOR_VERSION || metadata?.name !== QQ_CONNECTOR) {
      throw new TencentError("connector-unavailable");
    }
    const connector = record(nodeRequire(resolve(root, "dist/esm/index.js")))?.startQrConnect;
    if (typeof connector === "function") return connector;
  } catch {
    throw new TencentError("connector-unavailable");
  }
  throw new TencentError("connector-unavailable");
}
function startTencentQr(input, connector) {
  const abort = new AbortController();
  const signal = AbortSignal.any([input.signal, abort.signal]);
  let dispose;
  let finished = false;
  const stop = () => {
    finished = true;
    input.signal.removeEventListener("abort", stop);
    abort.abort();
    dispose?.();
    dispose = void 0;
  };
  const fail = (code) => {
    if (signal.aborted || finished) return;
    stop();
    input.onFailure(new TencentError(code));
  };
  if (!signal.aborted) {
    input.signal.addEventListener("abort", stop, { once: true });
    queueMicrotask(() => {
      if (signal.aborted) return;
      try {
        const start = connector ?? loadQrConnector();
        dispose = start({
          onQrDisplayed(url) {
            if (signal.aborted || finished) return;
            if (!isTencentQrUrl(url)) {
              fail("pairing-failed");
              return;
            }
            input.onQr(url);
          },
          onQrExpired() {
            if (!signal.aborted && !finished) input.onExpired();
          },
          onSuccess(rows) {
            if (signal.aborted || finished) return;
            const row = rows.length === 1 ? rows[0] : void 0;
            if (!nonEmpty(row?.appId) || !nonEmpty(row?.appSecret)) {
              fail("pairing-failed");
              return;
            }
            if (!nonEmpty(row.userOpenid)) {
              fail("owner-unverified");
              return;
            }
            stop();
            input.onSuccess({ appId: row.appId, appSecret: row.appSecret, userOpenid: row.userOpenid });
          },
          onFailure() {
            fail("pairing-failed");
          }
        }, { displayQrCodeToConsole: false, signal });
        if (finished) {
          dispose();
          dispose = void 0;
        }
      } catch (error) {
        fail(error instanceof TencentError ? error.code : "pairing-failed");
      }
    });
  }
  return stop;
}
function isTencentQrUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === "https://q.qq.com" && !url.username && !url.password;
  } catch {
    return false;
  }
}
function record(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
  return value;
}
function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
var TencentApi = class {
  constructor(options = {}) {
    this.options = options;
  }
  options;
  token;
  async request(path, init, signal) {
    const request = this.options.fetch ?? fetch;
    const timeout = AbortSignal.timeout(HTTP_TIMEOUT);
    const requestSignal = AbortSignal.any([signal, timeout]);
    let response;
    try {
      response = await request(`${OPEN_API}${path}`, { ...init, signal: requestSignal, redirect: "error" });
    } catch {
      signal.throwIfAborted();
      throw new TencentError("api-network");
    }
    const json = record(await response.json().catch(() => void 0));
    signal.throwIfAborted();
    const error = json?.err_code ?? json?.code;
    const vendorCode = typeof error === "number" && Number.isSafeInteger(error) ? error : void 0;
    if (vendorCode && [100007, 100016, 10004].includes(vendorCode) && path === "/app/getAppAccessToken") {
      throw new TencentError("auth-expired", vendorCode);
    }
    if (response.status === 401) throw new TencentError("api-unauthorized", vendorCode);
    if (!response.ok || vendorCode) throw new TencentError("api-rejected", vendorCode);
    if (!json) throw new TencentError("api-invalid-response");
    return json;
  }
  async accessToken(credentials, signal) {
    signal.throwIfAborted();
    const now = this.options.now ?? Date.now;
    const token = this.token;
    if (token?.appId === credentials.appId && token.appSecret === credentials.appSecret && token.refreshAt > now()) {
      return token.accessToken;
    }
    const response = await this.request("/app/getAppAccessToken", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appId: credentials.appId, clientSecret: credentials.appSecret })
    }, signal);
    const expires = typeof response.expires_in === "string" || typeof response.expires_in === "number" ? Number(response.expires_in) : Number.NaN;
    if (!nonEmpty(response.access_token) || !Number.isFinite(expires) || expires <= 0) {
      throw new TencentError("api-invalid-response");
    }
    this.token = {
      ...credentials,
      accessToken: response.access_token,
      refreshAt: now() + Math.max(0, expires * 1e3 - 3e4)
    };
    return this.token.accessToken;
  }
  async authenticated(credentials, path, init, signal) {
    const request = (token2) => this.request(path, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `QQBot ${token2}` }
    }, signal);
    const token = await this.accessToken(credentials, signal);
    try {
      return await request(token);
    } catch (error) {
      if (!(error instanceof TencentError) || error.code !== "api-unauthorized") throw error;
      if (this.token?.accessToken === token) this.token = void 0;
      return request(await this.accessToken(credentials, signal));
    }
  }
  async gateway(credentials, signal) {
    const response = await this.authenticated(credentials, "/gateway/bot", { method: "GET" }, signal);
    if (!nonEmpty(response.url)) throw new TencentError("api-invalid-response");
    let url;
    try {
      url = new URL(response.url);
    } catch {
      throw new TencentError("api-invalid-response");
    }
    if (url.protocol !== "wss:" || !QQ_GATEWAY_HOSTS.has(url.host) || url.username || url.password) {
      throw new TencentError("api-invalid-response");
    }
    return url.href;
  }
  async sendText(input) {
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(input.userOpenid) || !nonEmpty(input.messageId) || !nonEmpty(input.text) || !Number.isSafeInteger(input.sequence) || input.sequence < 1 || input.sequence > MAX_PASSIVE_SEQUENCE) {
      throw new TencentError("invalid-reply");
    }
    const response = await this.authenticated(
      input.credentials,
      `/v2/users/${encodeURIComponent(input.userOpenid)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ content: input.text, msg_type: 0, msg_id: input.messageId, msg_seq: input.sequence })
      },
      input.signal
    );
    if (!nonEmpty(response.id)) throw new TencentError("api-invalid-response");
    return response.id;
  }
};
var TencentGateway = class {
  constructor(options = {}) {
    this.options = options;
    this.api = options.api ?? new TencentApi();
  }
  options;
  api;
  active;
  async start(input) {
    input.signal.throwIfAborted();
    if (this.active) throw new TencentError("gateway-already-started");
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, input.signal]);
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve2, reject) => {
      resolveReady = resolve2;
      rejectReady = reject;
    });
    let started = false;
    const connected = () => {
      started = true;
      resolveReady();
      input.onState?.({ status: "connected" });
    };
    const done = Promise.resolve().then(() => this.run(input, signal, connected)).catch((error) => {
      if (!started) rejectReady(error);
    }).finally(() => {
      this.active = void 0;
      if (signal.aborted) input.onState?.({ status: "disconnected" });
    });
    this.active = { abort, done };
    return ready;
  }
  async stop() {
    const active = this.active;
    active?.abort.abort();
    await active?.done;
  }
  async run(input, signal, connected) {
    const resume = {};
    let failures = 0;
    input.onState?.({ status: "connecting" });
    while (!signal.aborted) {
      let ended;
      try {
        const gateway = await this.api.gateway(input.credentials, signal);
        const token = await this.api.accessToken(input.credentials, signal);
        signal.throwIfAborted();
        const socket = (this.options.socket ?? ((url) => new WebSocket(url)))(gateway);
        ended = await this.runSocket(socket, token, input, signal, resume, () => {
          failures = 0;
          connected();
        });
      } catch (error2) {
        ended = { closeCode: 0, error: error2 instanceof TencentError ? error2 : new TencentError("gateway-network") };
      }
      if (signal.aborted) break;
      const code = ended.closeCode;
      const error = ended.error ?? new TencentError(`gateway-close-${code}`);
      if (error.code === "auth-expired") {
        input.onState?.({ status: "auth-expired", code: error.code });
        throw error;
      }
      if (error.code === "gateway-identify-rejected" || error.code === "api-unauthorized" || [4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915].includes(code) || error.vendorCode !== void 0 && [11253, 11254, 11265].includes(error.vendorCode)) {
        input.onState?.({ status: "disconnected", code: error.code });
        throw error;
      }
      if ([4006, 4007].includes(code) || code >= 4900 && code <= 4913) {
        delete resume.sessionId;
        delete resume.sequence;
      }
      input.onState?.({ status: "reconnecting", code: error.code });
      const delay = this.options.reconnectDelayMs ?? 1e3;
      await wait(Math.min(MAX_RECONNECT_DELAY, delay * 2 ** Math.min(failures++, 5)), void 0, { signal });
    }
    signal.throwIfAborted();
  }
  runSocket(socket, accessToken, input, signal, resume, connected) {
    return new Promise((complete) => {
      let heartbeat;
      let awaitingAck = false;
      let authenticated = false;
      let resuming = false;
      let hello = false;
      let closeError;
      let closing = false;
      const close = (error) => {
        if (closing) return;
        closing = true;
        closeError = error;
        socket.close();
      };
      const handshake = setTimeout(() => close(new TencentError("gateway-handshake-timeout")), HANDSHAKE_TIMEOUT);
      const onAbort = () => close();
      const onClose = (event) => {
        clearTimeout(handshake);
        clearInterval(heartbeat);
        signal.removeEventListener("abort", onAbort);
        socket.removeEventListener("message", onMessage);
        socket.removeEventListener("close", onClose);
        complete({ closeCode: event.code, ...closeError ? { error: closeError } : {} });
      };
      const send = (op, data) => {
        try {
          socket.send(JSON.stringify({ op, d: data }));
        } catch {
          close(new TencentError("gateway-network"));
        }
      };
      const beat = () => {
        if (closing || signal.aborted) return;
        if (awaitingAck) {
          close(new TencentError("gateway-heartbeat-timeout"));
          return;
        }
        awaitingAck = true;
        send(1, resume.sequence ?? null);
      };
      const onMessage = (frame) => {
        if (signal.aborted || closing || typeof frame.data !== "string") return;
        let packet;
        try {
          packet = record(JSON.parse(frame.data));
        } catch {
          return;
        }
        if (!packet) return;
        const data = record(packet.d);
        switch (packet.op) {
          case 10: {
            const period = data?.heartbeat_interval;
            if (hello || typeof period !== "number" || !Number.isSafeInteger(period) || period <= 0 || period > 2147483647) return;
            hello = true;
            resuming = resume.sessionId !== void 0 && resume.sequence !== void 0;
            const token = `QQBot ${accessToken}`;
            if (resuming) {
              send(6, { token, session_id: resume.sessionId, seq: resume.sequence });
            } else {
              send(2, { token, intents: GROUP_AND_C2C_EVENT, shard: [0, 1], properties: {} });
            }
            heartbeat = setInterval(beat, period);
            return;
          }
          case 1:
            if (hello) send(1, resume.sequence ?? null);
            return;
          case 11:
            awaitingAck = false;
            return;
          case 7:
            close(new TencentError("gateway-reconnect-requested"));
            return;
          case 9:
            delete resume.sessionId;
            delete resume.sequence;
            close(new TencentError(resuming ? "gateway-invalid-session" : "gateway-identify-rejected"));
            return;
          case 0:
            if (!hello) return;
            if (!authenticated && (packet.t === "READY" && !resuming && nonEmpty(data?.session_id) || packet.t === "RESUMED" && resuming)) {
              if (packet.t === "READY" && nonEmpty(data?.session_id)) resume.sessionId = data.session_id;
              const sequence = packet.s;
              if (typeof sequence === "number" && Number.isSafeInteger(sequence)) {
                resume.sequence = Math.max(resume.sequence ?? 0, sequence);
              }
              authenticated = true;
              clearTimeout(handshake);
              connected();
              return;
            }
            if (authenticated || resuming) {
              const sequence = packet.s;
              if (typeof sequence === "number" && Number.isSafeInteger(sequence)) {
                resume.sequence = Math.max(resume.sequence ?? 0, sequence);
              }
              const message = directMessage(packet, data);
              if (message) input.onMessage(message);
            }
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      socket.addEventListener("close", onClose);
      socket.addEventListener("message", onMessage);
      if (signal.aborted) onAbort();
    });
  }
};
function directMessage(packet, data) {
  if (packet.t !== "C2C_MESSAGE_CREATE" || !data) return void 0;
  const author = record(data.author);
  if (author?.bot === true || !nonEmpty(author?.user_openid) || !nonEmpty(data.id) || !nonEmpty(data.content) || !nonEmpty(data.timestamp) || !Number.isFinite(Date.parse(data.timestamp))) {
    return void 0;
  }
  return {
    eventId: nonEmpty(packet.id) ? packet.id : data.id,
    messageId: data.id,
    userOpenid: author.user_openid,
    text: data.content,
    timestamp: data.timestamp
  };
}

// src/adapter.ts
var MAX_RECENT_MESSAGES = 64;
var DUPLICATE = 40054005;
var TERMINAL_CODES = /* @__PURE__ */ new Set([
  304103,
  40034005,
  40034006,
  40034024,
  40034128,
  40054004,
  40054007,
  40054013
]);
function isAnchor(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof value.id === "string" && typeof value.at === "number" && typeof value.digest === "string" && typeof value.closed === "boolean";
}
var QQBotAdapter = class {
  constructor(manifest, api = new TencentApi(), gateway = new TencentGateway(), now = Date.now) {
    this.manifest = manifest;
    this.api = api;
    this.gateway = gateway;
    this.now = now;
  }
  manifest;
  api;
  gateway;
  now;
  live;
  tail = Promise.resolve();
  async connect(options) {
    const { appId, appSecret, ownerOpenid, firstMessageId, firstMessageAt, firstMessageDigest } = options.credentials;
    if (!appId || !appSecret || !ownerOpenid) throw new Error("QQ Bot requires a verified owner and app credentials");
    if (this.live) throw new Error("QQ Bot adapter is already connected");
    const accountId = accountKey(appId, ownerOpenid);
    const abort = new AbortController();
    const live = {
      options,
      abort,
      signal: AbortSignal.any([abort.signal, options.signal]),
      appId,
      appSecret,
      owner: ownerOpenid,
      accountId,
      anchors: await this.loadAnchors(options.checkpoint, accountId),
      connected: false
    };
    options.signal.throwIfAborted();
    this.live = live;
    if (firstMessageId && firstMessageAt && firstMessageDigest && !live.anchors.has(firstMessageId)) {
      const at = Date.parse(firstMessageAt);
      if (this.isCurrentAt(at)) {
        live.anchors.set(firstMessageId, {
          id: firstMessageId,
          at,
          digest: firstMessageDigest,
          closed: false
        });
        await this.persist(live);
      }
    }
    try {
      await this.gateway.start({
        credentials: { appId, appSecret },
        signal: live.signal,
        onMessage: (message) => this.receive(live, message),
        onState: (state) => {
          if (this.live !== live) return;
          live.connected = state.status === "connected";
          options.onStateChange?.({ ...state, accountId });
        }
      });
      options.signal.throwIfAborted();
      live.connected = true;
    } catch (error) {
      await this.disconnect();
      throw error;
    }
  }
  async disconnect() {
    this.live?.abort.abort();
    this.live = void 0;
    await this.gateway.stop();
    await this.tail;
  }
  async listChats() {
    const live = this.live;
    return {
      chats: live?.connected ? [{ id: live.owner, routeId: routeId(live.owner), chatType: "dm" }] : []
    };
  }
  capabilities() {
    return { ...this.manifest.capabilities, read: { chats: true } };
  }
  toSession(event, context) {
    const live = this.live;
    if (!live || event.kind !== "message" || event.accountId !== live.accountId || event.chat.type !== "dm" || event.chat.id !== live.owner || event.sender.userId !== live.owner) return null;
    return {
      sessionKey: sessionKeyFor({
        ...context,
        channel: this.manifest.id,
        chat: { type: "dm", id: routeId(live.owner) }
      }),
      eventId: event.eventId,
      messageId: event.messageId,
      credential: this.credentialOf(event),
      kind: "message",
      content: [{ type: "text", text: event.text }]
    };
  }
  resolveScope(event) {
    return { scope: event.chat.id, isDirectMessage: event.chat.type === "dm" };
  }
  credentialOf(event) {
    return {
      kind: "channel",
      channel: this.manifest.id,
      accountId: event.accountId,
      userId: event.sender.userId,
      chatId: event.chat.id,
      chatType: event.chat.type,
      raw: {}
    };
  }
  render() {
    return null;
  }
  renderApproval(approval) {
    return { blocks: [{ kind: "text", markdown: approval.summary }] };
  }
  onApprovalAction() {
    return null;
  }
  renderPassiveReply(node, source) {
    const live = this.live;
    const [input] = source.content;
    if (!live || !this.ownsTarget(live, source.chat) || source.content.length !== 1 || input?.type !== "text") return null;
    const textDigest = digest(input.text);
    const anchor = [...live.anchors.values()].find(
      (candidate) => candidate.digest === textDigest && sourceCommandId(source.sessionKey, candidate.id) === source.commandId
    );
    if (!anchor || anchor.closed || !this.isCurrentAt(anchor.at)) return null;
    const limit = this.manifest.limits.textChars;
    const text = node.text.trim();
    if (!text) return null;
    const clipped = text.length > limit ? `${splitChannelText(text, limit - 1)[0]}\u2026` : text;
    return {
      blocks: [{ kind: "text", markdown: clipped }],
      replyTo: { accountId: live.accountId, chatId: live.owner, chatType: "dm", messageId: anchor.id }
    };
  }
  canSendPassiveReply(target, message) {
    const live = this.live;
    return !!live && this.anchorFor(live, target, message) !== void 0;
  }
  send(target, message) {
    return this.inOrder(async () => {
      const live = this.live;
      const anchor = live ? this.anchorFor(live, target, message) : void 0;
      const [block] = message.blocks;
      if (!live || !anchor || !target.deliveryKey || message.blocks.length !== 1 || block?.kind !== "text")
        throw new Error("QQ Bot send requires a verified reply anchor");
      try {
        const id = await this.api.sendText({
          credentials: { appId: live.appId, appSecret: live.appSecret },
          userOpenid: live.owner,
          messageId: anchor.id,
          sequence: 1,
          text: block.markdown,
          signal: live.signal
        });
        return { chatId: live.owner, accountId: live.accountId, chatType: "dm", messageId: id };
      } catch (error) {
        if (error instanceof TencentError && error.vendorCode === DUPLICATE) {
          return { chatId: live.owner, accountId: live.accountId, chatType: "dm", messageId: `qq-receipt-${digest(anchor.id)}` };
        }
        if (error instanceof TencentError && error.code === "auth-expired" && this.live === live) {
          live.connected = false;
          live.options.onStateChange?.({ status: "auth-expired", accountId: live.accountId, code: error.code });
        }
        if (error instanceof TencentError && error.vendorCode !== void 0 && TERMINAL_CODES.has(error.vendorCode)) {
          await this.closeAnchor(live, anchor);
        }
        throw error;
      }
    });
  }
  async update() {
    throw new Error("QQ Bot passive replies cannot be edited");
  }
  receive(live, message) {
    if (message.userOpenid !== live.owner || !message.text.trim()) return;
    const at = Date.parse(message.timestamp);
    if (!this.isCurrentAt(at)) return;
    const text = message.text.trim();
    const queued = this.inOrder(async () => {
      if (this.live !== live || live.signal.aborted) return;
      const previous = live.anchors.get(message.messageId);
      const textDigest = digest(text);
      if (previous && previous.digest !== textDigest) return;
      if (!previous) {
        const proposed = this.pruned(live.anchors);
        proposed.set(message.messageId, { id: message.messageId, at, digest: textDigest, closed: false });
        const bounded = this.pruned(proposed);
        await this.persist(live, bounded);
        live.anchors = bounded;
      }
      if (this.live !== live || live.signal.aborted) return;
      live.options.onEvent({
        kind: "message",
        eventId: message.eventId,
        messageId: message.messageId,
        accountId: live.accountId,
        at: message.timestamp,
        chat: { type: "dm", id: live.owner },
        sender: { userId: live.owner, raw: {} },
        text,
        attachments: [],
        mentions: { bot: false, replyToBot: false, quoteBot: false }
      });
    });
    void queued.catch(() => live.options.log.warn("QQ Bot could not record the incoming reply anchor"));
  }
  ownsTarget(live, target) {
    return target.chatType === "dm" && target.chatId === live.owner && target.accountId === live.accountId;
  }
  anchorFor(live, target, message) {
    const ref = message.replyTo;
    if (!ref || !this.ownsTarget(live, target) || !this.ownsTarget(live, ref)) return;
    const anchor = live.anchors.get(ref.messageId);
    return anchor && !anchor.closed && this.isCurrentAt(anchor.at) ? anchor : void 0;
  }
  isCurrentAt(at) {
    const now = this.now();
    return at > now - REPLY_WINDOW_MS && at <= now + 5e3;
  }
  inOrder(operation) {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => void 0);
    return next;
  }
  pruned(anchors) {
    return new Map([...anchors].filter(([, anchor]) => this.isCurrentAt(anchor.at)).slice(-MAX_RECENT_MESSAGES));
  }
  async loadAnchors(port, accountId) {
    const data = await port?.get();
    return this.pruned(new Map(
      data && typeof data === "object" && !Array.isArray(data) && data.accountId === accountId && Array.isArray(data.anchors) ? data.anchors.filter(isAnchor).map((anchor) => [anchor.id, anchor]) : []
    ));
  }
  async persist(live, anchors = live.anchors) {
    await live.options.checkpoint?.set({ accountId: live.accountId, anchors: [...anchors.values()] });
  }
  async closeAnchor(live, anchor) {
    const current = live.anchors.get(anchor.id) ?? anchor;
    const proposed = new Map(live.anchors).set(anchor.id, { ...current, closed: true });
    await this.persist(live, proposed);
    live.anchors = proposed;
  }
};

// src/channel.json
var channel_default = { id: "qqbot", displayName: "QQ Bot", displayNames: { en: "QQ Bot", "zh-CN": "QQ \u673A\u5668\u4EBA" }, version: "0.1.3", auth: { modes: ["qr"], default: "qr", sessionBinding: true, credentialKeys: ["appId", "appSecret", "ownerOpenid", "firstMessageId", "firstMessageAt", "firstMessageDigest"] }, connection: { modes: ["websocket"], default: "websocket" }, capabilities: { edit: false, card: false, thread: false, attachment: false, reactions: false, typing: false, voice: false }, credentials: { required: ["appId", "appSecret", "ownerOpenid"], optional: ["firstMessageId", "firstMessageAt", "firstMessageDigest"], exposes: [] }, limits: { textChars: 1500, cardBytes: 1, editWindowMs: 0, rate: { perChatPerMin: 20, perAccountPerSec: 10 } }, events: { supported: ["message"] }, icon: "data:image/png;base64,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" };

// src/pairing.ts
var GATEWAY_START_TIMEOUT_MS = 3e4;
function beginPairing(signal, deps = {}) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const gateway = deps.gateway ?? new TencentGateway();
  const now = deps.now ?? Date.now;
  let current;
  let waiting;
  let phase = "qr";
  let deadline = 0;
  const push = (next) => {
    current = next;
    if (waiting) {
      const take = waiting;
      waiting = void 0;
      take(next);
    }
  };
  const finish = (step) => {
    if (phase === "finished") return;
    phase = "finished";
    push(step);
  };
  const stopQr = (deps.startQr ?? startTencentQr)({
    signal: controller.signal,
    onQr(qrPayload) {
      if (phase !== "qr") return;
      deadline = now() + 5 * 60 * 1e3;
      phase = "authorize";
      push({ state: "qr", qrPayload, expiresAt: new Date(deadline).toISOString() });
    },
    onSuccess(claims) {
      if (phase !== "authorize") return;
      if (now() >= deadline) {
        finish({ state: "expired", message: "QQ \u626B\u7801\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u7ED1\u5B9A\u3002" });
        return;
      }
      phase = "message";
      const authorizedAt = now();
      push({ state: "scanned", hint: "QQ \u5DF2\u5B8C\u6210\u6388\u6743\uFF0C\u6B63\u5728\u8FDE\u63A5\u673A\u5668\u4EBA\u7F51\u5173\u2026" });
      queueMicrotask(() => void waitForMessage(claims, authorizedAt));
    },
    onExpired() {
      if (phase !== "message") finish({ state: "expired", message: "QQ \u626B\u7801\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u7ED1\u5B9A\u3002" });
    },
    onFailure({ code }) {
      if (phase === "message") return;
      const message = code === "connector-unavailable" ? "AGH \u8FD0\u884C\u73AF\u5883\u672A\u627E\u5230\u817E\u8BAF QQ Bot \u626B\u7801\u7EC4\u4EF6 1.2.0\uFF0C\u8BF7\u6309\u63D2\u4EF6\u8BF4\u660E\u5B89\u88C5\u540E\u91CD\u8BD5\u3002" : code === "owner-unverified" ? "\u817E\u8BAF\u672A\u8FD4\u56DE\u626B\u7801\u7528\u6237\u7684\u8EAB\u4EFD\uFF0C\u8BF7\u5728\u624B\u673A QQ \u91CD\u65B0\u6388\u6743\u3002" : "QQ \u626B\u7801\u6388\u6743\u5931\u8D25\uFF0C\u8BF7\u91CD\u65B0\u7ED1\u5B9A\u3002";
      finish({ state: "failed", code, message });
    }
  });
  let stopping;
  const cancel = () => {
    signal.removeEventListener("abort", abort);
    controller.abort();
    stopQr();
    return stopping ??= gateway.stop();
  };
  const abort = () => {
    finish({ state: "expired", message: "QQ \u7ED1\u5B9A\u5DF2\u7ED3\u675F\u3002" });
    void cancel();
  };
  signal.addEventListener("abort", abort, { once: true });
  const waitForMessage = async (claims, authorizedAt) => {
    const received = Promise.withResolvers();
    const waitSignal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(0, deadline - now()))
    ]);
    const startup = new AbortController();
    const startupTimer = setTimeout(() => startup.abort(), GATEWAY_START_TIMEOUT_MS);
    let lastGatewayCode;
    const timeout = () => received.resolve(void 0);
    waitSignal.addEventListener("abort", timeout, { once: true });
    try {
      await gateway.start({
        credentials: claims,
        signal: AbortSignal.any([waitSignal, startup.signal]),
        onState: ({ status, code }) => {
          if (code) lastGatewayCode = code;
          if (status === "auth-expired" || status === "disconnected") received.resolve(void 0);
        },
        onMessage(message2) {
          const sentAt = Date.parse(message2.timestamp);
          if (message2.userOpenid === claims.userOpenid && message2.text.trim() && sentAt >= authorizedAt - 5e3 && sentAt <= now() + 5e3) received.resolve(message2);
        }
      });
      clearTimeout(startupTimer);
      if (!waitSignal.aborted && phase !== "finished")
        push({ state: "scanned", hint: "\u8BF7\u5728\u624B\u673A QQ \u7ED9\u521A\u6388\u6743\u7684\u673A\u5668\u4EBA\u53D1\u4E00\u6761\u666E\u901A\u79C1\u804A\u3002" });
      const message = await received.promise;
      if (!message) return finish({ state: "expired", message: "\u672A\u6536\u5230\u8BE5\u6388\u6743 QQ \u8D26\u53F7\u7684\u79C1\u804A\uFF0C\u8BF7\u91CD\u65B0\u7ED1\u5B9A\u3002" });
      await gateway.stop();
      const text = message.text.trim();
      finish({
        state: "completed",
        credentials: {
          appId: claims.appId,
          appSecret: claims.appSecret,
          ownerOpenid: claims.userOpenid,
          firstMessageId: message.messageId,
          firstMessageAt: message.timestamp,
          firstMessageDigest: digest(text)
        },
        accountMeta: { accountId: accountKey(claims.appId, claims.userOpenid), displayName: "QQ Bot" },
        firstMessage: {
          messageId: message.messageId,
          chatId: claims.userOpenid,
          userId: claims.userOpenid,
          content: [{ type: "text", text }]
        }
      });
    } catch {
      if (waitSignal.aborted) {
        finish({ state: "expired", message: "QQ \u7ED1\u5B9A\u5DF2\u7ED3\u675F\uFF0C\u8BF7\u91CD\u65B0\u7ED1\u5B9A\u3002" });
      } else {
        deps.log?.warn(`QQ Bot gateway did not become ready: ${lastGatewayCode ?? "no-ready"}`);
        finish(startup.signal.aborted ? { state: "failed", code: "gateway-timeout", message: "QQ \u5DF2\u5B8C\u6210\u6388\u6743\uFF0C\u4F46\u673A\u5668\u4EBA\u7F51\u5173\u8FDE\u63A5\u8D85\u65F6\u3002\u8BF7\u68C0\u67E5\u7F51\u7EDC\u540E\u91CD\u8BD5\u3002" } : { state: "failed", code: "gateway-unavailable", message: "QQ \u5DF2\u5B8C\u6210\u6388\u6743\uFF0C\u4F46\u673A\u5668\u4EBA\u7F51\u5173\u8FDE\u63A5\u5931\u8D25\u3002\u8BF7\u68C0\u67E5\u673A\u5668\u4EBA\u7684\u63A5\u5165\u6743\u9650\u540E\u91CD\u8BD5\u3002" });
      }
    } finally {
      clearTimeout(startupTimer);
      waitSignal.removeEventListener("abort", timeout);
      await gateway.stop();
    }
  };
  return {
    async next(nextSignal) {
      nextSignal.throwIfAborted();
      const onAbort = () => {
        finish({ state: "expired" });
        void cancel();
      };
      nextSignal.addEventListener("abort", onAbort, { once: true });
      try {
        const step = current ?? await new Promise((resolve2) => {
          waiting = resolve2;
        });
        if (step.state === "completed" || step.state === "failed" || step.state === "expired") await cancel();
        return step;
      } finally {
        nextSignal.removeEventListener("abort", onAbort);
      }
    },
    async cancel() {
      abort();
      await cancel();
    }
  };
}

// src/index.ts
var qqbotProvider = {
  id: channel_default.id,
  version: channel_default.version,
  manifest: channel_default,
  async startAuth(input) {
    if (input.mode !== "qr") throw new Error("QQ Bot requires QR authorization");
    return beginPairing(input.signal, { log: input.log });
  },
  credentialAccountKey({ appId }) {
    return appId || void 0;
  },
  create() {
    return new QQBotAdapter(qqbotProvider.manifest);
  }
};
var main = {
  inject: ["profileRuntime", "services", "providers"],
  apply(ctx, config = {}) {
    if (!ctx.profileRuntime.registerChannel) throw new Error("QQ Bot requires the AGH channel bridge");
    ctx.profileRuntime.registerChannel(qqbotProvider, { instances: config.instances ?? [] });
  }
};
export {
  main,
  qqbotProvider
};
