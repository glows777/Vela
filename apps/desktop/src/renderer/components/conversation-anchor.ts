/**
 * Pure DOM reading-anchor helpers for `Conversation`:
 * captures the topmost visible message/Markdown block while scrolled up (`!following`)
 * and resolves cross-page merged-turn anchor IDs (`data-reading-ids`).
 */

export type ReadingAnchor = {
  id?: string
  run?: string
  previous?: Set<string>
  offset: number
  bottomOffset: number
  block?: {
    element: WeakRef<Element>
    source?: string
    index: number
    fromEnd: number
    offset: number
  }
}

const READING_BLOCKS_SELECTOR = '[data-reading-text] > *'

export function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

/** Serialize merged source message IDs for `data-reading-ids` cross-page anchor fallback. */
export function serializeReadingIds(
  ids: readonly string[] | undefined,
): string | undefined {
  return ids && ids.length > 1 ? JSON.stringify(ids) : undefined
}

function readingIdsContain(raw: string | undefined, id: string): boolean {
  if (!raw) return false
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      return Array.isArray(parsed) && parsed.includes(id)
    } catch {
      return false
    }
  }
  return raw.split(' ').includes(id)
}

/**
 * Resolve a reading anchor row by primary `data-reading-id`, falling back to
 * `data-reading-ids` when an earlier page prepends steps into a merged assistant turn
 * (changing its primary id from `step_k` to `step_1`).
 */
export function findReadingRow(
  node: ParentNode,
  id: string,
): { row: HTMLElement; matchedByMergedId: boolean } | null {
  const direct = node.querySelector<HTMLElement>(
    `[data-reading-id="${escapeAttrValue(id)}"]`,
  )
  if (direct) return { row: direct, matchedByMergedId: false }
  const merged = node.querySelectorAll<HTMLElement>('[data-reading-ids]')
  for (const el of merged) {
    if (readingIdsContain(el.dataset.readingIds, id)) {
      return { row: el, matchedByMergedId: true }
    }
  }
  return null
}

export function isInsideScrollableDescendantUpward(
  target: EventTarget | null,
  boundary: HTMLElement,
): boolean {
  let el = target instanceof HTMLElement ? target : null
  while (el && el !== boundary) {
    if (el.scrollHeight > el.clientHeight + 1 && el.scrollTop > 0) {
      const overflowY = getComputedStyle(el).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll') return true
    }
    el = el.parentElement
  }
  return false
}

function isAnchorableReadingBlock(el: Element): boolean {
  const liveWindow = el.closest<HTMLElement>('.vela-step-live-window')
  if (liveWindow && liveWindow.dataset.full !== 'true') return false
  const collapsible = el.closest<HTMLElement>('.vela-collapsible')
  if (collapsible && collapsible.dataset.open === 'false') return false
  return true
}

/** Returns top-level Markdown blocks eligible for outer scroll anchoring (excluding clipped live windows and closed disclosures). */
export function queryAnchorableReadingBlocks(row: ParentNode): Element[] {
  return Array.from(row.querySelectorAll(READING_BLOCKS_SELECTOR)).filter(
    isAnchorableReadingBlock,
  )
}

function firstVisible<T extends Element>(
  elements: ArrayLike<T>,
  top: number,
  bottom: number,
): { element: T; index: number; rect: DOMRect } | undefined {
  let low = 0
  let high = elements.length
  let rect: DOMRect | undefined
  while (low < high) {
    const mid = (low + high) >>> 1
    const candidate = elements[mid]!.getBoundingClientRect()
    if (candidate.bottom <= top) low = mid + 1
    else {
      high = mid
      rect = candidate
    }
  }
  const element = elements[low]
  if (!element || !rect || rect.top >= bottom) return
  return { element, index: low, rect }
}

function visibleBlock(
  row: HTMLElement,
  top: number,
  bottom: number,
): ReadingAnchor['block'] {
  const blocks = queryAnchorableReadingBlocks(row)
  const hit = firstVisible(blocks, top, bottom)
  if (!hit) return
  return {
    element: new WeakRef(hit.element),
    source: hit.element.getAttribute('data-source') ?? undefined,
    index: hit.index,
    fromEnd: Math.max(0, blocks.length - 1 - hit.index),
    offset: hit.rect.top - top,
  }
}

// Native groups add or remove the turn header outside an individual message.
export function readingTop(row: HTMLElement): number {
  const body = row.querySelector(':scope > [data-turn-header] + *')
  return (body ?? row).getBoundingClientRect().top
}

/** Track the first visible message, including the individual parts of a native reply. */
export function captureReadingAnchor(
  node: HTMLElement,
): ReadingAnchor | undefined {
  const top = node.getBoundingClientRect().top
  const bottom = top + node.clientHeight
  const hit = firstVisible(
    node.querySelectorAll<HTMLElement>('[data-reading-id],[data-streaming]'),
    top,
    bottom,
  )
  if (!hit) return
  const row = hit.element
  const id = row.dataset.readingId
  const run = row.dataset.run
  const previous =
    !id && run
      ? new Set(
          Array.from(
            node.querySelectorAll<HTMLElement>(
              `[data-run="${escapeAttrValue(run)}"][data-reading-id]`,
            ),
            (el) => el.dataset.readingId!,
          ),
        )
      : undefined
  return {
    id,
    run,
    previous,
    offset: readingTop(row) - top,
    bottomOffset: row.getBoundingClientRect().bottom - top,
    block: visibleBlock(row, top, bottom),
  }
}

export function readingAnchorTarget(
  row: HTMLElement,
  anchor: ReadingAnchor,
  matchedByMergedId: boolean,
): number {
  const block = anchor.block
  if (block) {
    let element = block.element.deref()
    if (
      !element ||
      !row.contains(element) ||
      !isAnchorableReadingBlock(element)
    ) {
      const blocks = queryAnchorableReadingBlocks(row)
      if (matchedByMergedId) {
        const tailIdx = blocks.length - 1 - block.fromEnd
        if (tailIdx >= 0 && tailIdx < blocks.length) block.index = tailIdx
        element = blocks[block.index]
      } else if (block.source) {
        const matches = blocks.filter(
          (el) => el.getAttribute('data-source') === block.source,
        )
        if (matches.length === 1) {
          block.index = blocks.indexOf(matches[0]!)
          element = matches[0]
        } else {
          element = undefined
        }
      } else {
        element = blocks[block.index]
      }
      if (element) block.element = new WeakRef(element)
    }
    if (element) return element.getBoundingClientRect().top - block.offset
  }
  if (matchedByMergedId) {
    return row.getBoundingClientRect().bottom - anchor.bottomOffset
  }
  return readingTop(row) - anchor.offset
}
