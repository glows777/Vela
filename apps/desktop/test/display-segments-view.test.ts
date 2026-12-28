import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { extractMarkdownCodeFences } from '../src/renderer/artifacts/artifact-discovery.ts'
import { AssistantBody } from '../src/renderer/components/assistant-body.tsx'
import {
  canRenderDisplaySegments,
  DisplaySegmentsView,
} from '../src/renderer/components/display-segments-view.tsx'
import { HerdrLivePreviewLeaf } from '../src/renderer/herdr/herdr-live-preview-turn.tsx'
import { HerdrRevealStore } from '../src/renderer/herdr/use-herdr-streaming-reveal.ts'
import type { Message } from '../src/shared/bridge.ts'
import { extractDeliverablePaths } from '../src/shared/display-projection/artifact-deliverables.ts'
import {
  projectLivePreviewDisplay,
  projectMarkdownDisplaySegments,
} from '../src/shared/display-projection/index.ts'
import type { CanonicalDisplaySegment } from '../src/shared/display-projection/types.ts'
import { projectCanonicalTurns } from '../src/shared/herdr-projectors/turn-merge.ts'

describe('Slice 1 (#1308): Desktop DisplaySegmentsView, AssistantBody & HerdrLivePreviewLeaf', () => {
  test('AssistantBody renders standalone turns from host displaySegments without ProjectInlineContext', () => {
    const msg: Message = {
      id: 'm-standalone-1',
      sessionId: 's-1',
      role: 'assistant',
      text: 'Summary paragraph.\n\n```ts\nconst answer = 42\n```',
      thinking: 'Inspecting state before answering.',
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [turn] = projectCanonicalTurns([msg])
    expect(turn?.displaySegments?.length).toBeGreaterThan(0)

    const html = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: msg,
        displaySegments: turn!.displaySegments,
      }),
    )

    // Renders host-projected DisplaySegmentsView AND preserves ThinkingBlock!
    expect(html).toContain('data-display-segments="true"')
    expect(html).toContain('Summary paragraph.')
    expect(html).toContain('const')
    expect(html).toContain('answer')
    expect(html).toContain('vela-thinking-wrap')
    expect(html).toContain('Thought')
  })

  test('AssistantBody preserves ActivityStepBlock process rollup alongside projected answer displaySegments', () => {
    const msg: Message = {
      id: 'm-rollup-1',
      sessionId: 's-2',
      role: 'assistant',
      text: 'Final answer with summary.',
      tools: [
        {
          id: 't-bash',
          name: 'bash',
          input: { command: 'bun run build' },
          output: 'ok',
          status: 'done',
          durationMs: 420,
        },
      ],
      blocks: [
        { type: 'tool', id: 't-bash' },
        { type: 'text', text: 'Final answer with summary.' },
      ],
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [turn] = projectCanonicalTurns([msg], { workspaceCwd: '/workspace' })

    const html = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: msg,
        displaySegments: turn!.displaySegments,
      }),
    )

    expect(html).toContain('data-display-segments="true"')
    expect(html).toContain('Final answer with summary.')
  })

  test('AssistantBody never duplicates pre-tool non-commentary text on [text, tool, text] or answerless [text, tool] turns', () => {
    // 1. Single-message [text, tool, text] turn
    const interleavedMsg: Message = {
      id: 'm-interleaved',
      sessionId: 's-interleaved',
      role: 'assistant',
      text: 'Final post-tool answer.',
      tools: [
        {
          id: 't-check',
          name: 'bash',
          input: { command: 'ls' },
          output: 'ok',
          status: 'done',
        },
      ],
      blocks: [
        { type: 'text', text: 'PRE_TOOL_UNIQUE_MARKER' },
        { type: 'tool', id: 't-check' },
        { type: 'text', text: 'POST_TOOL_FINAL_ANSWER' },
      ],
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [interleavedTurn] = projectCanonicalTurns([interleavedMsg])
    const interleavedHtml = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: interleavedMsg,
        displaySegments: interleavedTurn!.displaySegments,
        defaultRollupOpen: true,
      }),
    )
    expect(interleavedHtml.split('PRE_TOOL_UNIQUE_MARKER').length - 1).toBe(1)
    expect(interleavedHtml.split('POST_TOOL_FINAL_ANSWER').length - 1).toBe(1)

    // 2. Answerless single-message [text, tool] turn
    const answerlessMsg: Message = {
      id: 'm-answerless',
      sessionId: 's-answerless',
      role: 'assistant',
      text: 'ANSWERLESS_PRE_TOOL_MARKER',
      tools: [
        {
          id: 't-run',
          name: 'bash',
          input: { command: 'pwd' },
          output: '/tmp',
          status: 'done',
        },
      ],
      blocks: [
        { type: 'text', text: 'ANSWERLESS_PRE_TOOL_MARKER' },
        { type: 'tool', id: 't-run' },
      ],
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [answerlessTurn] = projectCanonicalTurns([answerlessMsg])
    const answerlessHtml = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: answerlessMsg,
        displaySegments: answerlessTurn!.displaySegments,
        defaultRollupOpen: true,
      }),
    )
    expect(answerlessHtml.split('ANSWERLESS_PRE_TOOL_MARKER').length - 1).toBe(
      1,
    )
  })

  test('AssistantBody preserves order when thinking appears after a text block', () => {
    const msg: Message = {
      id: 'm-post-think',
      sessionId: 's-post-think',
      role: 'assistant',
      text: 'FIRST_TEXT_BLOCK',
      blocks: [
        { type: 'text', text: 'FIRST_TEXT_BLOCK' },
        { type: 'thinking', text: 'Trailing reflection.' },
      ],
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [turn] = projectCanonicalTurns([msg])
    const html = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: msg,
        displaySegments: turn!.displaySegments,
      }),
    )
    const firstIdx = html.indexOf('FIRST_TEXT_BLOCK')
    const thinkIdx = html.indexOf('vela-thinking-wrap')
    expect(firstIdx).toBeGreaterThan(-1)
    expect(thinkIdx).toBeGreaterThan(firstIdx)
    expect(html).not.toContain('data-display-segments="true"')
  })

  test('AssistantBody falls back cleanly when an inline artifact_card is truncated at 16 KB', () => {
    const hugeBody = Array.from(
      { length: 400 },
      (_, i) => `export const line_${i} = "${'x'.repeat(50)}"`,
    ).join('\n')
    const md = `Intro\n\n\`\`\`ts\n${hugeBody}\n\`\`\``
    const projected = projectMarkdownDisplaySegments(md, {
      baseId: 'm-trunc',
      streaming: false,
    })
    expect(canRenderDisplaySegments(projected.displaySegments)).toBe(false)

    const msg: Message = {
      id: 'm-trunc',
      sessionId: 's-trunc',
      role: 'assistant',
      text: md,
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const html = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: msg,
        displaySegments: projected.displaySegments,
      }),
    )
    // Falls back to ReplyText so the full >16KB code block is never truncated on Desktop.
    expect(html).not.toContain('data-display-segments="true"')
    expect(html).toContain('line_399')
  })

  test('HerdrLivePreviewLeaf avoids mid-stream flip when reducedMotion=false and uses displaySegments on settling or reducedMotion', () => {
    const rawPreviewText = 'Streaming reply\n\n```ts\nconst x = 1\n```'
    const projected = projectLivePreviewDisplay(rawPreviewText, {
      terminal: 't-live',
      turn: 1,
      streaming: true,
    })

    // 1. Reduced-motion caught-up preview => renders DisplaySegmentsView
    const reducedStore = new HerdrRevealStore()
    reducedStore.sync({
      sessionKey: 't-live',
      loading: false,
      loadingEarlier: false,
      revalidating: false,
      silentSyncSeq: 0,
      committedMessageId: null,
      committedText: '',
      livePreviewText: rawPreviewText,
      livePreviewThinking: null,
      livePreviewPhase: 'streaming',
      following: true,
      reducedMotion: true,
      selecting: false,
      hidden: false,
      nowMs: 1000,
    })
    const reducedHtml = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store: reducedStore,
        phase: 'streaming',
        source: 'transcript',
        rawPreviewText,
        displaySegments: projected.displaySegments,
        assistantLabel: 'Vela',
        showHeader: true,
        runId: 'run-1',
        sessionId: 't-live',
      }),
    )
    expect(reducedHtml).toContain('data-display-segments="true"')
    expect(reducedHtml).toContain('Streaming reply')

    // 2. Active streaming with reducedMotion=false => stays on ReplyText (no mid-stream remount flip)
    const activeStreamStore = new HerdrRevealStore()
    activeStreamStore.sync({
      sessionKey: 't-live-2',
      loading: false,
      loadingEarlier: false,
      revalidating: false,
      silentSyncSeq: 0,
      committedMessageId: null,
      committedText: '',
      livePreviewText: rawPreviewText,
      livePreviewThinking: null,
      livePreviewPhase: 'streaming',
      following: true,
      reducedMotion: false,
      selecting: false,
      hidden: false,
      nowMs: 1000,
    })
    const activeStreamHtml = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store: activeStreamStore,
        phase: 'streaming',
        source: 'transcript',
        rawPreviewText,
        displaySegments: projected.displaySegments,
        assistantLabel: 'Vela',
        showHeader: true,
        runId: 'run-2',
        sessionId: 't-live-2',
      }),
    )
    expect(activeStreamHtml).not.toContain('data-display-segments="true"')
    expect(activeStreamHtml).toContain('Streaming reply')

    // 3. Settling phase with reducedMotion=false and caught-up text => switches cleanly to DisplaySegmentsView
    const settlingHtml = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store: activeStreamStore,
        phase: 'settling',
        source: 'transcript',
        rawPreviewText,
        displaySegments: projected.displaySegments,
        assistantLabel: 'Vela',
        showHeader: true,
        runId: 'run-2',
        sessionId: 't-live-2',
      }),
    )
    expect(settlingHtml).toContain('data-display-segments="true"')
    expect(settlingHtml).toContain('Streaming reply')
  })

  test('Host projectMessageDisplayTurn never emits unverified prose filenames as workspace artifact_cards; shared extractDeliverablePaths filters exclusions before capping', () => {
    const msg: Message = {
      id: 'm-unverified',
      sessionId: 's-unverified',
      role: 'assistant',
      text: 'Deleted `old-summary.md` and checked `exports/hypothetical.pdf`.',
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [turn] = projectCanonicalTurns([msg], { workspaceCwd: '/workspace' })
    const wsCards = (turn!.displaySegments ?? []).filter(
      (s) =>
        s.kind === 'artifact_card' &&
        Boolean(s.card.previewRef?.startsWith('workspace:')),
    )
    expect(wsCards).toHaveLength(0)

    // Shared container-aware extractDeliverablePaths ignores quoted fences and filters excludePaths BEFORE capping at 6.
    const proseWithSeven = [
      'Files: `exports/a.pdf`, `exports/b.pdf`, `exports/c.pdf`, `exports/d.pdf`, `exports/e.pdf`, `exports/f.pdf`, `exports/g.pdf`.',
      '',
      '> Quoted fence ignored:',
      '> ```ts',
      '> const x = "exports/quoted-fake.pdf"',
      '> ```',
    ].join('\n')
    const extracted = extractDeliverablePaths(
      proseWithSeven,
      '/workspace',
      new Set(['exports/a.pdf']),
    )
    expect(extracted.map((d) => d.relPath)).toEqual([
      'exports/b.pdf',
      'exports/c.pdf',
      'exports/d.pdf',
      'exports/e.pdf',
      'exports/f.pdf',
      'exports/g.pdf',
    ])
  })

  test('artifact-discovery extractMarkdownCodeFences uses container-aware fence scanner', () => {
    const md = [
      '> Quoted example:',
      '> ```html',
      '> <div class="quoted">small</div>',
      '> ```',
      '',
      '```html',
      '<!doctype html><html><body><h1>Real</h1></body></html>',
      '```',
    ].join('\n')
    const fences = extractMarkdownCodeFences(md)
    expect(fences).toHaveLength(1)
    expect(fences[0]!.content).toContain('<h1>Real</h1>')
  })

  test('DisplaySegmentsView renders dense-prose offload (:text:) and fenced code segments directly', () => {
    const segments: CanonicalDisplaySegment[] = [
      { kind: 'prose', id: 's:prose:0', markdown: 'Hello **world**' },
      {
        kind: 'code',
        id: 's:code:0',
        lang: 'ts',
        code: 'export const ok = true',
        isClosed: true,
      },
      {
        kind: 'artifact_card',
        id: 's:text:0',
        card: {
          artifactId: 's:text:0',
          kind: 'code',
          title: 'Large Text Output',
          language: 'text',
          lineCount: 1,
          byteLength: 18,
          previewRef: 'inline:s:text:0',
          inlineSource: 'Dense prose fallback',
        },
      },
    ]
    const html = renderToStaticMarkup(
      createElement(DisplaySegmentsView, { segments, sessionId: 's-1' }),
    )
    expect(html).toContain('<strong>world</strong>')
    expect(html).toContain('vela-code-block')
    expect(html).toContain('Dense prose fallback')
  })

  test('AssistantBody preserves leading 4-space CommonMark indented code blocks via host displaySegments', () => {
    const indentedCode = '    const first = 1\n    const second = 2'
    const msg: Message = {
      id: 'm-indented-code',
      sessionId: 's-indented',
      role: 'assistant',
      text: indentedCode,
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [turn] = projectCanonicalTurns([msg])
    expect(turn!.displaySegments).toEqual([
      {
        kind: 'prose',
        id: 'm-indented-code:md:0:prose:0',
        markdown: indentedCode,
      },
    ])

    const html = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: msg,
        displaySegments: turn!.displaySegments,
      }),
    )
    expect(html).toContain('data-display-segments="true"')
    expect(html).toContain('vela-code-block')
    expect(html).toContain('const first = 1')
    expect(html).toContain('const second = 2')
  })
})
