/**
 * Adapter router for Tier 2 TUI screen parsing and write-safety checks,
 * delegating directly to `HerdrEngineAdapter.screen` descriptors (zero switches).
 */

import type { HerdrModelVia } from '../../../shared/herdr.ts'
import {
  extractAttachFirstPaint,
  type ParsedScreenModelState,
  splitCleanLines,
  splitRawLines,
} from './fallback-screen-shared.ts'
import { requireHerdrEngineAdapter } from './registry.ts'

export { extractAttachFirstPaint, type ParsedScreenModelState }

export function parseAdapterModelScreen(
  via: HerdrModelVia,
  rawScreen: string,
): ParsedScreenModelState {
  return requireHerdrEngineAdapter(via).screen.parseScreen(
    splitCleanLines(rawScreen),
  )
}

export function detectAdapterOpenModal(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const lines = splitCleanLines(rawScreen)
  return lines.length > 0
    ? requireHerdrEngineAdapter(via).screen.detectOpenModal(lines, rawScreen)
    : false
}

export function hasAdapterComposerAnchor(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const lines = splitCleanLines(rawScreen)
  return (
    lines.length > 0 &&
    requireHerdrEngineAdapter(via).screen.findComposerBounds(lines) !== null
  )
}

export function extractAdapterComposerBodyText(
  via: HerdrModelVia,
  rawScreen: string,
): string | null {
  const cleanLines = splitCleanLines(rawScreen)
  if (cleanLines.length === 0) return null
  const bounds =
    requireHerdrEngineAdapter(via).screen.findComposerBounds(cleanLines)
  if (!bounds) return null
  return cleanLines
    .slice(bounds.bodyStart, bounds.bodyEnd + 1)
    .map((line) => line.trim())
    .join('\n')
}

export function hasAdapterComposerDraft(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const cleanLines = splitCleanLines(rawScreen)
  if (cleanLines.length === 0) return false
  const screen = requireHerdrEngineAdapter(via).screen
  const bounds = screen.findComposerBounds(cleanLines)
  return bounds
    ? screen.hasComposerDraft(cleanLines, splitRawLines(rawScreen), bounds)
    : false
}
