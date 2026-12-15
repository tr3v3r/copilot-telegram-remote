import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { z } from 'zod'
import {
  commandResultSchema,
  heartbeatSchema,
  hookAckSchema,
  hookRequestSchema,
  modeRequestSchema,
  RateLimiter,
  safeEqual,
  type AppConfig,
  type Logger,
} from '@ctr/core'
import type { HookHandler } from '@ctr/adapter-cli'
import type { VscodeBridge } from '@ctr/adapter-vscode'
import type { SessionRegistry } from '@ctr/session-registry'
import type { Controller } from './controller.js'

const MAX_BODY = 1024 * 1024

export interface HttpDeps {
  config: AppConfig
  logger: Logger
  registry: SessionRegistry
  hooks: HookHandler
  vscode: VscodeBridge
  controller: Controller
  sendTestNotification: () => Promise<number>
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Payload too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(new HttpError(400, 'Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value)
  if (!r.success) throw new HttpError(400, `Invalid request: ${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`)
  return r.data
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(data)
}

export function createHttpServer(d: HttpDeps): Server {
  const log = d.logger.child({ component: 'http' })
  const limiter = new RateLimiter(600, 20)
  const allowedHosts = new Set([`127.0.0.1:${d.config.CTR_PORT}`, `localhost:${d.config.CTR_PORT}`, `[::1]:${d.config.CTR_PORT}`, `${d.config.CTR_HOST}:${d.config.CTR_PORT}`])

  const authorize = (req: IncomingMessage) => {
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!token || !safeEqual(token, d.config.CTR_SHARED_SECRET)) throw new HttpError(401, 'Unauthorized')
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const disconnected = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) disconnected.abort()
    })
    try {
      // DNS-rebinding guard: only loopback Host headers are accepted.
      if (!allowedHosts.has(req.headers.host ?? '')) throw new HttpError(421, 'Misdirected request')
      if (!limiter.take(req.socket.remoteAddress ?? 'unknown')) throw new HttpError(429, 'Too many requests')

      if (req.method === 'GET' && url.pathname === '/health') {
        const h = d.controller.health()
        return send(res, 200, { ok: true, telegram: h.telegram, uptimeSec: h.uptimeSec })
      }

      authorize(req)

      if (req.method === 'POST' && url.pathname === '/v1/hook') {
        const body = parse(hookRequestSchema, await readBody(req))
        const result = await d.hooks.handle(body, disconnected.signal)
        if (disconnected.signal.aborted) {
          if (result.ackId) d.hooks.abandon(result.ackId)
          return
        }
        return send(res, 200, result)
      }
      if (req.method === 'POST' && url.pathname === '/v1/hook/ack') {
        const { ackId } = parse(hookAckSchema, await readBody(req))
        return send(res, 200, { ok: d.hooks.ack(ackId) })
      }
      if (req.method === 'GET' && url.pathname === '/v1/status') {
        return send(res, 200, {
          health: d.controller.health(),
          sessions: d.registry.listSessions({ activeOnly: true, limit: 100 }).map((s) => ({
            ref: s.ref,
            id: s.id,
            agentType: s.agentType,
            repoName: s.repoName,
            status: s.status,
            lastActivityAt: s.lastActivityAt,
          })),
          pendingInteractions: d.registry.pendingInteractions().length,
        })
      }
      if (req.method === 'POST' && url.pathname === '/v1/mode') {
        const { mode, source } = parse(modeRequestSchema, await readBody(req))
        d.controller.setRemoteMode(mode, source)
        return send(res, 200, { remoteMode: d.controller.getRemoteMode() })
      }
      if (req.method === 'POST' && url.pathname === '/v1/notify/test') {
        const sent = await d.sendTestNotification()
        return send(res, 200, { sent })
      }
      if (req.method === 'POST' && url.pathname === '/v1/extension/heartbeat') {
        const hb = parse(heartbeatSchema, await readBody(req))
        const r = d.vscode.heartbeat(hb)
        return send(res, 200, { ...r, pendingInteractions: d.registry.pendingInteractions().length })
      }
      if (req.method === 'GET' && url.pathname === '/v1/extension/commands') {
        const instanceId = url.searchParams.get('instanceId') ?? ''
        if (!instanceId || instanceId.length > 100) throw new HttpError(400, 'instanceId required')
        const commands = await d.vscode.poll(instanceId, disconnected.signal)
        return send(res, 200, { commands })
      }
      if (req.method === 'POST' && url.pathname === '/v1/extension/command-result') {
        const r = parse(commandResultSchema, await readBody(req))
        return send(res, 200, { ok: d.vscode.result(r.id, r.ok, r.message) })
      }
      throw new HttpError(404, 'Not found')
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      if (status >= 500) log.error({ err, path: url.pathname }, 'request failed')
      else if (status === 401) log.warn({ path: url.pathname, remote: req.socket.remoteAddress }, 'unauthorized request')
      send(res, status, { error: err instanceof HttpError ? err.message : 'Internal error' })
    }
  })

  // Hook requests may legitimately stay open for many minutes while waiting for Telegram.
  server.requestTimeout = 0
  server.headersTimeout = 30_000
  server.keepAliveTimeout = 5_000
  return server
}
