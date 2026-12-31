/**
 * Pure Live Quota payload parsers for `agy usage`, Codex transcript
 * `rate_limits`, and Anthropic `/api/oauth/usage`.
 */

import type { UsageQuotaCard, UsageQuotaWindow } from '../../shared/usage.ts'

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function shortenAgyGroup(rawGroup: string): string {
  const lower = rawGroup.toLowerCase()
  if (lower.includes('gemini')) return 'Gemini'
  if (lower.includes('claude') && lower.includes('gpt')) return 'Claude & GPT'
  return rawGroup.replace(/\s+models$/i, '').trim() || rawGroup
}

function classifyAgyWindow(rawWindow: string): {
  shortLabel: string
  windowMinutes?: number
  slug: string
} {
  const lower = rawWindow.toLowerCase()
  if (lower.includes('five hour') || lower.includes('5h')) {
    return { shortLabel: '5h', windowMinutes: 300, slug: '5h' }
  }
  if (lower.includes('weekly') || lower.includes('7d')) {
    return { shortLabel: 'Weekly', windowMinutes: 10_080, slug: '7d' }
  }
  const clean = rawWindow.replace(/\s*limit\s*remaining$/i, '').trim()
  return {
    shortLabel: clean || rawWindow,
    slug: clean.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'window',
  }
}

/**
 * Parses tab-separated `agy usage` output into a normalized `UsageQuotaCard`.
 * Skips disabled or unparseable rows; returns `null` when no valid windows exist.
 */
export function parseAgyUsageOutput(
  stdout: string,
  fetchedAtMs: number,
): UsageQuotaCard | null {
  const windows: UsageQuotaWindow[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    const cols = rawLine.split('\t').map((c) => c.trim())
    if (cols.length < 3) continue
    const [groupRaw, windowRaw, valueRaw, resetRaw] = cols
    if (!groupRaw || !windowRaw || !valueRaw) continue
    if (valueRaw.toLowerCase() === 'disabled') continue

    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(valueRaw)
    if (!pctMatch) continue

    const remainingPercent = clampPercent(Number(pctMatch[1]))
    const usedPercent = clampPercent(100 - remainingPercent)
    const groupShort = shortenAgyGroup(groupRaw)
    const winMeta = classifyAgyWindow(windowRaw)
    const id = `${groupShort.toLowerCase().replace(/[^a-z0-9]+/g, '-')}:${winMeta.slug}`
    const resetsAt =
      resetRaw && Number.isFinite(Date.parse(resetRaw)) ? resetRaw : undefined

    windows.push({
      id,
      label: `${groupShort} · ${winMeta.shortLabel}`,
      remainingPercent,
      usedPercent,
      ...(winMeta.windowMinutes !== undefined
        ? { windowMinutes: winMeta.windowMinutes }
        : {}),
      ...(resetsAt ? { resetsAt } : {}),
    })
  }

  if (windows.length === 0) return null

  windows.sort((a, b) => {
    const aGroup = a.label.split(' · ')[0] ?? ''
    const bGroup = b.label.split(' · ')[0] ?? ''
    if (aGroup !== bGroup) return aGroup.localeCompare(bGroup)
    const rank = (w: UsageQuotaWindow) =>
      w.windowMinutes === 300 ? 0 : w.windowMinutes === 10_080 ? 1 : 2
    const delta = rank(a) - rank(b)
    return delta !== 0 ? delta : a.id.localeCompare(b.id)
  })

  return {
    engine: 'agy',
    // i18n-ignore: product brand name
    label: 'Antigravity',
    source: 'cli',
    fetchedAtMs: Math.trunc(fetchedAtMs),
    windows,
  }
}

function formatCodexPlanLabel(planType: unknown): string | undefined {
  if (typeof planType !== 'string' || !planType.trim()) return undefined
  const lower = planType.trim().toLowerCase()
  if (lower === 'plus') return 'ChatGPT Plus'
  if (lower === 'pro') return 'ChatGPT Pro'
  if (lower === 'team') return 'ChatGPT Team'
  if (lower === 'enterprise') return 'ChatGPT Enterprise'
  return `ChatGPT ${lower[0]!.toUpperCase()}${lower.slice(1)}`
}

function parseEpochMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? raw : raw * 1000
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function formatEpochSecIso(raw: unknown): string | undefined {
  const ms = parseEpochMs(raw)
  return ms !== undefined ? new Date(ms).toISOString() : undefined
}

