/**
 * Model and reasoning-effort catalog discovery + TTL cache for Herdr agents
 * (`claude`, `agy`, `pi`, `codex`, `vela`).
 * Kept free of `electron` imports so unit tests can exercise parsers and caching directly under Bun.
 */

import { homedir } from 'node:os'
import type { HerdrModelChoice, HerdrModelVia } from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import type { HerdrClient } from './client.ts'
import {
  CODEX_REMOTE_CATALOG_SCRIPT,
  parseCodexConfigCatalogPath,
  probeCodexLocalCatalog,
  probeCodexRemoteCatalog,
} from './model-catalog-codex.ts'
import { asRecord } from './parsers/normalize.ts'
import { buildLocalSpawnPath, resolveLocalBinary } from './side-chat-engines.ts'

export { CODEX_REMOTE_CATALOG_SCRIPT, parseCodexConfigCatalogPath }

export const CATALOG_SUCCESS_TTL_MS = 10 * 60 * 1000
export const CATALOG_MISS_TTL_MS = 30 * 1000

const CATALOG_PROBE_TIMEOUT_S = 15

const EFFORT_ORDER = [
  'off',
  'none',
  'minimal',
  'extra-low',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const

const EFFORT_RANK = new Map<string, number>(
  EFFORT_ORDER.map((level, index) => [level, index]),
)

const PI_THINKING_EFFORTS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const AGY_ID_EFFORT_RE =
  /^(.+?)-(extra-low|none|minimal|low|medium|high|xhigh|max)$/i
const AGY_LABEL_EFFORT_RE =
  /^(.+?)\s*\((extra[\s-]low|none|minimal|low|medium|high|xhigh|max)\)$/i
const PI_TABLE_HEADER_RE = /^provider\s+model\s+context\b/i
const CLAUDE_ALIAS_VALUES = new Set(['opus', 'sonnet', 'haiku'])
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject whitespace and control characters in Codex slugs
const UNSAFE_CODEX_SLUG_RE = /[\s\x00-\x1f\x7f-\x9f]/

const CLAUDE_INITIALIZE_STDIN = `${JSON.stringify({
  type: 'control_request',
  request_id: 'vela-models',
  request: { subtype: 'initialize' },
})}\n`

const CLAUDE_MODELS_ARGV = [
  'claude',
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--settings',
  '{"disableAllHooks":true}',
]

const AGY_MODELS_ARGV = ['agy', 'models']
const PI_MODELS_ARGV = ['pi', '--list-models']
const VELA_MODELS_ARGV = ['vela', '--list-models']

export function sortEfforts(efforts: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const raw of efforts) {
    const level = raw.trim().toLowerCase()
    if (!level || seen.has(level)) continue
    seen.add(level)
    unique.push(level)
  }
  return unique.sort((a, b) => {
    const ra = EFFORT_RANK.get(a)
    const rb = EFFORT_RANK.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return 0
  })
}

function readClaudeModelsArray(stdout: string): unknown[] | null {
  let fallback: unknown[] | null = null
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (rec?.type !== 'control_response') continue
    const outer = asRecord(rec.response)
    const inner = asRecord(outer?.response)
    if (!Array.isArray(inner?.models)) continue
    if (outer?.request_id === 'vela-models') return inner.models
    if (outer?.subtype === 'success' && fallback === null) {
      fallback = inner.models
    }
  }
  return fallback
}

/**
 * Parse `claude -p --input-format stream-json --output-format stream-json` initialize
 * `control_response.response.response.models[]`. Skips `value === 'default'` and dedupes
 * by `resolvedModel` while preserving exact `id`, `displayName`, and `supportedEffortLevels`.
 */
export function parseClaudeInitializeModels(
  stdout: string,
): HerdrModelChoice[] {
  const rawModels = readClaudeModelsArray(stdout)
  if (!rawModels) return []

  const byId = new Map<string, { choice: HerdrModelChoice; isAlias: boolean }>()
  const order: string[] = []

  for (const item of rawModels) {
    const rec = asRecord(item)
    if (!rec) continue
    const value = typeof rec.value === 'string' ? rec.value.trim() : ''
    if (value.toLowerCase() === 'default') continue
    const resolvedModel =
      typeof rec.resolvedModel === 'string' ? rec.resolvedModel.trim() : ''
    const id = resolvedModel || value
    if (!id) continue

    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : id
    const supportsEffort = rec.supportsEffort !== false
    const efforts = !supportsEffort
      ? []
      : Array.isArray(rec.supportedEffortLevels)
        ? sortEfforts(
            rec.supportedEffortLevels.filter(
              (entry): entry is string => typeof entry === 'string',
            ),
          )
        : undefined
    const rawDefaultEffort =
      typeof rec.defaultEffort === 'string'
        ? rec.defaultEffort.trim().toLowerCase()
        : typeof rec.defaultEffortLevel === 'string'
          ? rec.defaultEffortLevel.trim().toLowerCase()
          : ''

    const choice: HerdrModelChoice = {
      id,
      label: displayName,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(rawDefaultEffort ? { defaultEffort: rawDefaultEffort } : {}),
    }
    const isAlias =
      CLAUDE_ALIAS_VALUES.has(value.toLowerCase()) &&
      resolvedModel.length > 0 &&
      resolvedModel.toLowerCase() !== value.toLowerCase()

    const existing = byId.get(id)
    if (!existing) {
      byId.set(id, { choice, isAlias })
      order.push(id)
    } else if (existing.isAlias && !isAlias) {
      byId.set(id, { choice, isAlias })
    }
  }

  return order.map((id) => byId.get(id)!.choice)
}

