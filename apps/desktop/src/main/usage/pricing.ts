/**
 * 3-state model pricer (`priced` | `included` | `unknown`) backed by user
 * `<agentDir>/models.json` + `config.json` overrides and Vela's built-in model
 * catalog (`loadModels`).
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadModels } from '@glows777/vela'
import type { UsageEngine } from '../../shared/usage.ts'
import type { ModelRate, PricedEventResult } from './types.ts'

const MAX_CONFIG_BYTES = 2 * 1024 * 1024
const THINKING_SUFFIX_RE =
  /(?::(?:xhigh|high|max|medium|low|minimal|none|off)|-(?:xhigh|high|max|medium|low|minimal|tiered))$/i
const DATE_SUFFIX_RE = /-\d{8}$/
const SPECIAL_VARIANT_RE = /:(?:batch|tee|extended|exacto|nitro|floor)$/i
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

type RateIndex = {
  byExact: Map<string, ModelRate>
  byBare: Map<string, ModelRate>
}

let cachedBuiltinIndex: RateIndex | null = null

function asValidRate(raw: unknown): ModelRate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const input =
    typeof rec.input === 'number' &&
    Number.isFinite(rec.input) &&
    rec.input >= 0
      ? rec.input
      : null
  const output =
    typeof rec.output === 'number' &&
    Number.isFinite(rec.output) &&
    rec.output >= 0
      ? rec.output
      : null
  if (input === null || output === null) return null
  const cacheRead =
    typeof rec.cacheRead === 'number' &&
    Number.isFinite(rec.cacheRead) &&
    rec.cacheRead >= 0
      ? rec.cacheRead
      : input
  const cacheWrite =
    typeof rec.cacheWrite === 'number' &&
    Number.isFinite(rec.cacheWrite) &&
    rec.cacheWrite >= 0
      ? rec.cacheWrite
      : input
  return { input, output, cacheRead, cacheWrite }
}

function indexRate(
  target: RateIndex,
  provider: string,
  modelId: string,
  rate: ModelRate,
  overwrite: boolean,
): void {
  const cleanId = modelId.trim().toLowerCase()
  const cleanProvider = provider.trim().toLowerCase()
  if (!cleanId) return
  const ref = cleanProvider ? `${cleanProvider}/${cleanId}` : cleanId
  if (overwrite || !target.byExact.has(ref)) target.byExact.set(ref, rate)
  if (overwrite || !target.byExact.has(cleanId)) {
    target.byExact.set(cleanId, rate)
  }

  if (!SPECIAL_VARIANT_RE.test(cleanId)) {
    const slash = cleanId.lastIndexOf('/')
    const bare = slash >= 0 ? cleanId.slice(slash + 1) : cleanId
    const strippedTilde = bare.startsWith('~') ? bare.slice(1) : bare
    if (strippedTilde && (overwrite || !target.byBare.has(strippedTilde))) {
      target.byBare.set(strippedTilde, rate)
    }
  }
}

function getBuiltinRateIndex(): RateIndex {
  if (cachedBuiltinIndex) return cachedBuiltinIndex
  const index: RateIndex = { byExact: new Map(), byBare: new Map() }
  try {
    const providers = loadModels({ agentDir: '', env: {}, providers: {} })
    // Index direct providers before openrouter so canonical provider pricing wins on bare model ids.
    const entries = Object.entries(providers).sort(([a], [b]) =>
      a === 'openrouter' ? 1 : b === 'openrouter' ? -1 : a.localeCompare(b),
    )
    for (const [provider, def] of entries) {
      for (const model of def.models ?? []) {
        const rate = asValidRate(model.cost)
        if (!rate) continue
        indexRate(index, provider, model.id, rate, false)
      }
    }
  } catch {
    // Keep empty index cleanly if catalog load ever fails.
  }
  cachedBuiltinIndex = index
  return index
}

function readCustomOverrides(agentDir: string): RateIndex {
  const index: RateIndex = { byExact: new Map(), byBare: new Map() }
  for (const [fileName, allowTopLevel] of [
    ['config.json', false],
    ['models.json', true],
  ] as const) {
    const filePath = join(agentDir, fileName)
    if (!existsSync(filePath)) continue
    try {
      const st = statSync(filePath)
      if (!st.isFile() || st.size > MAX_CONFIG_BYTES) continue
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        continue
      }
      const rec = parsed as Record<string, unknown>
      const providerMap =
        rec.providers &&
        typeof rec.providers === 'object' &&
        !Array.isArray(rec.providers)
          ? (rec.providers as Record<string, unknown>)
          : allowTopLevel
            ? rec
            : null
      if (!providerMap) continue
      for (const [provider, bucket] of Object.entries(providerMap)) {
        if (RESERVED_KEYS.has(provider)) continue
        if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
          continue
        }
        const models = (bucket as Record<string, unknown>).models
        if (!Array.isArray(models)) continue
        for (const item of models) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          const modelRec = item as Record<string, unknown>
          const id = typeof modelRec.id === 'string' ? modelRec.id.trim() : ''
          const rate = asValidRate(modelRec.cost)
          if (id && rate) indexRate(index, provider, id, rate, true)
        }
      }
    } catch {
      // Ignore unreadable/malformed override files so pricing falls back to built-in catalog.
    }
  }
  return index
}

/**
 * Produces normalized lookup candidates for a raw model string by stripping
 * gateway/provider prefixes (`flashway/`, `codex/`, `~openai/`) and thinking
 * suffixes (`-xhigh`, `:medium`, `-high`, `-max`, `-low`, `-minimal`).
 */
