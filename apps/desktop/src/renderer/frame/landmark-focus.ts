/**
 * `F6` / `Shift+F6` (and `Cmd+F6` / `Cmd+Shift+F6`) landmark focus cycling
 * across the desktop shell's main regions:
 *   Sidebar <-> Active Chat / Composer <-> Right Workspace Drawer.
 */

export type FocusLandmark = 'sidebar' | 'content' | 'drawer'

const SIDEBAR_SELECTOR =
  'aside[data-vela-sidebar="true"]:not([data-collapsed="true"])'
const DRAWER_SELECTOR =
  'aside[data-vela-right-drawer="true"]:not([data-collapsed="true"]), aside[data-drawer-tab], aside[data-vela-threads-drawer="true"]'

const FOCUSABLE_SELECTOR = [
  'textarea:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"]):not([role="separator"])',
].join(', ')

function isVisibleElement(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false
  if (el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true') {
    return false
  }
  if (el.closest('[inert], [aria-hidden="true"], .hidden')) return false
  return true
}

function findSidebarElement(doc: Document): HTMLElement | null {
  const el = doc.querySelector(SIDEBAR_SELECTOR)
  return isVisibleElement(el) ? el : null
}

function findRightDrawerElement(doc: Document): HTMLElement | null {
  const nodes = doc.querySelectorAll(DRAWER_SELECTOR)
  for (const node of nodes) {
    if (isVisibleElement(node) && !node.matches(SIDEBAR_SELECTOR)) {
      return node
    }
  }
  return null
}

function findMainContentElement(doc: Document): HTMLElement | null {
  const main = doc.querySelector('main')
  return isVisibleElement(main) ? main : null
}

function focusSidebarTarget(sidebar: HTMLElement): boolean {
  const active = sidebar.querySelector<HTMLElement>(
    'button[aria-current="page"]:not([disabled])',
  )
  const target =
    (active && isVisibleElement(active) ? active : null) ??
    Array.from(sidebar.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
      (node) => isVisibleElement(node),
    )
  if (!target) return false
  target.scrollIntoView?.({ block: 'nearest' })
  target.focus()
  return true
}

function focusContentTarget(
  doc: Document,
  drawer: HTMLElement | null,
  sidebar: HTMLElement | null,
): boolean {
  const main = findMainContentElement(doc)
  if (!main) return false

  const isInMain = (node: HTMLElement) =>
    !drawer?.contains(node) &&
    !sidebar?.contains(node) &&
    isVisibleElement(node)

  // If Terminal main stage is visible, focus the active xterm textarea.
  const termTextarea = main.querySelector<HTMLElement>(
    '[data-terminal-visible="true"] .xterm-helper-textarea',
  )
  if (termTextarea && isInMain(termTextarea)) {
    termTextarea.focus()
    return true
  }

  // Prefer the main chat composer textarea outside any right drawer or sidebar.
  const textareas = main.querySelectorAll<HTMLTextAreaElement>(
    'textarea:not([disabled])',
  )
  for (const textarea of textareas) {
    if (isInMain(textarea)) {
      textarea.focus()
      return true
    }
  }

  const fallback = Array.from(
    main.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).find((node) => isInMain(node))
  if (fallback) {
    fallback.focus()
    return true
  }
  if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1')
  main.focus()
  return true
}

function focusDrawerTarget(drawer: HTMLElement): boolean {
  const preferred =
    drawer.querySelector<HTMLElement>(
      'textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), [role="tab"][aria-selected="true"]:not([disabled])',
    ) ??
    Array.from(drawer.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
      (node) =>
        node.getAttribute('role') !== 'separator' && isVisibleElement(node),
    )
  if (!preferred || !isVisibleElement(preferred)) return false
  preferred.focus()
  return true
}

function getAvailableLandmarks(doc: Document): FocusLandmark[] {
  const regions: FocusLandmark[] = []
  if (findSidebarElement(doc)) regions.push('sidebar')
  if (findMainContentElement(doc)) regions.push('content')
  if (findRightDrawerElement(doc)) regions.push('drawer')
  return regions
}

function detectActiveLandmark(doc: Document): FocusLandmark | null {
  const active = doc.activeElement
  if (active instanceof Node) {
    const sidebar = findSidebarElement(doc)
    if (sidebar?.contains(active)) return 'sidebar'
    const drawer = findRightDrawerElement(doc)
    if (drawer?.contains(active)) return 'drawer'
    const main = findMainContentElement(doc)
    if (main?.contains(active)) return 'content'
  }
  return null
}

/**
 * Cycles keyboard focus forward (`+1`, `F6`) or backward (`-1`, `Shift+F6`)
 * across visible landmarks. Returns the landmark focused, or `null` if none.
 */
export function cycleLandmarkFocus(
  direction: 1 | -1,
  doc: Document = document,
): FocusLandmark | null {
  const regions = getAvailableLandmarks(doc)
  if (regions.length === 0) return null
  const current = detectActiveLandmark(doc)
  const currentIndex = current ? regions.indexOf(current) : -1
  const drawer = findRightDrawerElement(doc)
  const sidebar = findSidebarElement(doc)

  for (let step = 0; step < regions.length; step += 1) {
    const idx =
      currentIndex >= 0
        ? (((currentIndex + direction * (step + 1)) % regions.length) +
            regions.length) %
          regions.length
        : direction > 0
          ? step
          : regions.length - 1 - step
    const target = regions[idx]!
    const ok =
      target === 'sidebar'
        ? Boolean(sidebar && focusSidebarTarget(sidebar))
        : target === 'drawer'
          ? Boolean(drawer && focusDrawerTarget(drawer))
          : focusContentTarget(doc, drawer, sidebar)
    if (ok) return target
  }
  return null
}
