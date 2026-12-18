import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

export function ctrHome(): string {
  return (
    process.env.CTR_HOME ??
    join(homedir(), 'Library', 'Application Support', 'copilot-telegram-remote')
  )
}

export function envFilePath(): string {
  return join(ctrHome(), '.env')
}

/** Loads $CTR_HOME/.env without overriding variables already present in the environment. */
export function loadEnvFile(path = envFilePath()): boolean {
  if (!existsSync(path)) return false
  process.loadEnvFile(path)
  return true
}

const csvNumbers = z
  .string()
  .min(1, 'must contain at least one Telegram user ID')
  .transform((value, ctx) => {
    const ids = value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map(Number)
    if (ids.length === 0 || ids.some((n) => !Number.isSafeInteger(n) || n <= 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'must be a comma-separated list of numeric Telegram user IDs' })
      return z.NEVER
    }
    return ids
  })

const csvStrings = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )

const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes')

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

export const configSchema = z
  .object({
    TELEGRAM_BOT_TOKEN: z
      .string({ required_error: 'is required (run `npm run setup`)' })
      .regex(/^\d+:[A-Za-z0-9_-]{30,}$/, 'does not look like a Telegram bot token'),
    TELEGRAM_ALLOWED_USER_IDS: csvNumbers,
    TELEGRAM_API_ROOT: z.string().url().optional(),
    CTR_SHARED_SECRET: z
      .string({ required_error: 'is required (run `npm run setup`)' })
      .min(32, 'must be at least 32 characters'),
    CTR_HOST: z.string().default('127.0.0.1'),
    CTR_PORT: z.coerce.number().int().min(1024).max(65535).default(7391),
    CTR_ALLOW_NON_LOOPBACK: bool.default('false'),
    REMOTE_MODE_DEFAULT: z.enum(['present', 'away']).default('present'),
    AWAY_ALLOW_ALL: bool.default('false'),
    APPROVAL_TIMEOUT_SEC: z.coerce.number().int().min(30).max(3600).default(600),
    QUESTION_TIMEOUT_SEC: z.coerce.number().int().min(30).max(3600).default(600),
    IDLE_HOLD_SEC: z.coerce.number().int().min(0).max(3600).default(900),
    PROGRESS_NOTIFICATIONS: z.enum(['off', 'edit', 'message', 'draft']).default('draft'),
    PROGRESS_MIN_INTERVAL_SEC: z.coerce.number().int().min(5).max(3600).default(20),
    NOTIFY_WHEN_PRESENT: bool.default('true'),
    TELEGRAM_TOPICS: z.enum(['auto', 'off']).default('auto'),
    TELEGRAM_DASHBOARD: z.enum(['widget', 'text', 'off']).default('widget'),
    QUICK_REPLIES: z
      .string()
      .default('Continue|Run the tests and fix any failures|Summarize what you changed')
      .transform((v) =>
        v
          .split('|')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 6),
      ),
    PERMISSION_PASSTHROUGH_TOOLS: csvStrings,
    DANGEROUS_COMMAND_PATTERNS: csvStrings,
    VSCODE_HEARTBEAT_TIMEOUT_SEC: z.coerce.number().int().min(15).max(3600).default(90),
    GITHUB_TOKEN: z.string().optional(),
    CLOUD_POLL_SEC: z.coerce.number().int().min(30).max(3600).default(90),
    KEEP_AWAKE: bool.default('false'),
    /** Lets Telegram start or resume headless Copilot CLI sessions in known project folders. */
    REMOTE_LAUNCH: bool.default('true'),
    /** Path to the `copilot` executable; found on PATH and in common install folders when unset. */
    COPILOT_BIN: z.string().optional(),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  })
  .superRefine((cfg, ctx) => {
    if (!LOOPBACK.has(cfg.CTR_HOST) && !cfg.CTR_ALLOW_NON_LOOPBACK) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CTR_HOST'],
        message: 'must be a loopback address (set CTR_ALLOW_NON_LOOPBACK=true to override; never expose this service publicly)',
      })
    }
  })

export type AppConfig = z.infer<typeof configSchema>

/** Every setting the service reads; kept out of the environment of processes it starts. */
export const CONFIG_KEYS: readonly string[] = Object.keys(configSchema.innerType().shape)

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`)
    this.name = 'ConfigError'
  }
}

export function parseConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v !== undefined && v !== ''),
  )
  const result = configSchema.safeParse(cleaned)
  if (!result.success) {
    throw new ConfigError(result.error.issues.map((i) => `${i.path.join('.') || 'config'} ${i.message}`))
  }
  return result.data
}

export function loadConfig(): AppConfig {
  loadEnvFile()
  return parseConfig()
}
