import { getHerdrEngineAdapter } from '../adapters/registry.ts'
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
  const parser = getHerdrEngineAdapter(engine)?.parseTranscript
  if (!parser) {
    throw new Error(`Unsupported transcript engine: ${engine}`)
  }
  return parser(lines, sessionId)
}
