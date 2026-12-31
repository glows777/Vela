/**
 * Central compile-time exhaustive 5-Engine Capability Driver Registry
 * (`claude`, `codex`, `agy`, `pi`, `vela`).
 *
 * Non-adapter services (rewind, branch, titles, past sessions, worktree trust,
 * oversized-line salvage, active subagent detection) query this registry instead
 * of duplicating `switch (engine)` tables.
 */

import { normalizeHerdrEngine } from '../../../shared/herdr.ts'
import { agyCapabilityDriver } from './agy/driver.ts'
import { claudeCapabilityDriver } from './claude/driver.ts'
import { codexCapabilityDriver } from './codex/driver.ts'
import type {
  EngineCapabilityDriver,
  HerdrEngineId,
} from './engine-driver-types.ts'
import { piCapabilityDriver } from './pi/driver.ts'
import { velaCapabilityDriver } from './vela/driver.ts'

export type {
  EngineCapabilityDriver,
  EngineDiscoveredPoint,
  EngineForkedSessionFile,
  EngineSubagentActiveFoldState,
  HerdrEngineId,
} from './engine-driver-types.ts'

export const ENGINE_CAPABILITY_DRIVERS: Readonly<
  Record<HerdrEngineId, EngineCapabilityDriver>
> = {
  claude: claudeCapabilityDriver,
  codex: codexCapabilityDriver,
  agy: agyCapabilityDriver,
  pi: piCapabilityDriver,
  vela: velaCapabilityDriver,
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
  return Boolean(value && Object.hasOwn(ENGINE_CAPABILITY_DRIVERS, value))
}

export function getEngineCapabilityDriver(
  engine: string | null | undefined,
): EngineCapabilityDriver | undefined {
  const normalized = normalizeHerdrEngine(engine)
  if (!normalized || !isHerdrEngineId(normalized)) return undefined
  return ENGINE_CAPABILITY_DRIVERS[normalized]
}

export function requireEngineCapabilityDriver(
  engine: HerdrEngineId,
): EngineCapabilityDriver {
  return ENGINE_CAPABILITY_DRIVERS[engine]
}

export function listEngineCapabilityDrivers(): readonly EngineCapabilityDriver[] {
  return REGISTERED_ENGINE_IDS.map((id) => ENGINE_CAPABILITY_DRIVERS[id])
}

export function listConversationRewindEngines(options?: {
  includeVelaRpc?: boolean
}): ReadonlySet<HerdrEngineId> {
  const includeVelaRpc = options?.includeVelaRpc === true
  const out = new Set<HerdrEngineId>()
  for (const id of REGISTERED_ENGINE_IDS) {
    const strategy = ENGINE_CAPABILITY_DRIVERS[id].rewind.conversationStrategy
    if (strategy !== 'vela-rpc' || includeVelaRpc) {
      out.add(id)
    }
  }
  return out
}
