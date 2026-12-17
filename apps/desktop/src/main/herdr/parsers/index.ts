import { parseAgyTranscript } from './agy.ts'
import { parseClaudeTranscript } from './claude.ts'
import { parseCodexTranscript } from './codex.ts'
import { parsePiTranscript } from './pi.ts'
import type {
  EngineParseResult,
  IndexedLine,
  TranscriptEngine,
} from './types.ts'

export function toIndexedLines(text: string, firstLine = 1): IndexedLine[] {
  if (!text) return []
  const raw = text.split('\n')
  if (raw.at(-1) === '') raw.pop()
  return raw.map((line, index) => ({
    lineNumber: firstLine + index,
    text: line.endsWith('\r') ? line.slice(0, -1) : line,
  }))
}

export function parseTranscript(
  engine: TranscriptEngine,
  lines: readonly IndexedLine[],
  sessionId: string,
): EngineParseResult {
  switch (engine) {
    case 'claude':
      return parseClaudeTranscript(lines, sessionId)
    case 'agy':
      return parseAgyTranscript(lines, sessionId)
    case 'pi':
      return parsePiTranscript(lines, sessionId)
    case 'codex':
      return parseCodexTranscript(lines, sessionId)
  }
}
