/**
 * Container-aware Markdown structural chunk splitter built directly on the
 * CommonMark blockquote/list/4-column-tab state machine in
 * `streaming-fence-holdback.ts`.
 *
 * - Extracts top-level fenced code blocks cleanly with `lang`, `info`, `body`, `isClosed`.
 * - Preserves small container-nested fences (`> ```...``` `, list-nested fences)
 *   inside their enclosing `prose` chunk while recording their line indices in
 *   `fencedLines` so `[[thread:...]]`, math/currency, Open Artifacts URLs, and
 *   MDX detection never misfire on quoted/list code.
 * - Offloads oversized container-nested fences that exceed safe iOS inline limits
 *   to standalone fence chunks so `artifact_card` extraction stays crash-proof.
 */

import {
  createContainerFenceState,
  stepContainerFenceLine,
} from '../streaming-fence-holdback.ts'
import {
  exceedsSafeInlineCodeBounds,
  measureSourceStats,
} from './artifact-classify.ts'

export type ScannedMarkdownChunk =
  | {
      readonly kind: 'prose'
      readonly text: string
      readonly fencedLines: ReadonlySet<number>
    }
  | {
      readonly kind: 'fence'
      readonly lang: string
      readonly info: string
      readonly body: string
      readonly isClosed: boolean
      readonly containerDepth: number
    }

function parseFenceLanguage(info: string): string {
  const first = info.trim().split(/\s+/, 1)[0] ?? ''
  return first.toLowerCase()
}

/**
 * Replaces every line inside any top-level or container-nested code fence with
 * an empty line so `hasVelaMdxSignal` never false-triggers on fenced examples
 * nested inside blockquotes or list items.
 */
export function stripContainerFencedLines(source: string): string {
  if (!source.includes('```') && !source.includes('~~~')) return source
  const lines = source.split('\n')
  const state = createContainerFenceState()
  const out = new Array<string>(lines.length)
  for (let i = 0; i < lines.length; i++) {
    const step = stepContainerFenceLine(state, lines[i]!)
    out[i] = step.kind === 'prose' ? lines[i]! : ''
  }
  return out.join('\n')
}

/** Returns line indices inside any container-aware code fence in `text`. */
export function collectContainerFencedLineIndices(
  text: string,
): ReadonlySet<number> {
  if (!text.includes('```') && !text.includes('~~~')) return new Set()
  const lines = text.split('\n')
  const state = createContainerFenceState()
  const indices = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    const step = stepContainerFenceLine(state, lines[i]!)
    if (step.kind !== 'prose') indices.add(i)
  }
  return indices
}

/** Splits Markdown into ordered `prose` and `fence` chunks with container-aware fence semantics. */
export function scanMarkdownChunks(source: string): ScannedMarkdownChunk[] {
  if (!source) return []
  const lines = source.split('\n')
  const state = createContainerFenceState()
  const chunks: ScannedMarkdownChunk[] = []

  let proseLines: string[] = []
  let proseFencedLines = new Set<number>()

  type PendingFence = {
    lang: string
    info: string
    containerDepth: number
    rawLines: string[]
    bodyLines: string[]
  }
  let activeFence: PendingFence | null = null

  const flushProse = () => {
    if (proseLines.length === 0) return
    const text = proseLines.join('\n')
    const fenced = proseFencedLines
    proseLines = []
    proseFencedLines = new Set<number>()
    if (text.trim().length > 0) {
      chunks.push({ kind: 'prose', text, fencedLines: fenced })
    }
  }

  const finalizeActiveFence = (isClosed: boolean) => {
    if (!activeFence) return
    const fence = activeFence
    activeFence = null
    const body = fence.bodyLines.join('\n')

    if (fence.containerDepth === 0) {
      flushProse()
      chunks.push({
        kind: 'fence',
        lang: fence.lang,
        info: fence.info,
        body,
        isClosed,
        containerDepth: 0,
      })
      return
    }

    // Container-nested fence (`>` blockquote or list): stay inside enclosing prose
    // when within safe inline bounds, or offload as a standalone heavy fence chunk.
    if (exceedsSafeInlineCodeBounds(measureSourceStats(body))) {
      flushProse()
      chunks.push({
        kind: 'fence',
        lang: fence.lang,
        info: fence.info,
        body,
        isClosed,
        containerDepth: fence.containerDepth,
      })
      return
    }

    const startIdx = proseLines.length
    for (let k = 0; k < fence.rawLines.length; k++) {
      proseFencedLines.add(startIdx + k)
      proseLines.push(fence.rawLines[k]!)
    }
  }

  for (const rawLine of lines) {
    const step = stepContainerFenceLine(state, rawLine)

    if (step.kind === 'fence-open') {
      if (activeFence) finalizeActiveFence(true)
      if (step.containerDepth === 0) flushProse()
      activeFence = {
        lang: parseFenceLanguage(step.info),
        info: step.info,
        containerDepth: step.containerDepth,
        rawLines: [rawLine],
        bodyLines: [],
      }
      continue
    }

    if (step.kind === 'fence-body') {
      if (activeFence) {
        activeFence.rawLines.push(rawLine)
        activeFence.bodyLines.push(
          activeFence.containerDepth === 0 ? rawLine : step.inner,
        )
      }
      continue
    }

    if (step.kind === 'fence-close') {
      if (activeFence) {
        activeFence.rawLines.push(rawLine)
        finalizeActiveFence(true)
      }
      continue
    }

    if (step.closedPriorFence && activeFence) {
      finalizeActiveFence(true)
    }
    proseLines.push(rawLine)
  }

  if (activeFence) finalizeActiveFence(false)
  flushProse()

  return chunks
}
