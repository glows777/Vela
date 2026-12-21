/**
 * Quarantined adapter router for Tier 2 TUI screen parsing and write-safety checks,
 * isolating all screen-scraping fallbacks inside `adapters/` out of shared runtime.
 */

import type { HerdrModelVia } from '../../../shared/herdr.ts'
import {
  detectAgyOpenModal,
  findAgyComposerBounds,
  hasAgyComposerDraft,
  parseAgyScreen,
} from './agy/fallback-picker.ts'
import {
  detectClaudeOpenModal,
  findClaudeComposerBounds,
  hasClaudeComposerDraft,
  parseClaudeScreen,
} from './claude/fallback-picker.ts'
import {
  detectCodexOpenModal,
  findCodexComposerBounds,
  hasCodexComposerDraft,
  parseCodexScreen,
} from './codex/fallback-picker.ts'
import {
  type ComposerBounds,
  extractAttachFirstPaint,
  type ParsedScreenModelState,
  splitCleanLines,
  splitRawLines,
} from './fallback-screen-shared.ts'
import {
  detectPiOpenModal,
  findPiComposerBounds,
  hasPiComposerDraft,
  parsePiScreen,
} from './pi/fallback-screen.ts'
import {
  detectVelaOpenModal,
  findVelaComposerBounds,
  hasVelaComposerDraft,
  parseVelaScreen,
} from './vela/fallback-screen.ts'

export { extractAttachFirstPaint, type ParsedScreenModelState }

function findAdapterComposerBounds(
  via: HerdrModelVia,
  cleanLines: readonly string[],
): ComposerBounds | null {
  if (cleanLines.length === 0) return null
  switch (via) {
    case 'claude':
      return findClaudeComposerBounds(cleanLines)
    case 'agy':
      return findAgyComposerBounds(cleanLines)
    case 'codex':
      return findCodexComposerBounds(cleanLines)
    case 'pi':
      return findPiComposerBounds(cleanLines)
    case 'vela':
      return findVelaComposerBounds(cleanLines)
  }
}

export function parseAdapterModelScreen(
  via: HerdrModelVia,
  rawScreen: string,
): ParsedScreenModelState {
  const lines = splitCleanLines(rawScreen)
  switch (via) {
    case 'claude':
      return parseClaudeScreen(lines)
    case 'agy':
      return parseAgyScreen(lines)
    case 'pi':
      return parsePiScreen(lines)
    case 'codex':
      return parseCodexScreen(lines)
    case 'vela':
      return parseVelaScreen(lines)
  }
}

export function detectAdapterOpenModal(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  switch (via) {
    case 'claude':
      return detectClaudeOpenModal(lines, rawScreen)
    case 'agy':
      return detectAgyOpenModal(lines)
    case 'codex':
      return detectCodexOpenModal(lines)
    case 'pi':
      return detectPiOpenModal(lines, rawScreen)
    case 'vela':
      return detectVelaOpenModal(lines, rawScreen)
  }
}

export function hasAdapterComposerAnchor(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  return findAdapterComposerBounds(via, splitCleanLines(rawScreen)) !== null
}

export function extractAdapterComposerBodyText(
  via: HerdrModelVia,
  rawScreen: string,
): string | null {
  const cleanLines = splitCleanLines(rawScreen)
  const bounds = findAdapterComposerBounds(via, cleanLines)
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
  const rawLines = splitRawLines(rawScreen)
  const bounds = findAdapterComposerBounds(via, cleanLines)
  if (!bounds) return false
  switch (via) {
    case 'claude':
      return hasClaudeComposerDraft(cleanLines, rawLines, bounds)
    case 'agy':
      return hasAgyComposerDraft(cleanLines, rawLines, bounds)
    case 'codex':
      return hasCodexComposerDraft(cleanLines, rawLines, bounds)
    case 'pi':
      return hasPiComposerDraft(cleanLines, rawLines, bounds)
    case 'vela':
      return hasVelaComposerDraft(cleanLines, rawLines, bounds)
  }
}
