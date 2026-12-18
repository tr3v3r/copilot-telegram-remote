import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { HookHandler } from '@ctr/adapter-cli'
import { CloudPoller } from '@ctr/adapter-cloud'
import { VscodeBridge } from '@ctr/adapter-vscode'
import { ConfigError, createLogger, ctrHome, loadConfig, registerSecret, type AppConfig } from '@ctr/core'
import { SessionRegistry } from '@ctr/session-registry'
import { TelegramService } from '@ctr/telegram'
import { Controller } from './controller.js'
import { createHttpServer } from './http.js'
import { Launcher } from './launcher.js'

const EX_CONFIG = 78
const MAX_LOG_BYTES = 20 * 1024 * 1024

/** launchd appends stdout/stderr to these files; copy-truncate keeps them bounded without root-only newsyslog. */
function rotateLogs(): void {
  for (const name of ['service.log', 'service.err.log']) {
    const file = join(ctrHome(), 'logs', name)
    try {
      if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
        copyFileSync(file, `${file}.1`)
        truncateSync(file, 0)
      }
    } catch {
      // best effort
    }
  }
}

function load(): AppConfig {
  try {
    return loadConfig()
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`${err.message}\n\nOpen the Copilot Remote app (or run \`npm run setup\` in the project folder), then restart the service.`)
      process.exit(EX_CONFIG)
    }
    throw err
  }
}

async function main(): Promise<void> {
  const config = load()
  for (const secret of [config.TELEGRAM_BOT_TOKEN, config.CTR_SHARED_SECRET, config.GITHUB_TOKEN]) registerSecret(secret)
  const log = createLogger(config.LOG_LEVEL)
  log.info({ home: ctrHome(), host: config.CTR_HOST, port: config.CTR_PORT }, 'starting copilot-telegram-remote')

  const registry = new SessionRegistry(join(ctrHome(), 'data', 'sessions.db'))
  for (const i of registry.pendingInteractions()) {
    registry.updateInteraction(i.id, { state: 'expired', resolvedAt: Date.now(), deliveryNote: 'Service restarted; the agent fell back to its normal prompt.' })
  }
  for (const s of registry.listSessions({ activeOnly: true, limit: 500 })) {
    if (s.pendingInteractionId) registry.updateSession(s.id, { pendingInteractionId: null }, { silent: true })
  }

  let telegram: TelegramService | null = null
  let controller: Controller
  const hooks = new HookHandler({
    registry,
    config,
    logger: log,
    getRemoteMode: () => controller.getRemoteMode(),
    getAllowAll: () => controller.getAllowAll(),
  })
  const vscode = new VscodeBridge({
    logger: log,
    heartbeatTimeoutSec: config.VSCODE_HEARTBEAT_TIMEOUT_SEC,
    getRemoteMode: () => controller.getRemoteMode(),
    setRemoteMode: (mode, source) => controller.setRemoteMode(mode, source),
  })
  const cloud = config.GITHUB_TOKEN ? new CloudPoller({ token: config.GITHUB_TOKEN, registry, logger: log, intervalSec: config.CLOUD_POLL_SEC }) : null
  controller = new Controller({
    registry,
    hooks,
    vscode,
    cloud,
    launcher: new Launcher(registry, config, log),
    initialMode: config.REMOTE_MODE_DEFAULT,
    initialAllowAll: config.AWAY_ALLOW_ALL,
    telegramStatus: () => telegram?.status ?? 'connecting',
  })
  telegram = new TelegramService({ config, registry, controller, logger: log })
  controller.on('mode', (mode, source) => {
    log.info({ mode, source }, 'remote mode changed')
    telegram?.onModeChanged()
    if (source !== 'telegram') {
      void telegram?.broadcast(mode === 'away' ? `🏃 <b>Away mode</b> enabled (${source}).` : `💻 <b>Present mode</b> enabled (${source}).`, undefined, { silent: true })
    }
  })

  const server = createHttpServer({
    config,
    logger: log,
    registry,
    hooks,
    vscode,
    controller,
    sendTestNotification: () => telegram!.sendTest(),
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.CTR_PORT, config.CTR_HOST, () => resolve())
  })
  log.info(`listening on http://${config.CTR_HOST}:${config.CTR_PORT}`)

  const startTelegram = async (): Promise<void> => {
    try {
      await telegram!.start()
      await telegram!.broadcast(`🟢 <b>Copilot Remote is online</b>\nMode: <b>${controller.getRemoteMode()}</b> · /dashboard · /help`, undefined, { silent: true })
    } catch (err) {
      telegram!.status = 'error'
      log.error({ err }, 'telegram start failed; retrying in 30s')
      setTimeout(() => void startTelegram(), 30_000)
    }
  }
  void startTelegram()
  cloud?.start()

  const liveness = setInterval(() => hooks.checkLiveness(), 20_000)
  const prune = setInterval(() => {
    registry.prune()
    rotateLogs()
  }, 3_600_000)
  registry.prune()
  rotateLogs()

  let caffeinate: ChildProcess | null = null
  if (config.KEEP_AWAKE) {
    caffeinate = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })
    log.info('KEEP_AWAKE: preventing idle sleep while the service runs')
  }

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log.info({ signal }, 'shutting down')
    clearInterval(liveness)
    clearInterval(prune)
    cloud?.stop()
    // Held hooks resolve with "no decision", so Copilot falls back to its normal prompts.
    registry.cancelAllWaiters()
    vscode.shutdown()
    await new Promise((r) => setTimeout(r, 300))
    hooks.shutdown()
    server.closeAllConnections()
    server.close()
    await telegram?.stop()
    caffeinate?.kill()
    registry.close()
    log.info('bye')
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'))
}

main().catch((err) => {
  console.error('fatal:', err)
  process.exit(1)
})
