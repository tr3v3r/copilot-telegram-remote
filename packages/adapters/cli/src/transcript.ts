import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'

const TAIL_BYTES = 512 * 1024

/** Reads the last top-level assistant message from a Copilot `events.jsonl` transcript. */
export function readLastAssistantMessage(transcriptPath: unknown): string | null {
  if (typeof transcriptPath !== 'string' || !transcriptPath.endsWith('.jsonl') || !existsSync(transcriptPath)) return null
  let fd: number | null = null
  try {
    fd = openSync(transcriptPath, 'r')
    const size = fstatSync(fd).size
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line || !line.includes('"assistant.message"')) continue
      try {
        const evt = JSON.parse(line) as { type?: string; data?: { content?: unknown; parentToolCallId?: unknown } }
        if (evt.type !== 'assistant.message' || evt.data?.parentToolCallId) continue
        const content = evt.data?.content
        if (typeof content === 'string' && content.trim()) return content.trim()
      } catch {
        // partial first line of the tail window
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}
