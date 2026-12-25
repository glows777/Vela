import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  COPY_SWEEP_DURATION_MS,
  prefersReducedMotion,
} from '../src/renderer/components/copy-sweep.ts'
import { StandardCodeBlock } from '../src/renderer/components/standard-code-block.tsx'
import {
  classifyDeliverableKind,
  extractDeliverablePaths,
} from '../src/renderer/herdr/herdr-file-cards.tsx'
import {
  extractHerdrSubagents,
  HerdrSubagentPill,
  stripSubagentAnsi,
} from '../src/renderer/herdr/herdr-subagent-pill.tsx'
import {
  computeHerdrTurnDurationMs,
  formatWorkedDividerLabel,
  HerdrWorkedDivider,
  isMultiStepAssistantTurn,
  WORKED_DIVIDER_MIN_MS,
} from '../src/renderer/herdr/herdr-worked-divider.tsx'
import { applyLocalePreference } from '../src/renderer/i18n.tsx'
import type { DisplayMessage } from '../src/renderer/session/native-replies.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

afterEach(() => {
  applyLocalePreference('en', undefined, false)
})

function makeTerminal(
  address = 'main-1',
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: address,
    title: 'Claude',
    labels: {},
    argv: ['claude'],
    cwd: '/tmp/workspace',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1001,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'working', app: 'claude' },
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('HerdrSubagentPill', () => {
  test('extracts subagents from Task/Agent/invoke_subagent tool calls and child Herdr terminals', () => {
    const parent = makeTerminal('claude-main')
    const child = makeTerminal('claude-child', {
      parent: 'claude-main',
      title: 'Perf audit child',
      status: { state: 'working', app: 'codex' },
    })
    const snapshot: HerdrSnapshot = {
      connected: true,
      reconnecting: false,
      error: null,
      features: [],
      machines: [],
      terminals: [parent, child],
      docs: [],
      seen: {},
      pinned: [],
      templates: [],
    }
    const messages: DisplayMessage[] = [
      {
        id: 'a1',
        sessionId: 'claude-main',
        role: 'assistant',
        text: 'Running checks in parallel.',
        createdAt: '2026-12-25T00:00:00.000Z',
        tools: [
          {
            id: 't-sub-1',
            name: 'Task',
            input: {
              description: 'Inspect test flakes',
              subagent_type: 'Explore',
              prompt: 'Check flaky tests in apps/desktop',
            },
            output: 'Found 0 flaky tests.',
            status: 'done',
            durationMs: 8_400,
          },
          {
            id: 't-sub-2',
            name: 'default_api:invoke_subagent',
            input: {
              title: 'Verify ZIP security limits',
              agent: 'security',
            },
            status: 'running',
          },
        ],
      },
    ]

    const extracted = extractHerdrSubagents(
      messages,
      true,
      snapshot,
      parent.address,
    )
    expect(extracted).toHaveLength(3)
    expect(extracted.map((item) => [item.title, item.status])).toEqual([
      ['Inspect test flakes', 'done'],
      ['Verify ZIP security limits', 'running'],
      ['Perf audit child', 'running'],
    ])

    const html = renderToStaticMarkup(
      createElement(HerdrSubagentPill, {
        terminal: parent,
        messages,
        isWorking: true,
        snapshot,
      }),
    )
    expect(html).toContain('data-herdr-subagent-pill="true"')
    expect(html).toContain('data-running-count="2"')
    expect(html).toContain('2 subagents running')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(HerdrSubagentPill, {
        terminal: parent,
        messages,
        isWorking: true,
        snapshot,
      }),
    )
    expect(zhHtml).toContain('2 个子代理运行中')
  })

  test('strips ANSI CSI/OSC/charset sequences from child terminal logs and guards live-tail effect & Escape handler', () => {
    const rawScreen =
      '\x1b]7501;state=working;app=claude\x07' +
      '\x1b]0;Worker Title\x1b\\' +
      '\x1b[1;32m✓\x1b[0m \x1b(BTests passed: \x1b[38;5;208m42\x1b[0m\n' +
      '中文日志 intact\x18!'
    expect(stripSubagentAnsi(rawScreen)).toBe(
      '✓ Tests passed: 42\n中文日志 intact!',
    )
    expect(stripSubagentAnsi('plain output')).toBe('plain output')

    const src = readFileSync(
      resolve(import.meta.dir, '../src/renderer/herdr/herdr-subagent-pill.tsx'),
      'utf8',
    )
    // Polling useEffect must key strictly on primitive IDs/flags (never on the mutable `selected` object).
    expect(src).toContain(
      '[open, activeSelectedId, selectedChildAddr, selectedRunning]',
    )
    expect(src).not.toContain(
      '[open, selected, selectedChildAddr, selectedRunning',
    )
    // Escape and layered Cmd+W are delegated to the IME-safe shared overlay stack.
    expect(src).toContain('useOverlayLayer({')
    expect(src).toContain('data-overlay-layer="dialog"')
  })
})

