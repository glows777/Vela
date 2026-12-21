import { afterEach, expect, test } from 'bun:test'
import { createElement, StrictMode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import { MessageView } from '../src/renderer/components/message.tsx'
import {
  isUnclaimedFocus,
  ThinkingBlock,
} from '../src/renderer/components/thinking-block.tsx'
import {
  claimThinkingFocus,
  clearThinkingHandoff,
  handOffThinkingOpen,
  LIVE_THINKING_BLOCK,
  releaseThinkingFocus,
  resetThinkingState,
  setThinkingOpen,
  takeThinkingFocus,
  takeThinkingHandoff,
  thinkingFocusClaim,
  thinkingHandoff,
  thinkingOpen,
} from '../src/renderer/components/thinking-state.ts'

afterEach(() => {
  resetThinkingState()
})

/** The reasoning toggle's `aria-expanded`, which is how a reader (and the driver) sees the state. */
function expandedAttribute(markup: string): string | undefined {
  return markup.match(/aria-expanded="(true|false)"/)?.[1]
}

const reasoning = 'Let me inspect the retry interval.'

function committed(sessionId: string, id: string) {
  return renderToStaticMarkup(
    createElement(MessageView, {
      message: {
        id,
        sessionId,
        role: 'assistant' as const,
        text: 'Answer body',
        createdAt: '2026-11-29T08:00:05.000Z',
        thinking: reasoning,
      },
    }),
  )
}

function live(sessionId: string) {
  return renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId,
      stream: {
        channel: 'local' as const,
        runId: 'run-1',
        text: 'Streaming the answer',
        thinking: reasoning,
        thinkingActive: true,
        tools: [],
      },
    }),
  )
}

test('opening one turn reasoning leaves the conversation other turns collapsed', () => {
  expect(expandedAttribute(committed('sess-1', 'm-turn-1'))).toBe('false')
  expect(expandedAttribute(committed('sess-1', 'm-turn-2'))).toBe('false')

  setThinkingOpen('sess-1', 'm-turn-1', true)
  expect(expandedAttribute(committed('sess-1', 'm-turn-1'))).toBe('true')
  expect(expandedAttribute(committed('sess-1', 'm-turn-2'))).toBe('false')
  expect(expandedAttribute(live('sess-1'))).toBe('false')

  // Collapsing the one the reader opened leaves the other one exactly as it was.
  setThinkingOpen('sess-1', 'm-turn-1', false)
  expect(expandedAttribute(committed('sess-1', 'm-turn-1'))).toBe('false')
  expect(expandedAttribute(committed('sess-1', 'm-turn-2'))).toBe('false')
})

test('an open reasoning block never leaks to another session', () => {
  setThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(thinkingOpen('sess-1', LIVE_THINKING_BLOCK)).toBe(true)
  expect(thinkingOpen('sess-2', LIVE_THINKING_BLOCK)).toBe(false)
  expect(expandedAttribute(live('sess-2'))).toBe('false')
  expect(expandedAttribute(committed('sess-2', 'm-other'))).toBe('false')
})

test('the turn that commits takes the reasoning the reader had open while it streamed', () => {
  const answer = 'm-answer'
  // What the live toggle does while the answer streams.
  setThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(expandedAttribute(live('sess-1'))).toBe('true')
  // The live turn goes away as its answer commits: it hands its state to the block that replaces it.
  handOffThinkingOpen(
    'sess-1',
    LIVE_THINKING_BLOCK,
    thinkingOpen('sess-1', LIVE_THINKING_BLOCK),
  )
  expect(thinkingHandoff('sess-1')).toBeGreaterThan(0)
  expect(takeThinkingHandoff('sess-1', answer)).toBe(true)
  expect(expandedAttribute(committed('sess-1', answer))).toBe('true')

  // Taken once, and the next run's reasoning starts collapsed instead of reopening itself.
  expect(thinkingHandoff('sess-1')).toBe(0)
  expect(thinkingOpen('sess-1', LIVE_THINKING_BLOCK)).toBe(false)
  expect(takeThinkingHandoff('sess-1', 'm-next-step')).toBe(false)
})

