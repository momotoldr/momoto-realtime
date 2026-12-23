import { randomUUID } from 'node:crypto'

import type { Request, RequestHandler } from 'express'

import { logger } from '../../lib/logger.js'

const REQUEST_ID = /^[\w-]{1,64}$/

/**
 * The route's pattern (`/rooms/:id`), never the address that was asked for: that holds a
 * live room's code, and would make every request its own chart series.
 *
 * Rebuilt from the address rather than read off `req.baseUrl`, which Express has already
 * reset by the time an error reaches `errorHandler`. A refusal before any route matched is
 * `/rooms/*` when a router's own guard made it, and `unrouted` otherwise (404s, bad JSON).
 */
export function routePattern(req: Request): string {
  const path: unknown = (req.route as { path?: unknown } | undefined)?.path
  if (typeof path === 'string') {
    const own = path.split('/').filter(Boolean)
    const asked = (req.originalUrl.split('?')[0] ?? '').split('/').filter(Boolean)
    const mount = asked.slice(0, asked.length - own.length).map((part) => part.toLowerCase())
    return `/${[...mount, ...own].join('/')}`
  }
  return req.baseUrl ? `${req.baseUrl.toLowerCase()}/*` : 'unrouted'
}

/**
 * One `http.request` line per request: what the API error and latency charts are built on.
 *
 * Always `info`, whatever the status. A 500 already has its own `error` line with the
 * stack (`http.unhandled_error`, same `requestId`), and a second one would count every
 * failure twice. Find failures by `status` instead.
 *
 * No address, body or query string: only what the charts need.
 */
export const requestLog: RequestHandler = (req, res, next) => {
  const startedAt = performance.now()
  // Railway's id for this request, so a line here can be matched to its HTTP log.
  const given = req.get('x-railway-request-id')
  const requestId = given && REQUEST_ID.test(given) ? given : randomUUID()
  req.requestId = requestId

  let code: string | undefined
  const json = res.json.bind(res)
  res.json = (body?: unknown) => {
    const error = (body as { error?: unknown } | null | undefined)?.error
    if (typeof error === 'string') code = error
    return json(body)
  }

  // `close` rather than `finish`: it also fires when the visitor leaves mid-request.
  res.once('close', () => {
    const route = routePattern(req)
    // Left before an answer: there is no status, and Express's default 200 would be a lie.
    const status = res.headersSent ? res.statusCode : undefined
    logger.info('http.request', {
      message: `${req.method} ${route} ${status ?? 'aborted'}`,
      requestId,
      method: req.method,
      route,
      status,
      code,
      durationMs: Math.round(performance.now() - startedAt),
      aborted: res.writableFinished ? undefined : true,
    })
  })
  next()
}
