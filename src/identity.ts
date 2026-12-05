import { createHash } from 'node:crypto'

export const REPLY_WINDOW_MS = 60 * 60 * 1000

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function accountKey(appId: string, ownerOpenid: string): string {
  return `qq-${digest(JSON.stringify([appId, ownerOpenid])).slice(0, 48)}`
}

export function routeId(ownerOpenid: string): string {
  return digest(ownerOpenid).slice(0, 48)
}

export function sourceCommandId(sessionKey: string, messageId: string): string {
  return `channel:${digest(`${sessionKey}\n${messageId}`)}`
}
