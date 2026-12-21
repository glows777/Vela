/**
 * Shared helpers for vertical Herdr engine adapters.
 */

import type { PendingSessionBinding } from '../parsers/types.ts'

export function makePendingBinding(
  engine: string,
  sessionId?: string,
): PendingSessionBinding {
  return {
    kind: 'pending',
    engine,
    ...(sessionId ? { sessionId } : {}),
    reason: 'awaiting_transcript',
  }
}

export function extractArgvFlagValue(
  argv: readonly string[],
  flags: readonly string[],
): string | null {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    for (const flag of flags) {
      if (arg === flag) {
        const next = argv[i + 1]
        return next && !next.startsWith('-') ? next : null
      }
      if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1)
        return value && !value.startsWith('-') ? value : null
      }
    }
  }
  return null
}