test('a collapsed live turn hands nothing over, and the reader can still close what it left', () => {
  handOffThinkingOpen('sess-1', LIVE_THINKING_BLOCK, false)
  expect(thinkingHandoff('sess-1')).toBe(0)
  expect(takeThinkingHandoff('sess-1', 'm-answer')).toBe(false)

  // A handoff the reader overrides is dropped, so nothing reopens behind their back.
  handOffThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(thinkingHandoff('sess-1')).toBeGreaterThan(0)
  setThinkingOpen('sess-1', 'm-later', true)
  expect(thinkingHandoff('sess-1')).toBe(0)
})

test('a handoff one run leaves unspent is dropped when the next live turn starts', () => {
  // A run that failed or was interrupted leaves the handoff behind, with nothing left to take it.
  setThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  handOffThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(thinkingHandoff('sess-1')).toBeGreaterThan(0)

  // The next turn starts: its live block clears the leftover, so its own answer is not reopened by
  // a choice the reader made in the run that died.
  clearThinkingHandoff('sess-1')
  expect(thinkingHandoff('sess-1')).toBe(0)
  expect(takeThinkingHandoff('sess-1', 'm-next-answer')).toBe(false)
  expect(thinkingOpen('sess-1', 'm-next-answer')).toBe(false)
})

test('keyboard focus is handed from the live toggle to the committed one, once and only in its session', () => {
  expect(thinkingFocusClaim('sess-1')).toBe(0)
  // The reader focuses the live toggle; the block that replaces its turn will re-check on notify.
  claimThinkingFocus('sess-1')
  expect(thinkingFocusClaim('sess-1')).toBeGreaterThan(0)
  expect(takeThinkingFocus('sess-2')).toBe(false)
  expect(takeThinkingFocus('sess-1')).toBe(true)
  // Taken once: a second block in the same conversation does not steal the focus again.
  expect(takeThinkingFocus('sess-1')).toBe(false)
  expect(thinkingFocusClaim('sess-1')).toBe(0)

  // The reader moved on to another control before the turn committed: nothing is pending.
  claimThinkingFocus('sess-1')
  releaseThinkingFocus('sess-1')
  expect(thinkingFocusClaim('sess-1')).toBe(0)
  expect(takeThinkingFocus('sess-1')).toBe(false)
})

test('isUnclaimedFocus treats body and Radix dialog fallback containers as unclaimed while preserving focus on real controls', () => {
  const prevDoc = globalThis.document
  const makeEl = (attrs: Record<string, string>, classes: string[] = []) =>
    ({
      getAttribute: (name: string) => attrs[name] ?? null,
      classList: { contains: (cls: string) => classes.includes(cls) },
    }) as unknown as Element
  const fakeBody = makeEl({})
  const fakeRoot = makeEl({})
  ;(globalThis as { document?: unknown }).document = {
    body: fakeBody,
    documentElement: fakeRoot,
  }
  try {
    expect(isUnclaimedFocus(null)).toBe(true)
    expect(isUnclaimedFocus(fakeBody)).toBe(true)
    expect(isUnclaimedFocus(fakeRoot)).toBe(true)
    expect(isUnclaimedFocus(makeEl({ role: 'dialog' }))).toBe(true)
    expect(isUnclaimedFocus(makeEl({ 'data-overlay-layer': 'dialog' }))).toBe(
      true,
    )
    expect(isUnclaimedFocus(makeEl({}, ['vela-sheet-content']))).toBe(true)
    expect(isUnclaimedFocus(makeEl({}))).toBe(false)
    expect(isUnclaimedFocus(makeEl({ 'data-role': 'composer' }))).toBe(false)
  } finally {
    ;(globalThis as { document?: unknown }).document = prevDoc
  }
})

