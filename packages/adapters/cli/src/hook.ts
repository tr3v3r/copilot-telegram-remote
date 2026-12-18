#!/usr/bin/env node
/**
 * Copilot hook bridge. Copilot CLI and the VS Code Copilot harness spawn this for every
 * registered hook event, passing the event JSON on stdin. It forwards the event to the
 * local server and prints the server's decision on stdout.
 *
 * Fail-safe by design: any error prints `{}` and exits 0, so Copilot falls back to its
 * normal behaviour (a crashing preToolUse hook would otherwise DENY the tool call).
 * Only Node built-ins are used to keep start-up fast.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

const event = process.argv[2] ?? ''
let finished = false

function finish(output: unknown): void {
  if (finished) return
  finished = true
  process.stdout.write(JSON.stringify(output ?? {}), () => process.exit(0))
}

function readEnv(): Record<string, string> {
  const home = process.env.CTR_HOME ?? join(homedir(), 'Library', 'Application Support', 'copilot-telegram-remote')
  const file = join(home, '.env')
  const env: Record<string, string> = {}
  if (!existsSync(file)) return env
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (!m || !m[1]) continue
    env[m[1]] = (m[2] ?? '').replace(/^(['"])(.*)\1$/, '$2')
  }
  return env
}

function trim(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 4000 ? `${value.slice(0, 4000)}…[truncated]` : value
  if (depth > 6) return '[depth limit]'
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => trim(v, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v, depth + 1)]))
  }
  return value
}

const VSCODE_RE = /Visual Studio Code|Code Helper|Code - Insiders|VSCodium/i
const COPILOT_RE = /@github\/copilot|\/copilot(-runtime)?(\s|$)|copilot-sdk-darwin/i

/** Walks the process tree to find the Copilot host process and whether it lives inside VS Code. */
function detectSurface(): { surface: 'cli' | 'vscode' | 'unknown'; agentPid: number | null } {
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 2000, maxBuffer: 8 * 1024 * 1024 })
    const procs = new Map<number, { ppid: number; args: string }>()
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), args: m[3] ?? '' })
    }
    let pid = process.ppid
    for (let i = 0; i < 10 && pid > 1; i++) {
      const p = procs.get(pid)
      if (!p) break
      if (COPILOT_RE.test(p.args)) return { surface: VSCODE_RE.test(p.args) ? 'vscode' : 'cli', agentPid: pid }
      if (VSCODE_RE.test(p.args)) return { surface: 'vscode', agentPid: pid }
      pid = p.ppid
    }
  } catch {
    // ps unavailable or timed out: fall through
  }
  return { surface: 'unknown', agentPid: null }
}

function post(host: string, port: number, path: string, secret: string, body: unknown, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body))
    const req = request(
      {
        host,
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': data.length, authorization: `Bearer ${secret}` },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`))
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (e) {
            reject(e)
          }
        })
      },
    )
    if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(data)
  })
}

async function main(): Promise<void> {
  const raw = readFileSync(0, 'utf8')
  const env = readEnv()
  const secret = process.env.CTR_SHARED_SECRET ?? env.CTR_SHARED_SECRET
  if (!secret || !event) return finish({})
  const host = env.CTR_HOST ?? '127.0.0.1'
  const port = Number(env.CTR_PORT ?? 7391)

  let payload: Record<string, unknown> = {}
  try {
    payload = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    return finish({})
  }
  const { surface, agentPid } = detectSurface()
  // No client-side timeout: the server enforces its own limits below the hook's timeoutSec.
  const res = (await post(host, port, '/v1/hook', secret, { event, surface, agentPid, launchId: process.env.CTR_LAUNCH_ID || null, payload: trim(payload) }, 0)) as {
    output?: unknown
    ackId?: string
  }
  const output = res.output ?? {}
  if (!res.ackId) return finish(output)
  // Print the decision first, then confirm hand-off so the server can report delivery truthfully.
  finished = true
  process.stdout.write(JSON.stringify(output), () => {
    post(host, port, '/v1/hook/ack', secret, { ackId: res.ackId }, 3000)
      .catch(() => undefined)
      .finally(() => process.exit(0))
  })
}

process.on('uncaughtException', () => finish({}))
process.on('unhandledRejection', () => finish({}))
main().catch(() => finish({}))
