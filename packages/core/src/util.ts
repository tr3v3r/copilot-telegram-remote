import { randomBytes, timingSafeEqual } from 'node:crypto'
import { basename } from 'node:path'

export function newId(bytes = 9): string {
  return randomBytes(bytes).toString('base64url')
}

export function generateSecret(): string {
  return randomBytes(32).toString('hex')
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

export function truncate(text: string | null | undefined, max: number): string {
  if (!text) return ''
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function repoNameFromPath(path: string | null | undefined): string | null {
  return path ? basename(path) : null
}

/** Simple token bucket keyed by an arbitrary string (user ID, IP, ...). */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; updatedAt: number }>()

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
  ) {}

  take(key: string, cost = 1): boolean {
    const now = Date.now()
    const b = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now }
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.updatedAt) / 1000) * this.refillPerSec)
    b.updatedAt = now
    if (b.tokens < cost) {
      this.buckets.set(key, b)
      return false
    }
    b.tokens -= cost
    this.buckets.set(key, b)
    return true
  }
}

const DEFAULT_DANGEROUS_PATTERNS = [
  String.raw`\brm\s+-[a-zA-Z]*[rf]`,
  String.raw`\bsudo\b`,
  String.raw`\bgit\s+push\b.*(--force|-f\b)`,
  String.raw`\bgit\s+reset\s+--hard`,
  String.raw`\bgit\s+clean\s+-[a-zA-Z]*f`,
  String.raw`\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh`,
  String.raw`\bchmod\s+-R\b`,
  String.raw`\bchown\b`,
  String.raw`\bmkfs\b|\bdd\s+if=`,
  String.raw`\bdrop\s+(table|database)\b`,
  String.raw`\bkill(all)?\s+-9\b`,
  String.raw`\b(npm|yarn|pnpm)\s+publish\b`,
  String.raw`\blaunchctl\b|\bdiskutil\b|\bcsrutil\b`,
  String.raw`>\s*/dev/sd|>\s*~?/?\.(zshrc|bashrc|profile)`,
]

export function buildDangerMatcher(extra: string[]): (text: string) => boolean {
  const regexes = [...DEFAULT_DANGEROUS_PATTERNS, ...extra].map((p) => new RegExp(p, 'i'))
  return (text) => regexes.some((r) => r.test(text))
}