function installMiniDom() {
  class MiniNode {
    childNodes: MiniNode[] = []
    parentNode: MiniNode | null = null
    attrs = new Map<string, string>()
    style: Record<string, unknown> = {
      setProperty: () => {},
      removeProperty: () => {},
    }
    nodeName: string
    tagName: string
    nodeType: number
    ownerDocument: unknown = null
    isConnected = false
    textContent = ''
    constructor(type: number, name: string) {
      this.nodeType = type
      this.nodeName = name
      this.tagName = name.toUpperCase()
    }
    setConnected(v: boolean) {
      this.isConnected = v
      for (const c of this.childNodes) c.setConnected(v)
    }
    appendChild(child: MiniNode) {
      return this.insertBefore(child, null)
    }
    insertBefore(child: MiniNode, ref: MiniNode | null) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      const idx = ref ? this.childNodes.indexOf(ref) : -1
      if (idx >= 0) this.childNodes.splice(idx, 0, child)
      else this.childNodes.push(child)
      child.setConnected(this.isConnected)
      return child
    }
    removeChild(child: MiniNode) {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) this.childNodes.splice(idx, 1)
      child.parentNode = null
      child.setConnected(false)
      return child
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v))
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null
    }
    removeAttribute(k: string) {
      this.attrs.delete(k)
    }
    hasAttribute(k: string) {
      return this.attrs.has(k)
    }
    addEventListener() {}
    removeEventListener() {}
    focus() {}
    get classList() {
      return { contains: () => false }
    }
    get className() {
      return this.attrs.get('class') ?? ''
    }
    set className(v: string) {
      this.attrs.set('class', v)
    }
    get firstChild() {
      return this.childNodes[0] ?? null
    }
  }
  const collect = (
    node: MiniNode,
    pred: (n: MiniNode) => boolean,
    out: MiniNode[] = [],
  ): MiniNode[] => {
    for (const c of node.childNodes) {
      if (pred(c)) out.push(c)
      collect(c, pred, out)
    }
    return out
  }
  const doc: Record<string, unknown> = {}
  const body = new MiniNode(1, 'body')
  body.isConnected = true
  const rootEl = new MiniNode(1, 'div')
  body.appendChild(rootEl)
  Object.assign(doc, {
    nodeType: 9,
    body,
    documentElement: body,
    activeElement: body,
    defaultView: globalThis,
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: (tag: string) => {
      const n = new MiniNode(1, tag)
      n.ownerDocument = doc
      return n
    },
    createElementNS: (_ns: string, tag: string) => {
      const n = new MiniNode(1, tag)
      n.ownerDocument = doc
      return n
    },
    createTextNode: (t: string) => {
      const n = new MiniNode(3, '#text')
      n.textContent = t
      n.ownerDocument = doc
      return n
    },
    createComment: (t: string) => {
      const n = new MiniNode(8, '#comment')
      n.textContent = t
      n.ownerDocument = doc
      return n
    },
    querySelectorAll: (sel: string) => {
      const m = sel.match(/^\[([^\]]+)\]$/)
      if (m) return collect(body, (n) => n.attrs.has(m[1]!))
      return []
    },
  })
  body.ownerDocument = doc
  rootEl.ownerDocument = doc
  return {
    doc,
    rootEl,
    buttonsIn: (node: MiniNode) =>
      collect(node, (n) => n.nodeName === 'button'),
  }
}

