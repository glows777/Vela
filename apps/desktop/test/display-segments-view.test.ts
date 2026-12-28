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
      text: 'Final answer with `exports/q4.pdf`.',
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
        { type: 'text', text: 'Final answer with `exports/q4.pdf`.' },
      ],
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [turn] = projectCanonicalTurns([msg], { workspaceCwd: '/workspace' })

    // Host projection emits prose + workspace deliverable artifact_card for prose-mentioned PDF!
    const deliverableCard = turn!.displaySegments!.find(
      (s): s is Extract<CanonicalDisplaySegment, { kind: 'artifact_card' }> =>
        s.kind === 'artifact_card' && s.card.sourcePath === 'exports/q4.pdf',
    )
    expect(deliverableCard?.card).toMatchObject({
      kind: 'pdf',
      title: 'q4.pdf',
      previewRef: 'workspace:exports/q4.pdf',
    })

    const html = renderToStaticMarkup(
      createElement(AssistantBody, {
        message: msg,
        displaySegments: turn!.displaySegments,
      }),
    )

    expect(html).toContain('data-display-segments="true"')
    expect(html).toContain('Final answer with')
    expect(html).toContain('exports/q4.pdf')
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

  test('HerdrLivePreviewLeaf uses displaySegments when caught up and falls back mid-Layer-2 reveal', () => {
    const rawPreviewText = 'Streaming reply\n\n```ts\nconst x = 1\n```'
    const projected = projectLivePreviewDisplay(rawPreviewText, {
      terminal: 't-live',
      turn: 1,
      streaming: true,
    })

    // 1. Caught-up preview (reducedMotion=true => reveal.previewText === rawPreviewText)
    const caughtUpStore = new HerdrRevealStore()
    caughtUpStore.sync({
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
    const caughtUpHtml = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store: caughtUpStore,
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
    expect(caughtUpHtml).toContain('data-display-segments="true"')
    expect(caughtUpHtml).toContain('Streaming reply')

    // 2. Mid-Layer-2 reveal (previewText is a shorter prefix than rawPreviewText)
    const midRevealHtml = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store: caughtUpStore,
        phase: 'streaming',
        source: 'transcript',
        rawPreviewText: `${rawPreviewText} more trailing words`,
        displaySegments: projected.displaySegments,
        assistantLabel: 'Vela',
        showHeader: true,
        runId: 'run-1',
        sessionId: 't-live',
      }),
    )
    expect(midRevealHtml).not.toContain('data-display-segments="true"')
    expect(midRevealHtml).toContain('Streaming reply')
  })

  test('Host prose-deliverable extraction deduplicates with tool writes and ignores container-nested fences', () => {
    const msg: Message = {
      id: 'm-deliv',
      sessionId: 's-deliv',
      role: 'assistant',
      text: [
        'Generated `reports/q4-audit.html` and `exports/metrics.xlsx`.',
        '',
        '> Quoted fence should be ignored:',
        '> ```ts',
        '> const ignored = "exports/quoted-fake.pdf"',
        '> ```',
      ].join('\n'),
      tools: [
        {
          id: 't-write',
          name: 'write_file',
          input: {
            path: '/workspace/reports/q4-audit.html',
            content: '<!doctype html><h1>Q4 Audit</h1>',
          },
          status: 'done',
        },
      ],
      createdAt: '2026-12-28T00:00:00.000Z',
    }
    const [turn] = projectCanonicalTurns([msg], { workspaceCwd: '/workspace' })
    const wsCards = (turn!.displaySegments ?? [])
      .filter(
        (s): s is Extract<CanonicalDisplaySegment, { kind: 'artifact_card' }> =>
          s.kind === 'artifact_card' &&
          Boolean(s.card.previewRef?.startsWith('workspace:')),
      )
      .map((s) => s.card)

    // Tool-written reports/q4-audit.html keeps its inlineSource and is NOT duplicated by prose scan;
    // prose-only exports/metrics.xlsx is emitted; quoted-fake.pdf inside blockquote fence is ignored!
    expect(wsCards).toHaveLength(2)
    expect(wsCards[0]).toMatchObject({
      sourcePath: 'reports/q4-audit.html',
      kind: 'html',
      inlineSource: '<!doctype html><h1>Q4 Audit</h1>',
    })
    expect(wsCards[1]).toMatchObject({
      sourcePath: 'exports/metrics.xlsx',
      kind: 'spreadsheet',
    })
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
})
