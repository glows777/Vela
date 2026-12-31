/**
 * Single host-canonical display-segment projector (`apps/desktop/src/shared/display-projection/`).
 *
 * Strictly Electron-free, DOM-free, and Node-free so Desktop main/renderer,
 * Mobile Bridge, and future standalone sidecars emit byte-identical
 * `CanonicalDisplaySegment[]`, user `displayText`, and `plainPreview`.
 */

import type { Message, MessageToolCall } from '../bridge-messages.ts'
import type { CanonicalTurnSegment } from '../herdr-canonical.ts'
import {
  hasVelaMdxSignal,
  maskStreamingPreMdxText,
  scanVelaMdx,
} from '../intelligent-ui/mdx-scanner.ts'
import {
  collectContainerFencedLineIndices,
  holdbackIncompleteFenceTail,
  stripContainerFencedLines,
} from '../markdown-scanner.ts'
import { healStreamingMarkdownTail } from '../streaming-markdown-heal.ts'
import {
  classifyFencedBlockToArtifact,
  extractRawUnfencedDocuments,
  MAX_ARTIFACT_INLINE_SOURCE_BYTES,
} from './artifact-classify.ts'
import {
  extractOpenArtifactCardsFromProse,
  extractToolArtifactCards,
} from './artifact-deliverables.ts'
import { scanMarkdownChunks } from './fence-scanner.ts'
import { protectProseMathAndCurrency } from './math-currency.ts'
import {
  buildPlainPreviewFromSegments,
  DEFAULT_PLAIN_PREVIEW_MAX_CHARS,
  normalizeUserTurnDisplay,
  stripMarkdownToPlain,
  truncatePlainText,
} from './plain-preview.ts'
import {
  extractProjectCardsFromTools,
  holdbackPendingThreadPillTail,
  isProjectCardFenceLanguage,
  parseProjectCardFence,
  splitProseWithThreadPills,
} from './project-inline.ts'
import {
  collectMessageRefDefs,
  splitSafeProseAndDenseCards,
} from './prose-guard.ts'
import type {
  CanonicalDisplaySegment,
  CanonicalProjectInline,
  DisplayProjectionOptions,
  DisplayProjectionResult,
} from './types.ts'

function isMdxSourceClosed(source: string, streaming: boolean): boolean {
  if (!streaming) return true
  const scan = scanVelaMdx(source, { streaming: true })
  if (scan.hasUnclosedTailJs) return false
  for (const seg of scan.segments) {
    if ((seg.kind === 'js-block' || seg.kind === 'jsx-block') && !seg.closed) {
      return false
    }
  }
  return true
}

function projectCardDedupeKey(inline: CanonicalProjectInline): string | null {
  if (inline.kind === 'propose_threads_card') {
    return `proj:propose:${inline.proposalId}`
  }
  if (inline.kind === 'p2p_approval_card') {
    return `proj:p2p:${inline.requestId}`
  }
  return null
}

/**
 * Trims leading/trailing blank lines and trailing whitespace from a prose
 * segment while preserving CommonMark indented code block indentation
 * (4+ spaces or a leading tab on the first non-blank line).
 */
function trimProseSegment(markdown: string): string {
  const withoutBlankLines = markdown
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '')
  if (!withoutBlankLines.trim()) return ''
  if (/^(?: {4}|\t)/.test(withoutBlankLines)) {
    return withoutBlankLines.trimEnd()
  }
  return withoutBlankLines.trim()
}

/**
 * Applies pre-signal MDX masking, streaming Markdown tail healing, and partial
 * `[[thread:...` holdback to unfenced prose lines while preserving any
 * container-nested fenced lines (`> ~~~tsx`, `- ```ts`) byte-for-byte intact.
 */
