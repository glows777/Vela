/**
 * Central registry mapping normalized Herdr engine IDs to their vertical `HerdrEngineAdapter`.
 */

import { normalizeHerdrEngine } from '../../../shared/herdr.ts'
import { agyAdapter } from './agy/index.ts'
import { claudeAdapter } from './claude/index.ts'
import { codexAdapter } from './codex/index.ts'
import { piAdapter } from './pi/index.ts'
import type { HerdrEngineAdapter, HerdrEngineId } from './types.ts'
import { velaAdapter } from './vela/index.ts'

const REGISTERED_ADAPTERS: readonly HerdrEngineAdapter[] = [
  velaAdapter,
  claudeAdapter,
  piAdapter,
  codexAdapter,
  agyAdapter,
]

export const ADAPTER_REGISTRY: ReadonlyMap<HerdrEngineId, HerdrEngineAdapter> =
  new Map(REGISTERED_ADAPTERS.map((adapter) => [adapter.id, adapter]))

export function getHerdrEngineAdapter(
  engine: string | null | undefined,
): HerdrEngineAdapter | undefined {
  const normalized = normalizeHerdrEngine(engine)
  if (!normalized) return undefined
  return ADAPTER_REGISTRY.get(normalized as HerdrEngineId)
}