export function normalizeModelCandidates(rawModel: string): string[] {
  const base = rawModel.trim().toLowerCase()
  if (!base || base === 'unknown') return []
  const seen = new Set<string>()
  const out: string[] = []
  const push = (value: string) => {
    const clean = value.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }

  const expandSuffixes = (name: string) => {
    push(name)
    let cur = name
    while (THINKING_SUFFIX_RE.test(cur)) {
      cur = cur.replace(THINKING_SUFFIX_RE, '')
      push(cur)
    }
    if (DATE_SUFFIX_RE.test(cur)) {
      push(cur.replace(DATE_SUFFIX_RE, ''))
    }
  }

  expandSuffixes(base)
  const noTilde = base.startsWith('~') ? base.slice(1) : base
  if (noTilde !== base) expandSuffixes(noTilde)

  const parts = noTilde.split('/').filter(Boolean)
  if (parts.length >= 2) {
    // Try dropping gateway prefix (e.g. `magpie/deepseek/deepseek-flash` -> `deepseek/deepseek-flash`)
    expandSuffixes(parts.slice(1).join('/'))
    // Try bare model tail (e.g. `flashway/claude-sonnet-5-5:medium` -> `claude-sonnet-5-5`)
    expandSuffixes(parts[parts.length - 1]!)
  }

  return out
}

export function inferModelProvider(
  rawModel: string,
  engine: UsageEngine,
): string {
  const lower = rawModel.trim().toLowerCase()
  const noTilde = lower.startsWith('~') ? lower.slice(1) : lower
  if (noTilde.includes('/')) {
    const first = noTilde.split('/')[0]!
    if (
      first === 'anthropic' ||
      first === 'openai' ||
      first === 'google' ||
      first === 'deepseek' ||
      first === 'x-ai' ||
      first === 'moonshotai' ||
      first === 'minimax'
    ) {
      return first
    }
  }
  const tail = noTilde.slice(noTilde.lastIndexOf('/') + 1)
  if (tail.startsWith('claude')) return 'anthropic'
  if (
    tail.startsWith('gpt-') ||
    tail.startsWith('o1') ||
    tail.startsWith('o3') ||
    tail.startsWith('o4')
  ) {
    return 'openai'
  }
  if (tail.startsWith('gemini')) return 'google'
  if (tail.startsWith('deepseek')) return 'deepseek'
  if (tail.startsWith('grok')) return 'x-ai'
  if (tail.startsWith('kimi')) return 'moonshotai'
  if (tail.startsWith('minimax')) return 'minimax'
  return engine
}

export class UsagePricer {
  private readonly agentDir?: string
  private overrideSig = ''
  private overrideIndex: RateIndex = { byExact: new Map(), byBare: new Map() }

  constructor(options?: { agentDir?: string }) {
    this.agentDir = options?.agentDir
  }

  private getOverrides(): RateIndex {
    if (!this.agentDir) return this.overrideIndex
    const sigParts: string[] = []
    for (const fileName of ['config.json', 'models.json']) {
      const p = join(this.agentDir, fileName)
      try {
        const st = statSync(p)
        sigParts.push(`${fileName}:${st.mtimeMs}:${st.size}`)
      } catch {
        sigParts.push(`${fileName}:absent`)
      }
    }
    const sig = sigParts.join('|')
    if (sig !== this.overrideSig) {
      this.overrideSig = sig
      this.overrideIndex = readCustomOverrides(this.agentDir)
    }
    return this.overrideIndex
  }

  lookupRate(rawModel: string): ModelRate | null {
    const candidates = normalizeModelCandidates(rawModel)
    if (candidates.length === 0) return null
    const overrides = this.getOverrides()
    const builtin = getBuiltinRateIndex()

    for (const index of [overrides, builtin]) {
      for (const candidate of candidates) {
        const hit = index.byExact.get(candidate) ?? index.byBare.get(candidate)
        if (hit) return hit
      }
    }
    return null
  }

  priceEvent(
    event: {
      engine: UsageEngine
      model: string
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      costUsdRaw: number | null
    },
    includedEngines: Readonly<Record<string, boolean>>,
  ): PricedEventResult {
    if (includedEngines[event.engine] === true) {
      return { costUsd: 0, status: 'included' }
    }
    if (
      event.costUsdRaw !== null &&
      Number.isFinite(event.costUsdRaw) &&
      event.costUsdRaw >= 0
    ) {
      return { costUsd: event.costUsdRaw, status: 'priced' }
    }
    const rate = this.lookupRate(event.model)
    if (!rate) {
      return { costUsd: 0, status: 'unknown' }
    }
    const costUsd =
      (event.inputTokens * rate.input +
        event.outputTokens * rate.output +
        event.cacheReadTokens * rate.cacheRead +
        event.cacheWriteTokens * rate.cacheWrite) /
      1_000_000
    return { costUsd, status: 'priced' }
  }
}
