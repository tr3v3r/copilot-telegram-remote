import pino, { type Logger } from 'pino'

const secrets = new Set<string>()

/** Registers a value that must never appear in logs (bot token, shared secret, GitHub token). */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 8) secrets.add(value)
}

export function scrub(text: string): string {
  let out = text
  for (const s of secrets) out = out.split(s).join('[REDACTED]')
  return out.replace(/bot\d+:[A-Za-z0-9_-]{30,}/g, 'bot[REDACTED]')
}

function scrubValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value)
  if (value instanceof Error) {
    const e = new Error(scrub(value.message))
    e.name = value.name
    e.stack = value.stack ? scrub(value.stack) : undefined
    return e
  }
  if (depth < 3 && value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubValue(v, depth + 1)]))
  }
  return value
}

export function createLogger(level: string = process.env.LOG_LEVEL ?? 'info', name = 'ctr'): Logger {
  return pino({
    name,
    level,
    redact: {
      paths: ['authorization', '*.authorization', 'headers.authorization', 'token', '*.token', 'secret', '*.secret'],
      censor: '[REDACTED]',
    },
    hooks: {
      logMethod(args, method) {
        method.apply(this, args.map((a) => scrubValue(a)) as Parameters<typeof method>)
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  })
}

export type { Logger }
