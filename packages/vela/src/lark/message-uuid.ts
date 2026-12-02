import { createHash } from 'node:crypto'

/** Builds a stable Lark request UUID across delivery retries. */
export function larkMessageUuid(key: string, step: string): string {
  const combined = `${key}:${step}`
  if (combined.length <= 50) return combined
  return `${step}:${createHash('sha256').update(combined).digest('hex').slice(0, 42)}`
}