function parseCodexWindow(
  raw: unknown,
  id: string,
  defaultLabel: string,
  defaultMinutes: number,
  nowMs?: number,
): UsageQuotaWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const rawUsed = rec.used_percent ?? rec.usedPercent
  if (typeof rawUsed !== 'number' || !Number.isFinite(rawUsed)) {
    return null
  }
  const rawMins = rec.window_minutes ?? rec.windowDurationMins
  const windowMinutes =
    typeof rawMins === 'number' && Number.isFinite(rawMins) && rawMins > 0
      ? Math.trunc(rawMins)
      : defaultMinutes
  const label =
    windowMinutes === 300
      ? '5h'
      : windowMinutes === 10_080
        ? '7d'
        : defaultLabel
  const resetsAtMs = parseEpochMs(rec.resets_at ?? rec.resetsAt)
  const expired =
    nowMs !== undefined && resetsAtMs !== undefined && resetsAtMs <= nowMs
  const usedPercent = expired ? 0 : clampPercent(rawUsed)
  const remainingPercent = 100 - usedPercent
  const resetsAt =
    !expired && resetsAtMs !== undefined
      ? new Date(resetsAtMs).toISOString()
      : undefined
  return {
    id,
    label,
    remainingPercent,
    usedPercent,
    windowMinutes,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function buildCodexQuotaCard(
  rl: Record<string, unknown>,
  source: UsageQuotaCard['source'],
  fetchedAtMs: number,
  nowMs: number,
): UsageQuotaCard | null {
  const windows: UsageQuotaWindow[] = []
  const primary = parseCodexWindow(rl.primary, 'primary', '5h', 300, nowMs)
  const secondary = parseCodexWindow(
    rl.secondary,
    'secondary',
    '7d',
    10_080,
    nowMs,
  )
  if (primary) windows.push(primary)
  if (secondary) windows.push(secondary)
  if (windows.length === 0) return null

  const planLabel = formatCodexPlanLabel(rl.planType ?? rl.plan_type)
  return {
    engine: 'codex',
    label: 'Codex',
    ...(planLabel ? { planLabel } : {}),
    source,
    fetchedAtMs: Math.trunc(fetchedAtMs),
    windows,
  }
}

export type ParsedCodexRateLimitsRecord = {
  card: UsageQuotaCard
  recordTimestampMs: number | null
}

/**
 * Extracts the most recent valid Codex `rate_limits` card and record timestamp
 * from JSONL lines (skipping records where both `primary` and `secondary` are null).
 */
export function parseCodexRateLimitsRecordFromLines(
  lines: readonly string[],
  nowMs: number,
): ParsedCodexRateLimitsRecord | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line?.includes('"rate_limits"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue
    }
    const rec = parsed as Record<string, unknown>
    if (rec.type !== 'event_msg') continue
    const payload = rec.payload as Record<string, unknown> | undefined
    if (payload?.type !== 'token_count') continue
    const rl = payload.rate_limits as Record<string, unknown> | undefined
    if (!rl || typeof rl !== 'object') continue

    const recordTimestampMs =
      typeof rec.timestamp === 'string' &&
      Number.isFinite(Date.parse(rec.timestamp))
        ? Date.parse(rec.timestamp)
        : null
    const card = buildCodexQuotaCard(
      rl,
      'transcript',
      recordTimestampMs ?? nowMs,
      nowMs,
    )
    if (!card) continue
    return { card, recordTimestampMs }
  }
  return null
}

/**
 * Extracts the most recent valid Codex `rate_limits` card from JSONL lines
 * (skipping records where both `primary` and `secondary` are null).
 */
export function parseCodexRateLimitsFromLines(
  lines: readonly string[],
  fetchedAtMs: number,
): UsageQuotaCard | null {
  return parseCodexRateLimitsRecordFromLines(lines, fetchedAtMs)?.card ?? null
}

/** Parses `codex app-server` `account/rateLimits/read` JSON-RPC result into a `UsageQuotaCard`. */
export function parseCodexAppServerRateLimits(
  raw: unknown,
  nowMs: number,
): UsageQuotaCard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const candidates: Array<Record<string, unknown>> = []
  if (
    rec.rateLimits &&
    typeof rec.rateLimits === 'object' &&
    !Array.isArray(rec.rateLimits)
  ) {
    candidates.push(rec.rateLimits as Record<string, unknown>)
  }
  const byId = rec.rateLimitsByLimitId
  if (byId && typeof byId === 'object' && !Array.isArray(byId)) {
    const map = byId as Record<string, unknown>
    if (
      map.codex &&
      typeof map.codex === 'object' &&
      !Array.isArray(map.codex)
    ) {
      candidates.push(map.codex as Record<string, unknown>)
    }
    for (const [key, val] of Object.entries(map)) {
      if (key === 'codex') continue
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        candidates.push(val as Record<string, unknown>)
      }
    }
  }

  for (const rl of candidates) {
    const card = buildCodexQuotaCard(rl, 'cli', nowMs, nowMs)
    if (card) return card
  }
  return null
}

/** Parses Anthropic `/api/oauth/usage` JSON into a `UsageQuotaCard`. */
export function parseClaudeOAuthUsagePayload(
  raw: unknown,
  fetchedAtMs: number,
): UsageQuotaCard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const windows: UsageQuotaWindow[] = []
  for (const [field, id, label, mins] of [
    ['five_hour', '5h', '5h', 300],
    ['seven_day', '7d', '7d', 10_080],
  ] as const) {
    const bucket = rec[field]
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue
    const b = bucket as Record<string, unknown>
    if (typeof b.utilization !== 'number' || !Number.isFinite(b.utilization)) {
      continue
    }
    const usedPercent = clampPercent(b.utilization)
    const remainingPercent = 100 - usedPercent
    const resetsAt = formatEpochSecIso(b.resets_at)
    windows.push({
      id,
      label,
      remainingPercent,
      usedPercent,
      windowMinutes: mins,
      ...(resetsAt ? { resetsAt } : {}),
    })
  }
  if (windows.length === 0) return null
  return {
    engine: 'claude',
    label: 'Claude',
    source: 'oauth',
    fetchedAtMs: Math.trunc(fetchedAtMs),
    windows,
  }
}
