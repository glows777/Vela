/**
 * Unified, compile-time exhaustive five-engine Herdr adapter registry
 * (`claude`, `codex`, `agy`, `pi`, `vela`).
 *
 * Single source of truth for adapter lifecycle methods, capabilities,
 * transcript discovery, title extraction, rewind/branching, worktree trust,
 * oversized-line salvage, and active subagent fold scanning.
 */

import { normalizeHerdrEngine } from '../../../shared/herdr.ts'
import { agyAdapter } from './agy/index.ts'
import { claudeAdapter } from './claude/index.ts'
import { codexAdapter } from './codex/index.ts'
import { piAdapter } from './pi/index.ts'
import type { HerdrEngineAdapter, HerdrEngineId } from './types.ts'
import { velaAdapter } from './vela/index.ts'

export type {
  EngineDiscoveredPoint,
  EngineForkedSessionFile,
  EngineSubagentActiveFoldState,
} from './engine-driver-types.ts'
export type { HerdrEngineAdapter, HerdrEngineId } from './types.ts'

export const ADAPTER_REGISTRY: Readonly<
  Record<HerdrEngineId, HerdrEngineAdapter>
> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  agy: agyAdapter,
  pi: piAdapter,
  vela: velaAdapter,
}

export const REGISTERED_ENGINE_IDS: readonly HerdrEngineId[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
]

export function isHerdrEngineId(
  value: string | null | undefined,
): value is HerdrEngineId {
  return Boolean(value && Object.hasOwn(ADAPTER_REGISTRY, value))
}

export function getHerdrEngineAdapter(
  engine: string | null | undefined,
): HerdrEngineAdapter | undefined {
  const normalized = normalizeHerdrEngine(engine)
  if (!normalized || !isHerdrEngineId(normalized)) return undefined
  return ADAPTER_REGISTRY[normalized]
}

export function requireHerdrEngineAdapter(
  engine: HerdrEngineId,
): HerdrEngineAdapter {
  return ADAPTER_REGISTRY[engine]
}

export function listHerdrEngineAdapters(): readonly HerdrEngineAdapter[] {
  return REGISTERED_ENGINE_IDS.map((id) => ADAPTER_REGISTRY[id])
}

export function listConversationRewindEngines(options?: {
  includeVelaRpc?: boolean
}): ReadonlySet<HerdrEngineId> {
  const includeVelaRpc = options?.includeVelaRpc === true
  const out = new Set<HerdrEngineId>()
  for (const id of REGISTERED_ENGINE_IDS) {
    const strategy = ADAPTER_REGISTRY[id].rewind.conversationStrategy
    if (strategy !== 'vela-rpc' || includeVelaRpc) {
      out.add(id)
    }
  }
  return out
}