/**
 * Parse `agy models` rows (`<id>\t<label>` or 2+-space padded columns).
 * Groups rows whose id ends in `-<level>` and label ends in `(<Level>)` under
 * a shared base slug; keeps standalone models with `efforts: []`; drops ambiguous collisions.
 */
export function parseAgyModels(stdout: string): HerdrModelChoice[] {
  const grouped = new Map<
    string,
    { label: string; efforts: Set<string>; ambiguous: boolean }
  >()
  const standalone = new Map<string, { label: string; ambiguous: boolean }>()
  const order: string[] = []
  const seenOrder = new Set<string>()

  const trackOrder = (slug: string) => {
    if (!seenOrder.has(slug)) {
      seenOrder.add(slug)
      order.push(slug)
    }
  }

  for (const rawLine of stdout.split('\n')) {
    const cleanLine = stripAnsi(rawLine, 'basic')
    const afterCr = cleanLine.includes('\r')
      ? cleanLine.slice(cleanLine.lastIndexOf('\r') + 1)
      : cleanLine
    const trimmed = afterCr.trim()
    if (!trimmed) continue

    let rawId = ''
    let rawLabel = ''
    const tabIdx = trimmed.indexOf('\t')
    if (tabIdx > 0) {
      rawId = trimmed.slice(0, tabIdx).trim()
      rawLabel = trimmed.slice(tabIdx + 1).trim()
    } else {
      const cols = trimmed.split(/\s{2,}/)
      if (cols.length >= 2) {
        rawId = cols[0]!.trim()
        rawLabel = cols.slice(1).join(' ').trim()
      }
    }
    if (!rawId || !rawLabel || /\s/.test(rawId)) continue

    const idMatch = AGY_ID_EFFORT_RE.exec(rawId)
    const labelMatch = AGY_LABEL_EFFORT_RE.exec(rawLabel)
    const idLevel = idMatch?.[2]?.toLowerCase() ?? null
    const labelLevel =
      labelMatch?.[2]?.toLowerCase().replace(/\s+/g, '-') ?? null

    if (idMatch && labelMatch && idLevel !== null && idLevel === labelLevel) {
      const baseSlug = idMatch[1]!.trim()
      const baseLabel = labelMatch[1]!.trim()
      if (!baseSlug || !baseLabel) continue
      trackOrder(baseSlug)
      const entry = grouped.get(baseSlug)
      if (!entry) {
        grouped.set(baseSlug, {
          label: baseLabel,
          efforts: new Set([idLevel]),
          ambiguous: false,
        })
      } else {
        if (entry.label.toLowerCase() !== baseLabel.toLowerCase()) {
          entry.ambiguous = true
        }
        entry.efforts.add(idLevel)
      }
    } else {
      trackOrder(rawId)
      const existing = standalone.get(rawId)
      if (!existing) {
        standalone.set(rawId, { label: rawLabel, ambiguous: false })
      } else if (existing.label.toLowerCase() !== rawLabel.toLowerCase()) {
        existing.ambiguous = true
      }
    }
  }

  const candidates: HerdrModelChoice[] = []
  for (const slug of order) {
    const g = grouped.get(slug)
    const s = standalone.get(slug)
    if (g && s) continue
    if (g) {
      if (g.ambiguous) continue
      candidates.push({
        id: slug,
        label: g.label,
        efforts: sortEfforts([...g.efforts]),
      })
    } else if (s && !s.ambiguous) {
      candidates.push({
        id: slug,
        label: s.label,
        efforts: [],
      })
    }
  }

  // Drop distinct slugs that collide on the exact same display label so screen readback is unambiguous.
  const labelCounts = new Map<string, number>()
  for (const item of candidates) {
    const key = item.label.toLowerCase()
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1)
  }
  return candidates.filter(
    (item) => (labelCounts.get(item.label.toLowerCase()) ?? 0) === 1,
  )
}