describe('HerdrFileCards deliverable extraction', () => {
  test('extracts deliverables inside workspace and rejects source code, URLs, and traversal paths', () => {
    expect(classifyDeliverableKind('exports/q4-report.pdf')).toBe('pdf')
    expect(classifyDeliverableKind('data/metrics.xlsx')).toBe('spreadsheet')
    expect(classifyDeliverableKind('data/table.csv')).toBe('spreadsheet')
    expect(classifyDeliverableKind('decks/launch.pptx')).toBe('presentation')
    expect(classifyDeliverableKind('docs/spec.docx')).toBe('document')
    expect(classifyDeliverableKind('dist/release.tar.gz')).toBe('archive')
    expect(classifyDeliverableKind('media/demo.mp4')).toBe('media')
    expect(classifyDeliverableKind('reports/weekly.md')).toBe('report')
    expect(classifyDeliverableKind('src/index.ts')).toBeNull()
    expect(classifyDeliverableKind('README.md')).toBeNull()

    const reply = [
      'Generated deliverables:',
      '- Financial sheet at `exports/q4-summary.xlsx`',
      '- Final deck [Launch Slides](/tmp/workspace/decks/launch.pptx)',
      '- Archive at dist/artifacts.zip and report at `reports/audit.html`',
      '- Ignored outside path `/etc/passwd`, traversal `../secret.pdf`, code `src/app.ts`, and URL https://example.com/a.pdf',
      '```ts',
      'const ignoredInFence = "exports/not-mentioned.pdf"',
      '```',
    ].join('\n')

    const extracted = extractDeliverablePaths(reply, '/tmp/workspace')
    expect(extracted).toEqual([
      {
        relPath: 'exports/q4-summary.xlsx',
        name: 'q4-summary.xlsx',
        kind: 'spreadsheet',
      },
      {
        relPath: 'decks/launch.pptx',
        name: 'launch.pptx',
        kind: 'presentation',
      },
      {
        relPath: 'dist/artifacts.zip',
        name: 'artifacts.zip',
        kind: 'archive',
      },
      {
        relPath: 'reports/audit.html',
        name: 'audit.html',
        kind: 'report',
      },
    ])
  })
})

describe('HerdrWorkedDivider', () => {
  test('renders quiet localized duration divider only for settled multi-step turns >= 5s', () => {
    expect(WORKED_DIVIDER_MIN_MS).toBe(5_000)
    expect(formatWorkedDividerLabel(83_000, 'en')).toBe('Worked for 1m 23s')
    expect(formatWorkedDividerLabel(83_000, 'zh-Hans')).toBe('已运行 1分23秒')
    expect(formatWorkedDividerLabel(12_000, 'en')).toBe('Worked for 12s')
    expect(formatWorkedDividerLabel(12_000, 'zh-Hans')).toBe('已运行 12秒')

    const messages: DisplayMessage[] = [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: 'Check build',
        createdAt: '2026-12-25T00:00:00.000Z',
      },
      {
        id: 'a-short',
        sessionId: 's1',
        role: 'assistant',
        text: 'Quick answer.',
        createdAt: '2026-12-25T00:00:10.000Z',
        durationMs: 10_000,
      },
      {
        id: 'u2',
        sessionId: 's1',
        role: 'user',
        text: 'Fix tests',
        createdAt: '2026-12-25T00:01:00.000Z',
      },
      {
        id: 'a-multi',
        sessionId: 's1',
        role: 'assistant',
        text: 'Fixed all tests.',
        createdAt: '2026-12-25T00:02:23.000Z',
        tools: [
          { id: 't1', name: 'read', status: 'done' },
          { id: 't2', name: 'bash', status: 'done' },
        ],
      },
      {
        id: 'a-under5s',
        sessionId: 's1',
        role: 'assistant',
        text: 'Done fast.',
        createdAt: '2026-12-25T00:02:25.000Z',
        durationMs: 3_200,
        tools: [{ id: 't3', name: 'read', status: 'done' }],
      },
    ]

    expect(isMultiStepAssistantTurn(messages[1]!)).toBe(false)
    expect(computeHerdrTurnDurationMs(messages, 1)).toBeNull()
    expect(isMultiStepAssistantTurn(messages[3]!)).toBe(true)
    expect(computeHerdrTurnDurationMs(messages, 3)).toBe(83_000)
    expect(computeHerdrTurnDurationMs(messages, 4)).toBeNull()

    const html = renderToStaticMarkup(
      createElement(HerdrWorkedDivider, { durationMs: 83_000 }),
    )
    expect(html).toContain('data-worked-divider="true"')
    expect(html).toContain('Worked for 1m 23s')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(HerdrWorkedDivider, { durationMs: 83_000 }),
    )
    expect(zhHtml).toContain('已运行 1分23秒')
  })
})

describe('mcCopySweep', () => {
  test('exports 320ms duration, handles SSR reduced-motion safely, and renders StandardCodeBlock cleanly', () => {
    expect(COPY_SWEEP_DURATION_MS).toBe(320)
    expect(typeof prefersReducedMotion()).toBe('boolean')

    const html = renderToStaticMarkup(
      createElement(
        StandardCodeBlock,
        { language: 'ts', source: 'const x = 1\n' },
        createElement('code', null, 'const x = 1\n'),
      ),
    )
    expect(html).toContain('vela-code-body')
    expect(html).not.toContain('data-copy-sweep="true"')
  })
})
