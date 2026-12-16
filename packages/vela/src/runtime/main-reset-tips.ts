import type { VelaDatabase } from '../db/index.ts'

const MAIN_RESET_TIPS_PREFIX = 'main_reset_tips:'

export interface RecordedResetTip {
  leafId: string
  resetAt: string
}

export function mainResetTipsKey(sessionId: string): string {
  return `${MAIN_RESET_TIPS_PREFIX}${sessionId}`
}

export function readMainResetTips(
  db: VelaDatabase,
  sessionId: string,
): RecordedResetTip[] {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    mainResetTipsKey(sessionId),
  )
  if (!row) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(row.value_json)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const tips: RecordedResetTip[] = []
  for (const item of parsed) {
    if (
      typeof item === 'object' &&
      item !== null &&
      typeof (item as { leafId?: unknown }).leafId === 'string' &&
      (item as { leafId: string }).leafId.length > 0 &&
      typeof (item as { resetAt?: unknown }).resetAt === 'string'
    ) {
      tips.push({
        leafId: (item as { leafId: string }).leafId,
        resetAt: (item as { resetAt: string }).resetAt,
      })
    }
  }
  return tips
}

export function recordMainResetTipInTx(
  db: VelaDatabase,
  sessionId: string,
  leafId: string,
  resetAt: string,
): void {
  const tips = readMainResetTips(db, sessionId)
  tips.push({ leafId, resetAt })
  db.run(
    `INSERT INTO kv_meta (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    mainResetTipsKey(sessionId),
    JSON.stringify(tips),
    resetAt,
  )
}

type RestartingCheck = (sessionId: string) => boolean
const restartingChecksByDb = new WeakMap<VelaDatabase, Set<RestartingCheck>>()

export function registerRestartingCheck(
  db: VelaDatabase,
  check: RestartingCheck,
): void {
  let checks = restartingChecksByDb.get(db)
  if (!checks) {
    checks = new Set()
    restartingChecksByDb.set(db, checks)
  }
  checks.add(check)
}

export function isSessionRestartingInDb(
  db: VelaDatabase,
  sessionId: string,
): boolean {
  const checks = restartingChecksByDb.get(db)
  if (!checks) return false
  for (const check of checks) {
    if (check(sessionId)) return true
  }
  return false
}