/**
 * Parse `pi --list-models` and `vela --list-models` tabular output starting after
 * `^provider\s+model\s+context\b`. Preserves slashes inside `model` via
 * `id = "${provider}/${model}"` and locates the `thinking` column from the header.
 */
export function parsePiModels(stdout: string): HerdrModelChoice[] {
  const clean = stripAnsi(stdout, 'basic')
  const lines = clean.split(/\r?\n/)
  let headerFound = false
  let thinkingCol = 4
  const seen = new Set<string>()
  const out: HerdrModelChoice[] = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (!headerFound) {
      if (PI_TABLE_HEADER_RE.test(trimmed)) {
        headerFound = true
        const headerCols = trimmed.toLowerCase().split(/\s+/)
        const idx = headerCols.indexOf('thinking')
        if (idx >= 2) thinkingCol = idx
      }
      continue
    }
    const cols = trimmed.split(/\s+/)
    if (cols.length <= thinkingCol) continue
    const provider = cols[0]!
    const model = cols[1]!
    const thinking = cols[thinkingCol]!.toLowerCase()
    if (thinking !== 'yes' && thinking !== 'no' && thinking !== '-') continue
    const id = `${provider}/${model}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: id,
      efforts: thinking === 'no' ? [] : [...PI_THINKING_EFFORTS],
    })
  }

  return out
}

/**
 * Parse Codex `models_cache.json` / `model_catalog_json` payload.
 * Keeps entries with a safe non-empty `slug` where `visibility` is absent or `"list"`.
 */
export function parseCodexCatalogModels(jsonText: string): HerdrModelChoice[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return []
  }
  const rawModels = asRecord(parsed)?.models
  if (!Array.isArray(rawModels)) return []

  const seen = new Set<string>()
  const out: HerdrModelChoice[] = []
  for (const item of rawModels) {
    const rec = asRecord(item)
    if (!rec) continue
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : ''
    if (!slug || slug.startsWith('-') || UNSAFE_CODEX_SLUG_RE.test(slug)) {
      continue
    }
    if (rec.visibility !== undefined && rec.visibility !== 'list') continue
    if (seen.has(slug)) continue
    seen.add(slug)

    const label =
      typeof rec.display_name === 'string' && rec.display_name.trim()
        ? rec.display_name.trim()
        : slug
    const efforts = Array.isArray(rec.supported_reasoning_levels)
      ? sortEfforts(
          rec.supported_reasoning_levels
            .map((entry) => asRecord(entry)?.effort)
            .filter((lvl): lvl is string => typeof lvl === 'string'),
        )
      : undefined
    const rawDefault =
      typeof rec.default_reasoning_level === 'string'
        ? rec.default_reasoning_level.trim().toLowerCase()
        : ''

    out.push({
      id: slug,
      label,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(rawDefault && efforts?.length !== 0
        ? { defaultEffort: rawDefault }
        : {}),
    })
  }
  return out
}

export type CatalogLookupResult = {
  models: HerdrModelChoice[]
  activeConfigModel?: string
  error?: string
}

type CacheRecord = {
  result: CatalogLookupResult
  expiresAtMs: number
}

export type HerdrModelCatalogOptions = {
  client: Pick<HerdrClient, 'machineExec'>
  listLocalVelaModels?: () => Promise<HerdrModelChoice[]>
  successTtlMs?: number
  missTtlMs?: number
  timeoutSec?: number
  now?: () => number
  resolveBinary?: (command: string) => string | null
  buildSpawnPath?: (binaryPath: string) => string
  localEnv?: Record<string, string | undefined>
  localHomeDir?: string
}

export class HerdrModelCatalog {
  private readonly client: Pick<HerdrClient, 'machineExec'>
  private readonly listLocalVelaModels?: () => Promise<HerdrModelChoice[]>
  private readonly successTtlMs: number
  private readonly missTtlMs: number
  private readonly timeoutSec: number
  private readonly now: () => number
  private readonly resolveBinary: (command: string) => string | null
  private readonly buildSpawnPath: (binaryPath: string) => string
  private readonly localEnv: Record<string, string | undefined>
  private readonly localHomeDir: string
  private readonly cache = new Map<string, CacheRecord>()
  private readonly inFlight = new Map<string, Promise<CatalogLookupResult>>()
  private readonly keyGen = new Map<string, number>()
  private clearGen = 0

  constructor(options: HerdrModelCatalogOptions) {
    this.client = options.client
    this.listLocalVelaModels = options.listLocalVelaModels
    this.successTtlMs = options.successTtlMs ?? CATALOG_SUCCESS_TTL_MS
    this.missTtlMs = options.missTtlMs ?? CATALOG_MISS_TTL_MS
    this.timeoutSec = options.timeoutSec ?? CATALOG_PROBE_TIMEOUT_S
    this.now = options.now ?? (() => Date.now())
    this.resolveBinary =
      options.resolveBinary ?? ((cmd) => resolveLocalBinary(cmd))
    this.buildSpawnPath =
      options.buildSpawnPath ?? ((bin) => buildLocalSpawnPath(bin))
    this.localEnv = options.localEnv ?? process.env
    this.localHomeDir = options.localHomeDir ?? homedir()
  }

  async get(
    machine: string | null,
    via: HerdrModelVia,
    refresh = false,
  ): Promise<CatalogLookupResult> {
    const key = `${machine ?? ''}\0${via}`
    const currentNow = this.now()
    if (!refresh) {
      const cached = this.cache.get(key)
      if (cached && cached.expiresAtMs > currentNow) {
        return cached.result
      }
      const pending = this.inFlight.get(key)
      if (pending) return pending
    }

    const nextKeyGen = (this.keyGen.get(key) ?? 0) + 1
    this.keyGen.set(key, nextKeyGen)
    const startClearGen = this.clearGen

    const promise = this.probe(machine, via).then((result) => {
      if (
        this.clearGen === startClearGen &&
        this.keyGen.get(key) === nextKeyGen
      ) {
        const ttl =
          result.models.length > 0 && !result.error
            ? this.successTtlMs
            : this.missTtlMs
        this.cache.set(key, { result, expiresAtMs: this.now() + ttl })
      }
      return result
    })

    if (!refresh) {
      this.inFlight.set(key, promise)
      void promise.finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
      })
    }
    return promise
  }

  clear(): void {
    this.clearGen++
    this.keyGen.clear()
    this.cache.clear()
    this.inFlight.clear()
  }

  private buildProbeSpec(
    machine: string | null,
    via: Exclude<HerdrModelVia, 'codex'>,
  ): {
    argv: string[]
    env?: Record<string, string>
    input?: string
  } {
    const baseArgv =
      via === 'claude'
        ? CLAUDE_MODELS_ARGV
        : via === 'agy'
          ? AGY_MODELS_ARGV
          : via === 'vela'
            ? VELA_MODELS_ARGV
            : PI_MODELS_ARGV
    const input = via === 'claude' ? CLAUDE_INITIALIZE_STDIN : undefined

    if (machine !== null) {
      return { argv: [...baseArgv], ...(input ? { input } : {}) }
    }

    const argv = [...baseArgv]
    const env: Record<string, string> = {}
    const resolved = this.resolveBinary(argv[0]!)
    if (resolved) {
      argv[0] = resolved
      env.PATH = this.buildSpawnPath(resolved)
    }

    const configVar =
      via === 'claude'
        ? 'CLAUDE_CONFIG_DIR'
        : via === 'agy'
          ? 'ANTIGRAVITY_APP_DATA_DIR'
          : via === 'vela'
            ? 'VELA_DIR'
            : 'PI_CODING_AGENT_DIR'
    const configVal = this.localEnv[configVar]?.trim()
    if (configVal) env[configVar] = configVal

    return {
      argv,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(input ? { input } : {}),
    }
  }

  private async probe(
    machine: string | null,
    via: HerdrModelVia,
  ): Promise<CatalogLookupResult> {
    if (via === 'codex') {
      return machine === null
        ? probeCodexLocalCatalog({
            localEnv: this.localEnv,
            localHomeDir: this.localHomeDir,
            parseModels: parseCodexCatalogModels,
          })
        : probeCodexRemoteCatalog({
            client: this.client,
            machine,
            timeoutSec: this.timeoutSec,
            parseModels: parseCodexCatalogModels,
          })
    }
    if (via === 'vela' && machine === null && this.listLocalVelaModels) {
      try {
        const models = await this.listLocalVelaModels()
        if (models.length > 0) return { models }
        return { models: [], error: 'No models returned by vela.' }
      } catch (error) {
        return {
          models: [],
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
    const spec = this.buildProbeSpec(machine, via)
    try {
      const res = await this.client.machineExec({
        ...(machine !== null ? { on: machine } : {}),
        argv: spec.argv,
        ...(spec.env ? { env: spec.env } : {}),
        ...(spec.input !== undefined ? { input: spec.input } : {}),
        timeout: this.timeoutSec,
      })
      if (res.timed_out) {
        return {
          models: [],
          error: `Timed out discovering ${via} models.`,
        }
      }
      const models =
        via === 'claude'
          ? parseClaudeInitializeModels(res.stdout)
          : via === 'agy'
            ? parseAgyModels(res.stdout)
            : parsePiModels(res.stdout)
      if (models.length > 0) return { models }
      if (res.code !== 0) {
        const detail = res.stderr.trim().split('\n')[0]?.trim()
        return {
          models: [],
          error: detail || `Failed to list ${via} models (exit ${res.code}).`,
        }
      }
      return {
        models: [],
        error: `No models returned by ${via}.`,
      }
    } catch (error) {
      return {
        models: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
}