function applyStreamingMaskAndHeal(
  text: string,
  fencedLines: ReadonlySet<number>,
): string {
  if (fencedLines.size === 0) {
    const masked = maskStreamingPreMdxText(text)
    const healed = healStreamingMarkdownTail(masked).healedText
    return holdbackPendingThreadPillTail(healed, fencedLines)
  }

  const lines = text.split('\n')
  const runs: Array<{ fenced: boolean; lines: string[] }> = []
  for (let i = 0; i < lines.length; i++) {
    const fenced = fencedLines.has(i)
    const prev = runs[runs.length - 1]
    if (prev && prev.fenced === fenced) {
      prev.lines.push(lines[i]!)
    } else {
      runs.push({ fenced, lines: [lines[i]!] })
    }
  }

  const transformed: string[] = []
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r]!
    const runText = run.lines.join('\n')
    if (run.fenced) {
      transformed.push(runText)
      continue
    }
    const isLastRun = r === runs.length - 1
    if (isLastRun) {
      const masked = maskStreamingPreMdxText(runText)
      const healed = healStreamingMarkdownTail(masked).healedText
      transformed.push(holdbackPendingThreadPillTail(healed))
    } else {
      const maskedWithNl = maskStreamingPreMdxText(`${runText}\n`)
      transformed.push(
        maskedWithNl.endsWith('\n') ? maskedWithNl.slice(0, -1) : maskedWithNl,
      )
    }
  }
  return transformed.join('\n')
}

/**
 * Projects a Markdown string (finalized or live streaming) into structured,
 * crash-safe `CanonicalDisplaySegment[]` plus a compact `plainPreview`.
 */
