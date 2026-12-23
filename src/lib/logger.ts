import { createHmac, randomBytes } from 'node:crypto'

/**
 * Minimal structured JSON logger. Keep log entries free of PII and secrets.
 *
 * `event` is the stable name to search and chart by. Railway displays and text-searches
 * `message`, so every line has one: the event name, unless the caller passes its own.
 *
 * A live room's code is what lets someone in, so `roomId` is cut to its first characters
 * everywhere, here, in one place, and `roomHash` is added beside it. The cut code is for
 * reading; several rooms can share it, so count and follow rooms by `roomHash`.
 */
type Level = 'info' | 'warn' | 'error'

/** `ts`, `level` and `event` are the logger's own: passing one would overwrite it. */
export type LogMeta = Record<string, unknown> & { ts?: never; level?: never; event?: never }

let hashKey: string | Buffer | null = null

/**
 * A room's stand-in for the logs. Keyed, because a code is six characters: a plain hash of
 * one is undone by trying them all.
 *
 * The key is `REDIS_URL`, which holds the Redis password and is shared by exactly the
 * instances that share rooms, so they agree on a room's hash. Without Redis, rooms live and
 * die with this process and so can the key. Read on first use: `config/env.ts` imports this
 * module, so importing `env` here would be a cycle.
 */
function hashRoomId(roomId: string): string {
  hashKey ??= process.env.REDIS_URL?.trim() || randomBytes(32)
  return createHmac('sha256', hashKey).update(`room-log:${roomId}`).digest('hex').slice(0, 16)
}

function maskRoomId(meta?: LogMeta): LogMeta | undefined {
  if (typeof meta?.roomId !== 'string') return meta
  return { ...meta, roomId: `${meta.roomId.slice(0, 3)}***`, roomHash: hashRoomId(meta.roomId) }
}

function emit(level: Level, event: string, meta?: LogMeta): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    message: event,
    ...maskRoomId(meta),
  })
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

export const logger = {
  info: (event: string, meta?: LogMeta) => emit('info', event, meta),
  warn: (event: string, meta?: LogMeta) => emit('warn', event, meta),
  error: (event: string, meta?: LogMeta) => emit('error', event, meta),
}
