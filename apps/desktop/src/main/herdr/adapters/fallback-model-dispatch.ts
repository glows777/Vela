/**
 * Adapter router for Tier 2 TUI screen parsing and write-safety checks over
 * the cached `PreparedScreen` AST.
 */

import type { HerdrModelVia } from '../../../shared/herdr.ts'
import {
  getOrComputePrepared,
  prepareScreen,
} from '../screen-state/prepared.ts'
import {
  extractAttachFirstPaint,
  type ParsedScreenModelState,
} from './fallback-screen-shared.ts'
import { requireHerdrEngineAdapter } from './registry.ts'

export { extractAttachFirstPaint, type ParsedScreenModelState }

export const parseAdapterModelScreen = (
  via: HerdrModelVia,
  rawScreen: string,
): ParsedScreenModelState =>
  getOrComputePrepared(prepareScreen(rawScreen), `adapter:parse:${via}`, (p) =>
    requireHerdrEngineAdapter(via).screen.parseScreen(p),
  )

export function detectAdapterOpenModal(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const prepared = prepareScreen(rawScreen)
  return (
    prepared.styledCleanRows.length > 0 &&
    getOrComputePrepared(prepared, `adapter:modal:${via}`, (p) =>
      requireHerdrEngineAdapter(via).screen.detectOpenModal(p),
    )
  )
}

export function hasAdapterComposerAnchor(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const prepared = prepareScreen(rawScreen)
  return (
    prepared.styledCleanRows.length > 0 &&
    requireHerdrEngineAdapter(via).screen.findComposerBounds(prepared) !== null
  )
}

export function extractAdapterComposerBodyText(
  via: HerdrModelVia,
  rawScreen: string,
): string | null {
  const prepared = prepareScreen(rawScreen)
  if (prepared.styledCleanRows.length === 0) return null
  const bounds =
    requireHerdrEngineAdapter(via).screen.findComposerBounds(prepared)
  return bounds
    ? prepared.styledCleanRows
        .slice(bounds.bodyStart, bounds.bodyEnd + 1)
        .map((line) => line.trim())
        .join('\n')
    : null
}

export function hasAdapterComposerDraft(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const prepared = prepareScreen(rawScreen)
  if (prepared.styledCleanRows.length === 0) return false
  return getOrComputePrepared(prepared, `adapter:draft:${via}`, (p) => {
    const screen = requireHerdrEngineAdapter(via).screen
    const bounds = screen.findComposerBounds(p)
    return bounds ? screen.hasComposerDraft(p, bounds) : false
  })
}