export function projectMarkdownDisplaySegments(
  rawText: string,
  options: DisplayProjectionOptions,
  sharedSeenKeys?: Set<string>,
): DisplayProjectionResult {
  const hasExternalCards = Boolean(options.projectCards?.length)
  if (!rawText?.trim() && !hasExternalCards) {
    return { displaySegments: [], plainPreview: '' }
  }

  const baseId = options.baseId
  const streaming = options.streaming === true
  const maxInlineSourceBytes =
    options.maxInlineSourceBytes ?? MAX_ARTIFACT_INLINE_SOURCE_BYTES
  const maxPreviewChars =
    options.maxPreviewChars ?? DEFAULT_PLAIN_PREVIEW_MAX_CHARS
  const normalized = (rawText ?? '').replace(/\r\n?/g, '\n')
  const working = streaming
    ? holdbackIncompleteFenceTail(normalized)
    : normalized

  if (!working.trim()) {
    if (!hasExternalCards) {
      return { displaySegments: [], plainPreview: '' }
    }
    const seenKeys = sharedSeenKeys ?? new Set<string>()
    const displaySegments: CanonicalDisplaySegment[] = []
    let projIdx = 0
    appendExternalProjectCards(
      displaySegments,
      options.projectCards,
      seenKeys,
      baseId,
      () => projIdx++,
    )
    return {
      displaySegments,
      plainPreview: buildPlainPreviewFromSegments(
        displaySegments,
        maxPreviewChars,
      ),
    }
  }

  const seenKeys = sharedSeenKeys ?? new Set<string>()
  const displaySegments: CanonicalDisplaySegment[] = []
  let proseIdx = 0
  let codeIdx = 0
  let mdxIdx = 0
  let artIdx = 0
  let projIdx = 0

  // 1. Full-message allowlisted Intelligent UI MDX fast gate (ignoring container-nested fences).
  if (
    (working.includes('<vela-js') || /<[A-Z]/.test(working)) &&
    hasVelaMdxSignal(stripContainerFencedLines(working))
  ) {
    displaySegments.push({
      kind: 'mdx',
      id: `${baseId}:mdx:${mdxIdx++}`,
      source: working,
      mode: 'mdx',
      isClosed: isMdxSourceClosed(working, streaming),
    })
    appendExternalProjectCards(
      displaySegments,
      options.projectCards,
      seenKeys,
      baseId,
      () => projIdx++,
    )
    return {
      displaySegments,
      plainPreview: buildPlainPreviewFromSegments(
        displaySegments,
        maxPreviewChars,
      ),
    }
  }

  // 2. Structural container-aware split into prose and fenced code chunks.
  const chunks = scanMarkdownChunks(working)
  const messageRefDefs = collectMessageRefDefs(chunks)
  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx]!
    if (chunk.kind === 'fence') {
      if (chunk.lang === 'vela-ui') {
        displaySegments.push({
          kind: 'mdx',
          id: `${baseId}:mdx:${mdxIdx++}`,
          source: chunk.body,
          mode: 'fenced',
          isClosed: chunk.isClosed,
        })
        continue
      }

      if (isProjectCardFenceLanguage(chunk.lang)) {
        if (streaming && !chunk.isClosed) continue
        const card = parseProjectCardFence(chunk.lang, chunk.body)
        if (card) {
          const dedupeKey = projectCardDedupeKey(card)
          if (!dedupeKey || !seenKeys.has(dedupeKey)) {
            if (dedupeKey) seenKeys.add(dedupeKey)
            displaySegments.push({
              kind: 'project_inline',
              id: `${baseId}:proj:${projIdx++}`,
              inline: card,
            })
          }
          continue
        }
      }

      const artifactCard = classifyFencedBlockToArtifact({
        artifactId: `${baseId}:art:${artIdx}`,
        language: chunk.lang,
        body: chunk.body,
        isClosed: chunk.isClosed,
        isStreaming: streaming,
        maxInlineSourceBytes,
      })
      if (artifactCard) {
        artIdx++
        displaySegments.push({
          kind: 'artifact_card',
          id: artifactCard.artifactId,
          card: artifactCard,
        })
      } else {
        displaySegments.push({
          kind: 'code',
          id: `${baseId}:code:${codeIdx++}`,
          lang: chunk.lang,
          code: chunk.body,
          isClosed: chunk.isClosed,
        })
      }
      continue
    }

    // Prose chunk: raw HTML/SVG extraction, streaming tail heal/mask, Open Artifacts,
    // `[[thread:<id>]]` pills, dense-text guard, and math/currency protection.
    const isTailChunk = streaming && cIdx === chunks.length - 1
    const rawPieces = extractRawUnfencedDocuments(chunk.text, {
      baseId,
      isStreaming: streaming,
      maxInlineSourceBytes,
      nextArtifactOrdinal: () => artIdx++,
      fencedLines: chunk.fencedLines,
    })

    for (let pIdx = 0; pIdx < rawPieces.length; pIdx++) {
      const piece = rawPieces[pIdx]!
      if (piece.kind === 'artifact_card') {
        displaySegments.push({
          kind: 'artifact_card',
          id: piece.card.artifactId,
          card: piece.card,
        })
        continue
      }

      let text = piece.text
      const isTailPiece = isTailChunk && pIdx === rawPieces.length - 1
      let activeFencedLines =
        rawPieces.length === 1
          ? chunk.fencedLines
          : collectContainerFencedLineIndices(text)

      if (isTailPiece) {
        const held = applyStreamingMaskAndHeal(text, activeFencedLines)
        if (held !== text) {
          text = held
          activeFencedLines = collectContainerFencedLineIndices(text)
        }
      }

      if (!text.trim()) continue

      const oaCards = extractOpenArtifactCardsFromProse(
        text,
        baseId,
        seenKeys,
        activeFencedLines,
      )
      const pillPieces = splitProseWithThreadPills(text, activeFencedLines)

      for (const sub of pillPieces) {
        if (sub.kind === 'thread_pill') {
          displaySegments.push({
            kind: 'project_inline',
            id: `${baseId}:proj:${projIdx++}`,
            inline: sub.inline,
          })
          continue
        }

        const subFencedLines =
          pillPieces.length === 1
            ? activeFencedLines
            : collectContainerFencedLineIndices(sub.text)
        const guarded = splitSafeProseAndDenseCards(sub.text, {
          baseId,
          maxInlineSourceBytes,
          nextArtifactOrdinal: () => artIdx++,
          fencedLines: subFencedLines,
          messageRefDefs,
          dropStandaloneRefDefs:
            chunks.length > 1 || rawPieces.length > 1 || pillPieces.length > 1,
        })

        const prevSeg = displaySegments[displaySegments.length - 1]
        const leadingPillBreak =
          pillPieces.length > 1 &&
          prevSeg?.kind === 'project_inline' &&
          prevSeg.inline.kind === 'thread_pill'
            ? (sub.text.match(/^\n{1,2}/)?.[0] ?? '')
            : ''
        let appliedLeadingBreak = false
        for (const safe of guarded) {
          if (safe.kind === 'artifact_card') {
            displaySegments.push({
              kind: 'artifact_card',
              id: safe.card.artifactId,
              card: safe.card,
            })
            continue
          }
          const protectedProse = protectProseMathAndCurrency(
            safe.markdown,
            safe.fencedLines,
          )
          const trimmedMd = trimProseSegment(protectedProse.markdown)
          if (!trimmedMd) continue
          const finalMd =
            !appliedLeadingBreak && leadingPillBreak
              ? `${leadingPillBreak}${trimmedMd}`
              : trimmedMd
          appliedLeadingBreak = true
          displaySegments.push({
            kind: 'prose',
            id: `${baseId}:prose:${proseIdx++}`,
            markdown: finalMd,
            ...(protectedProse.hasMath ? { hasMath: true } : {}),
          })
        }
      }

      for (const oaCard of oaCards) {
        displaySegments.push({
          kind: 'artifact_card',
          id: oaCard.artifactId,
          card: oaCard,
        })
      }
    }
  }

  appendExternalProjectCards(
    displaySegments,
    options.projectCards,
    seenKeys,
    baseId,
    () => projIdx++,
  )

  return {
    displaySegments,
    plainPreview: buildPlainPreviewFromSegments(
      displaySegments,
      maxPreviewChars,
    ),
  }
}