test('earlier committed turns never steal a later live turn handoff when live unmounts before committed mounts', async () => {
  const prevWin = (globalThis as { window?: unknown }).window
  const prevDoc = (globalThis as { document?: unknown }).document
  const prevNav = (globalThis as { navigator?: unknown }).navigator
  const prevIframe = (globalThis as { HTMLIFrameElement?: unknown })
    .HTMLIFrameElement
  const mini = installMiniDom()
  ;(globalThis as { window?: unknown }).window = globalThis
  ;(globalThis as { document?: unknown }).document = mini.doc
  ;(globalThis as { navigator?: unknown }).navigator = { userAgent: 'bun' }
  ;(globalThis as { HTMLIFrameElement?: unknown }).HTMLIFrameElement =
    function HTMLIFrameElement() {}
  const host = mini.rootEl
  const root = createRoot(host as unknown as Element)
  const renderApp = (turns: { id: string; live?: boolean }[]) => {
    const children: ReturnType<typeof createElement>[] = []
    for (const t of turns) {
      children.push(
        createElement(ThinkingBlock, {
          key: t.id,
          text: `Thought for ${t.id}`,
          active: Boolean(t.live),
          sessionId: 'sess-race',
          blockId: t.live ? LIVE_THINKING_BLOCK : t.id,
        }),
      )
    }
    flushSync(() => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement('div', null, ...children),
        ),
      )
    })
  }
  try {
    // 1. Turn 1 and Turn 2 commit (initially collapsed) and settle past initial mount.
    renderApp([{ id: 'm-1' }, { id: 'm-2' }])
    await new Promise((r) => setTimeout(r, 20))
    expect(
      mini.buttonsIn(host).map((b) => b.getAttribute('aria-expanded')),
    ).toEqual(['false', 'false'])

    // 2. Turn 3 streams live and the reader opens its reasoning toggle.
    renderApp([{ id: 'm-1' }, { id: 'm-2' }, { id: 'live-3', live: true }])
    setThinkingOpen('sess-race', LIVE_THINKING_BLOCK, true)
    await new Promise((r) => setTimeout(r, 20))
    expect(
      mini.buttonsIn(host).map((b) => b.getAttribute('aria-expanded')),
    ).toEqual(['false', 'false', 'true'])

    // 3. step_committed arrives before local message: Turn 3 live unmounts while only Turn 1 & 2 exist.
    renderApp([{ id: 'm-1' }, { id: 'm-2' }])
    await new Promise((r) => setTimeout(r, 20))
    expect(
      mini.buttonsIn(host).map((b) => b.getAttribute('aria-expanded')),
    ).toEqual(['false', 'false'])

    // 4. Local message commits Turn 3: Turn 3 adopts the handoff; Turn 1 & 2 stay collapsed.
    renderApp([{ id: 'm-1' }, { id: 'm-2' }, { id: 'm-3' }])
    await new Promise((r) => setTimeout(r, 20))
    expect(
      mini.buttonsIn(host).map((b) => b.getAttribute('aria-expanded')),
    ).toEqual(['false', 'false', 'true'])

    // 5. Conversely, if Turn 4 committed mounts 1 frame BEFORE Turn 4 live unmounts (Herdr preview),
    // Turn 4 still adopts when Turn 4 live unmounts in the same epoch while Turn 1..3 remain unchanged.
    renderApp([
      { id: 'm-1' },
      { id: 'm-2' },
      { id: 'm-3' },
      { id: 'live-4', live: true },
    ])
    setThinkingOpen('sess-race', LIVE_THINKING_BLOCK, true)
    await new Promise((r) => setTimeout(r, 20))
    renderApp([
      { id: 'm-1' },
      { id: 'm-2' },
      { id: 'm-3' },
      { id: 'm-4' },
      { id: 'live-4', live: true },
    ])
    await new Promise((r) => setTimeout(r, 20))
    renderApp([{ id: 'm-1' }, { id: 'm-2' }, { id: 'm-3' }, { id: 'm-4' }])
    await new Promise((r) => setTimeout(r, 20))
    expect(
      mini.buttonsIn(host).map((b) => b.getAttribute('aria-expanded')),
    ).toEqual(['false', 'false', 'true', 'true'])
  } finally {
    flushSync(() => root.unmount())
    await new Promise((r) => setTimeout(r, 20))
    ;(globalThis as { window?: unknown }).window = prevWin
    ;(globalThis as { document?: unknown }).document = prevDoc
    ;(globalThis as { navigator?: unknown }).navigator = prevNav
    ;(globalThis as { HTMLIFrameElement?: unknown }).HTMLIFrameElement =
      prevIframe
  }
})
