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

function formatEpochSecIso(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e11 ? raw : raw * 1000
    return new Date(ms).toISOString()
  }
  if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) {
    return new Date(raw).toISOString()
  }
  return undefined
}

function parseCodexWindow(
  raw: unknown,
  id: string,
  defaultLabel: string,
  defaultMinutes: number,
): UsageQuotaWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.used_percent !== 'number' ||
    !Number.isFinite(rec.used_percent)
  ) {
    return null
  }
  const usedPercent = clampPercent(rec.used_percent)
  const remainingPercent = 100 - usedPercent
  const windowMinutes =
    typeof rec.window_minutes === 'number' &&
    Number.isFinite(rec.window_minutes) &&
    rec.window_minutes > 0
      ? Math.trunc(rec.window_minutes)
      : defaultMinutes
  const label =
    windowMinutes === 300
      ? '5h'
      : windowMinutes === 10_080
        ? '7d'
        : defaultLabel
  const resetsAt = formatEpochSecIso(rec.resets_at)
  return {
    id,
    label,
    remainingPercent,
    usedPercent,
    windowMinutes,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

/**
 * Extracts the most recent valid Codex `rate_limits` card from JSONL lines
 * (skipping records where both `primary` and `secondary` are null).
 */
export function parseCodexRateLimitsFromLines(
  lines: readonly string[],
  fetchedAtMs: number,
): UsageQuotaCard | null {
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

    const windows: UsageQuotaWindow[] = []
    const primary = parseCodexWindow(rl.primary, 'primary', '5h', 300)
    const secondary = parseCodexWindow(rl.secondary, 'secondary', '7d', 10_080)
    if (primary) windows.push(primary)
    if (secondary) windows.push(secondary)
    if (windows.length === 0) continue

    const planLabel = formatCodexPlanLabel(rl.plan_type)
    const tsMs =
      typeof rec.timestamp === 'string' &&
      Number.isFinite(Date.parse(rec.timestamp))
        ? Date.parse(rec.timestamp)
        : fetchedAtMs

    return {
      engine: 'codex',
      label: 'Codex',
      ...(planLabel ? { planLabel } : {}),
      source: 'transcript',
      fetchedAtMs: Math.trunc(tsMs),
      windows,
    }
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