function appendExternalProjectCards(
  out: CanonicalDisplaySegment[],
  cards: readonly CanonicalProjectInline[] | undefined,
  seenKeys: Set<string>,
  baseId: string,
  nextProjIdx: () => number,
): void {
  if (!cards?.length) return
  for (const card of cards) {
    const key = projectCardDedupeKey(card)
    if (key && seenKeys.has(key)) continue
    if (key) seenKeys.add(key)
    out.push({
      kind: 'project_inline',
      id: `${baseId}:proj:${nextProjIdx()}`,
      inline: card,
    })
  }
}

export function collectTurnTools(
  msg: Message,
  turnSegments: readonly CanonicalTurnSegment[],
): MessageToolCall[] {
  const out: MessageToolCall[] = []
  const seen = new Set<string>()
  for (const seg of turnSegments) {
    if (seg.kind !== 'steps') continue
    for (const item of seg.group.items) {
      if (item.kind === 'tool' && !seen.has(item.tool.id)) {
        seen.add(item.tool.id)
        out.push(item.tool)
      }
    }
  }
  for (const tool of msg.tools ?? []) {
    if (!seen.has(tool.id)) {
      seen.add(tool.id)
      out.push(tool)
    }
  }
  return out
}

export type ProjectMessageDisplayOptions = {
  workspaceCwd?: string
  maxInlineSourceBytes?: number
  maxPreviewChars?: number
  projectCards?: readonly CanonicalProjectInline[]
}

export type ProjectedMessageDisplay = {
  displayText?: string
  displaySegments?: CanonicalDisplaySegment[]
  plainPreview: string
}

/**
 * Projects a canonical turn (`user`, `system`, or `assistant`) at the host
 * boundary:
 * - `user`: keeps wire `msg.text` intact while computing clean `displayText`
 *   (via `stripUiTurnContract`) and `plainPreview`.
 * - `assistant`: projects answer markdown segments + tool-derived deliverables
 *   (MCP Apps, Open Artifacts, Workspace/Office-ZIP files, and Projects cards)
 *   into `displaySegments` and compact `plainPreview`.
 */
