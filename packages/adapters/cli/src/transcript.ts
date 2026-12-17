import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TAIL_BYTES = 512 * 1024

interface TranscriptEvent {
  type?: string
  timestamp?: string
  data?: { content?: unknown; parentToolCallId?: unknown }
}

function readTailLines(transcriptPath: unknown): { lines: string[]; mtimeMs: number } | null {
  if (typeof transcriptPath !== 'string' || !transcriptPath.endsWith('.jsonl') || !existsSync(transcriptPath)) return null
  let fd: number | null = null
  try {
    fd = openSync(transcriptPath, 'r')
    const stat = fstatSync(fd)
    const start = Math.max(0, stat.size - TAIL_BYTES)
    const buf = Buffer.alloc(stat.size - start)
    readSync(fd, buf, 0, buf.length, start)
    return { lines: buf.toString('utf8').split('\n'), mtimeMs: stat.mtimeMs }
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function parse(line: string | undefined): TranscriptEvent | null {
  if (!line) return null
  try {
    return JSON.parse(line) as TranscriptEvent
  } catch {
    return null // partial first line of the tail window
  }
}

/** Default location of a Copilot session transcript (shared by Copilot CLI and the VS Code Copilot runtime). */
export function transcriptPathFor(sessionId: string): string {
  return join(process.env.COPILOT_HOME ?? join(homedir(), '.copilot'), 'session-state', sessionId, 'events.jsonl')
}

/** Reads the last top-level assistant message from a Copilot `events.jsonl` transcript. */
export function readLastAssistantMessage(transcriptPath: unknown): string | null {
  const tail = readTailLines(transcriptPath)
  if (!tail) return null
  for (let i = tail.lines.length - 1; i >= 0; i--) {
    const line = tail.lines[i]
    if (!line || !line.includes('"assistant.message"')) continue
    const evt = parse(line)
    if (evt?.type !== 'assistant.message' || evt.data?.parentToolCallId) continue
    const content = evt.data?.content
    if (typeof content === 'string' && content.trim()) return content.trim()
  }
  return null
}

/**
 * running  – a turn or tool is in progress
 * idle     – the last turn ended normally and nothing started since
 * aborted  – the last turn was cancelled by the user (no agentStop hook fires for this)
 * shutdown – the session was closed by its host
 */
export type TranscriptPhase = 'running' | 'idle' | 'aborted' | 'shutdown'

const PHASE_EVENTS = new Set(['assistant.turn_start', 'assistant.turn_end', 'tool.execution_start', 'user.message', 'session.resume', 'session.shutdown', 'abort'])

/** Derives the session's lifecycle phase from the tail of its transcript; null when unknown. */
export function readTranscriptPhase(transcriptPath: unknown): { phase: TranscriptPhase; at: number } | null {
  const tail = readTailLines(transcriptPath)
  if (!tail) return null
  let phase: TranscriptPhase | null = null
  let at = tail.mtimeMs
  for (let i = tail.lines.length - 1; i >= 0; i--) {
    const evt = parse(tail.lines[i])
    // Subagent turns carry parentToolCallId and say nothing about the main session.
    if (!evt?.type || !PHASE_EVENTS.has(evt.type) || evt.data?.parentToolCallId) continue
    if (phase === null) {
      const ts = evt.timestamp ? Date.parse(evt.timestamp) : NaN
      if (Number.isFinite(ts)) at = ts
      if (evt.type === 'session.shutdown') return { phase: 'shutdown', at }
      if (evt.type !== 'assistant.turn_end') return { phase: 'running', at }
      phase = 'idle'
      continue
    }
    // Walking back through the turn that just ended: an abort inside it means the user stopped it.
    if (evt.type === 'abort') return { phase: 'aborted', at }
    if (evt.type === 'assistant.turn_start' || evt.type === 'user.message' || evt.type === 'session.resume') break
  }
  return phase ? { phase, at } : null
}