export function projectMessageDisplayTurn(
  msg: Message,
  turnSegments: readonly CanonicalTurnSegment[],
  options: ProjectMessageDisplayOptions = {},
): ProjectedMessageDisplay {
  const maxPreviewChars =
    options.maxPreviewChars ?? DEFAULT_PLAIN_PREVIEW_MAX_CHARS

  if (msg.role === 'user') {
    const normalized = normalizeUserTurnDisplay(msg.text, maxPreviewChars)
    return {
      displayText: normalized.displayText,
      plainPreview: normalized.plainSummary,
    }
  }

  if (msg.role === 'system') {
    return {
      displayText: msg.text,
      plainPreview: truncatePlainText(
        stripMarkdownToPlain(msg.text, maxPreviewChars),
        maxPreviewChars,
      ),
    }
  }

  const maxInlineSourceBytes =
    options.maxInlineSourceBytes ?? MAX_ARTIFACT_INLINE_SOURCE_BYTES
  const seenKeys = new Set<string>()
  const displaySegments: CanonicalDisplaySegment[] = []

  for (const seg of turnSegments) {
    if (seg.kind !== 'markdown') continue
    const projected = projectMarkdownDisplaySegments(
      seg.text,
      {
        baseId: seg.id,
        streaming: false,
        maxInlineSourceBytes,
        maxPreviewChars,
        workspaceCwd: options.workspaceCwd,
      },
      seenKeys,
    )
    displaySegments.push(...projected.displaySegments)
  }

  const tools = collectTurnTools(msg, turnSegments)
  const toolArtifacts = extractToolArtifactCards(tools, msg.id, seenKeys, {
    workspaceCwd: options.workspaceCwd,
    maxInlineSourceBytes,
  })
  for (const card of toolArtifacts) {
    displaySegments.push({
      kind: 'artifact_card',
      id: card.artifactId,
      card,
    })
  }

  const toolProjectCards = extractProjectCardsFromTools(tools, seenKeys)
  let projExtraIdx = 0
  for (const card of toolProjectCards) {
    displaySegments.push({
      kind: 'project_inline',
      id: `${msg.id}:tool:proj:${projExtraIdx++}`,
      inline: card,
    })
  }
  appendExternalProjectCards(
    displaySegments,
    options.projectCards,
    seenKeys,
    `${msg.id}:host`,
    () => projExtraIdx++,
  )

  let plainPreview = buildPlainPreviewFromSegments(
    displaySegments,
    maxPreviewChars,
  )
  if (!plainPreview) {
    for (let i = turnSegments.length - 1; i >= 0; i--) {
      const seg = turnSegments[i]!
      if (seg.kind !== 'steps') continue
      const commentary = [...seg.group.items]
        .reverse()
        .find((item) => item.kind === 'commentary')
      if (commentary && commentary.kind === 'commentary') {
        plainPreview = truncatePlainText(
          stripMarkdownToPlain(commentary.text, maxPreviewChars),
          maxPreviewChars,
        )
        if (plainPreview) break
      }
      if (seg.group.summaryLabel) {
        plainPreview = seg.group.summaryLabel
        break
      }
    }
  }

  return {
    displaySegments,
    plainPreview,
  }
}

/** Projects a live streaming `HerdrLivePreview` text buffer into `displaySegments` and `plainPreview`. */
export function projectLivePreviewDisplay(
  text: string | null,
  options: {
    terminal: string
    turn: number
    streaming?: boolean
    maxInlineSourceBytes?: number
    maxPreviewChars?: number
  },
): {
  displaySegments?: CanonicalDisplaySegment[]
  plainPreview?: string
} {
  if (text === null) return {}
  if (!text.trim()) {
    return { displaySegments: [], plainPreview: '' }
  }
  const projected = projectMarkdownDisplaySegments(text, {
    baseId: `live:${options.terminal}:${options.turn}`,
    streaming: options.streaming ?? true,
    maxInlineSourceBytes: options.maxInlineSourceBytes,
    maxPreviewChars: options.maxPreviewChars,
  })
  return {
    displaySegments: projected.displaySegments,
    plainPreview: projected.plainPreview,
  }
}
