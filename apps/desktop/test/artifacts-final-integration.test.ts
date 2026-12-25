import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import tokensJson from '../design/tokens.json'
import {
  extractToolMcpApp,
  parseMcpToolName,
} from '../src/main/artifacts/mcp-tool-meta.ts'
import {
  foldToolResults,
  mapStreamRuntimeEvent,
} from '../src/main/runtime-stream.ts'
import {
  discoverSessionArtifacts,
  isSubstantialInlineArtifact,
  matchInlineCodeArtifact,
} from '../src/renderer/artifacts/artifact-discovery.ts'
import {
  artifactFeedbackPath,
  artifactHasSourceCode,
  buildArtifactRegisterInput,
} from '../src/renderer/artifacts/artifact-types.ts'
import {
  prependHerdrOpenArtifactContext,
  resolveHerdrNativeOpenArtifactsBinding,
} from '../src/renderer/artifacts/herdr-artifacts-hook.ts'
import {
  applyOpenArtifactsReportToCards,
  findOpenArtifactAnchorMessageId,
} from '../src/renderer/artifacts/open-artifacts-filter.ts'
import {
  matchesOpenArtifactsSessionFilter,
  resolveOpenArtifactsHostId,
} from '../src/renderer/artifacts/open-artifacts-store.ts'
import type { Message, MessageToolCall } from '../src/shared/bridge.ts'
import { messagesStructurallyEqual } from '../src/shared/message-equal.ts'
import type { OpenArtifactsArtifactCard } from '../src/shared/open-artifacts.ts'

const desktopRoot = resolve(import.meta.dir, '..')

function makeMessage(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    sessionId: 'sess-final',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-20T14:00:00.000Z',
    ...overrides,
  }
}

describe('Final Integration: MCP App tool extraction & stream/history folding', () => {
  test('parseMcpToolName parses mcp__<server>__<tool> and rejects non-MCP tool names', () => {
    expect(parseMcpToolName('mcp__weather__forecast')).toEqual({
      server: 'weather',
      tool: 'forecast',
    })
    expect(parseMcpToolName('mcp__my_server__inspect__deep')).toEqual({
      server: 'my_server',
      tool: 'inspect__deep',
    })
    expect(parseMcpToolName('bash')).toBeUndefined()
    expect(parseMcpToolName('mcp__onlyserver')).toBeUndefined()
    expect(parseMcpToolName('mcp____notool')).toBeUndefined()
  })

  test('extractToolMcpApp extracts validated SEP-1865 metadata and drops invalid/oversized payloads', () => {
    const valid = extractToolMcpApp('mcp__analytics__inspect_metrics', {
      content: [{ type: 'text', text: 'Latency: 42ms' }],
      structuredContent: { p95Ms: 42 },
      _meta: {
        ui: {
          resourceUri: 'ui://analytics/dashboard.html',
          prefersBorder: true,
        },
      },
    })
    expect(valid).toEqual({
      server: 'analytics',
      tool: 'inspect_metrics',
      resourceUri: 'ui://analytics/dashboard.html',
      prefersBorder: true,
      toolResult: {
        content: [{ type: 'text', text: 'Latency: 42ms' }],
        structuredContent: { p95Ms: 42 },
      },
    })

    // Authoritative _meta.velaMcp preserves hyphenated and hash-truncated server/tool IDs
    const hyphenated = extractToolMcpApp(
      'mcp__my_server__inspect_metrics_a1b2c3d4',
      {
        content: [{ type: 'text', text: 'OK' }],
        _meta: {
          ui: { resourceUri: 'ui://my-server/dashboard.html' },
          velaMcp: { server: 'my-server', tool: 'inspect-metrics' },
        },
      },
    )
    expect(hyphenated).toEqual({
      server: 'my-server',
      tool: 'inspect-metrics',
      resourceUri: 'ui://my-server/dashboard.html',
      toolResult: {
        content: [{ type: 'text', text: 'OK' }],
      },
    })

    // Non-ui:// scheme is rejected
    expect(
      extractToolMcpApp('mcp__analytics__inspect_metrics', {
        content: [],
        _meta: { ui: { resourceUri: 'https://evil.example/app.html' } },
      }),
    ).toBeUndefined()

    // Non-MCP tool is ignored
    expect(
      extractToolMcpApp('read_file', {
        content: [],
        _meta: { ui: { resourceUri: 'ui://analytics/dashboard.html' } },
      }),
    ).toBeUndefined()

    // Oversized toolResult (>256 KiB) still keeps resourceUri but omits bloated inline toolResult
    const huge = extractToolMcpApp('mcp__analytics__inspect_metrics', {
      content: [{ type: 'text', text: 'x'.repeat(300_000) }],
      _meta: { ui: { resourceUri: 'ui://analytics/dashboard.html' } },
    })
    expect(huge).toEqual({
      server: 'analytics',
      tool: 'inspect_metrics',
      resourceUri: 'ui://analytics/dashboard.html',
    })
  })

  test('foldToolResults, mapStreamRuntimeEvent, and messagesEqual propagate mcpApp end-to-end', () => {
    const call: MessageToolCall = {
      id: 'call-1',
      name: 'mcp__analytics__inspect_metrics',
      input: { range: '24h' },
      status: 'running',
    }
    const byId = new Map<string, MessageToolCall>([[call.id, call]])
    foldToolResults(
      [
        {
          type: 'tool_result',
          toolCallId: 'call-1',
          toolName: 'mcp__analytics__inspect_metrics',
          output: { type: 'text', value: 'Latency: 42ms' },
        },
      ],
      byId,
      {
        id: 'tool-msg-1',
        details: {
          'call-1': {
            content: [{ type: 'text', text: 'Latency: 42ms' }],
            structuredContent: { p95Ms: 42 },
            _meta: {
              ui: {
                resourceUri: 'ui://analytics/dashboard.html',
                prefersBorder: false,
              },
            },
          },
        },
      },
    )
    expect(call.status).toBe('done')
    expect(call.mcpApp).toEqual({
      server: 'analytics',
      tool: 'inspect_metrics',
      resourceUri: 'ui://analytics/dashboard.html',
      prefersBorder: false,
      toolResult: {
        content: [{ type: 'text', text: 'Latency: 42ms' }],
        structuredContent: { p95Ms: 42 },
      },
    })

    // Live stream event path
    const streamEv = mapStreamRuntimeEvent({
      type: 'tool_finished',
      seq: 7,
      timestamp: '2026-12-20T14:00:01.000Z',
      sessionId: 'sess-final',
      runId: 'run-1',
      toolCallId: 'call-1',
      toolName: 'mcp__analytics__inspect_metrics',
      isError: false,
      durationMs: 120,
      result: 'Latency: 42ms',
      details: {
        content: [{ type: 'text', text: 'Latency: 42ms' }],
        _meta: { ui: { resourceUri: 'ui://analytics/dashboard.html' } },
      },
    })
    expect(streamEv?.type).toBe('tool_finished')
    if (streamEv?.type === 'tool_finished') {
      expect(streamEv.mcpApp?.resourceUri).toBe('ui://analytics/dashboard.html')
    }

    // messagesStructurallyEqual detects mcpApp additions cleanly
    const baseMsg = makeMessage('m1', {
      tools: [{ id: 'call-1', name: call.name, status: 'done' }],
    })
    const withAppMsg = makeMessage('m1', { tools: [call] })
    expect(messagesStructurallyEqual(baseMsg, withAppMsg)).toBe(false)
    expect(
      messagesStructurallyEqual(withAppMsg, structuredClone(withAppMsg)),
    ).toBe(true)
  })
})

describe('Final Integration: Unified discovery (JSX, Open Artifacts, MCP Apps) & contracts', () => {
  test('discovers inline JSX/TSX, MCP Apps, and session Open Artifacts with clean human titles and source rules', () => {
    const jsxCode = [
      "import { useState } from 'react'",
      'export default function ReleaseWidget() {',
      '  const [count, setCount] = useState(1)',
      '  return (',
      '    <section className="p-4">',
      '      <h1>Release Widget</h1>',
      '      <button onClick={() => setCount(count + 1)}>Count {count}</button>',
      '    </section>',
      '  )',
      '}',
    ].join('\n')

    expect(
      isSubstantialInlineArtifact('tsx', 'export const x = <span />'),
    ).toBe(false)

    const messages: Message[] = [
      makeMessage('a1', {
        text: `Here is a live widget:\n\n\`\`\`tsx\n${jsxCode}\n\`\`\``,
        tools: [
          {
            id: 'call-mcp-1',
            name: 'mcp__analytics__inspect_metrics',
            input: { env: 'prod' },
            status: 'done',
            mcpApp: {
              server: 'analytics',
              tool: 'inspect_metrics',
              resourceUri: 'ui://analytics/dashboard.html',
              prefersBorder: true,
              toolResult: {
                content: [{ type: 'text', text: 'OK' }],
                structuredContent: { ok: true },
              },
            },
          },
        ],
      }),
    ]

    const openArtifacts: OpenArtifactsArtifactCard[] = [
      {
        id: 'oa-roadmap-1',
        url: 'open-artifacts://artifact/oa-roadmap-1',
        title: 'Q4 Release Roadmap',
        type: 'deck',
        viewUrl: 'http://127.0.0.1:4321/a/oa-roadmap-1',
        publicUrl: null,
        thumbnail: null,
        updatedAt: '2026-12-20T14:05:00.000Z',
        session: 'vela:sess-final',
        workspace: '/repo',
      },
    ]

    const discovered = discoverSessionArtifacts(messages, {
      workspaceCwd: '/repo',
      sessionId: 'sess-final',
      openArtifacts,
    })

    expect(discovered.map((item) => item.kind)).toEqual([
      'jsx',
      'mcp-app',
      'open-artifacts',
    ])

    const [jsxItem, mcpItem, oaItem] = discovered
    expect(
      matchInlineCodeArtifact(discovered, {
        messageId: 'a1',
        language: 'tsx',
        source: jsxCode,
      })?.id,
    ).toBe(jsxItem!.id)
    expect(buildArtifactRegisterInput('session:sess-final', jsxItem!)).toEqual({
      scope: 'session:sess-final',
      title: jsxItem!.title,
      source: {
        kind: 'inline',
        messageId: 'a1',
        blockIndex: 0,
        language: 'tsx',
      },
      content: jsxCode,
    })
    expect(artifactHasSourceCode('jsx')).toBe(true)

    expect(mcpItem!.title).toBe('Inspect Metrics')
    expect(mcpItem!.title).not.toContain('mcp__')
    expect(mcpItem!.title).not.toContain('ui://')
    expect(mcpItem!.kindLabel).toBe('App')
    expect(artifactHasSourceCode('mcp-app')).toBe(false)
    expect(
      buildArtifactRegisterInput('session:sess-final', mcpItem!),
    ).toBeNull()
    expect(artifactFeedbackPath(mcpItem!)).toBeUndefined()

    expect(oaItem!.id).toBe('oa:oa-roadmap-1')
    expect(oaItem!.title).toBe('Q4 Release Roadmap')
    expect(oaItem!.kindLabel).toBe('Interactive')
    expect(oaItem!.messageId).toBe('a1')
    expect(artifactHasSourceCode('open-artifacts')).toBe(false)
    expect(buildArtifactRegisterInput('session:sess-final', oaItem!)).toBeNull()
    expect(
      resolveOpenArtifactsHostId(
        'open-artifacts://artifact/oa-roadmap-1?slide=2#notes',
        openArtifacts,
      ),
    ).toBe('oa:oa-roadmap-1')
    expect(
      resolveOpenArtifactsHostId('open-artifacts://artifact/oa-roadmap-1', [
        {
          ...openArtifacts[0]!,
          id: 'custom-card-id',
          url: 'open-artifacts://artifact/oa-roadmap-1',
        },
      ]),
    ).toBe('oa:custom-card-id')
  })

  test('IPC pop-out window guards exist across all three artifact IPC handlers and all new CSS vars are defined', () => {
    for (const rel of [
      'src/main/artifacts/ipc.ts',
      'src/main/artifacts/open-artifacts-ipc.ts',
      'src/main/artifacts/mcp-apps-ipc.ts',
    ]) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      expect(src).toContain('!isArtifactPopoutWindow(win)')
    }

    const definedTokens = new Set<string>(
      Object.keys(tokensJson.tokens).map((key) => `--${key}`),
    )
    for (const rel of [
      'src/renderer/artifacts/artifacts-panel.tsx',
      'src/renderer/artifacts/open-artifact-stage.tsx',
      'src/renderer/artifacts/mcp-app-stage.tsx',
      'src/renderer/artifacts/mcp-app-frame.tsx',
      'src/renderer/settings/settings-artifacts.tsx',
      'src/renderer/settings/integrations-link-row.tsx',
      'src/renderer/settings/settings-integrations.tsx',
      'src/renderer/settings/settings-integrations-skill.tsx',
      'src/renderer/settings/settings-integrations-hooks.tsx',
    ]) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      for (const match of src.matchAll(/var\((--vela-[a-z0-9-]+)\)/g)) {
        expect(definedTokens.has(match[1]!)).toBe(true)
      }
    }
  })

  test('suppresses Open Artifacts internal slide/artboard fragments while preserving standalone workspace HTML (#1103)', async () => {
    const cwd = '/Users/glows777/codes/wcg/Vela'
    const messages: Message[] = [
      makeMessage('m-slides', {
        text: 'Created 3-slide deck at http://127.0.0.1:4800/a/art_deck1',
        tools: [
          {
            id: 't-css',
            name: 'Write',
            input: {
              file_path: `${cwd}/artifacts/vela-desktop-介绍/project/deck.css`,
              content: ':root { --paper: #F7F4EC; }',
            },
            status: 'done',
          },
          {
            id: 't-cover',
            name: 'Write',
            input: {
              file_path: `${cwd}/artifacts/vela-desktop-介绍/project/slides/cover.html`,
              content:
                '<section id="cover" class="dark"><h1>Vela</h1></section>',
            },
            status: 'done',
          },
          {
            id: 't-arch',
            name: 'Write',
            input: {
              file_path: `${cwd}/artifacts/vela-desktop-介绍/project/slides/architecture.html`,
              content: '<section id="arch"><h2>Arch</h2></section>',
            },
            status: 'done',
          },
          {
            id: 't-comment-img',
            name: 'Write',
            input: {
              file_path: `${cwd}/artifacts/vela-desktop-介绍/_comments/pin-1.png`,
            },
            status: 'done',
          },
          {
            id: 't-standalone',
            name: 'Write',
            input: {
              file_path: `${cwd}/pricing.html`,
              content:
                '<!doctype html><html><body><h1>Pricing</h1></body></html>',
            },
            status: 'done',
          },
        ],
      }),
    ]

    // Even WITHOUT connected daemon openArtifacts (e.g. offline or remote Herdr session),
    // structural manifest + fragment detection drops internal slide/comment subfiles cleanly.
    const offlineItems = discoverSessionArtifacts(messages, {
      workspaceTarget: { kind: 'herdr', address: '100.75.47.115/t13f' },
      workspaceCwd: cwd,
    })
    expect(offlineItems.map((i) => i.title)).toEqual(['pricing.html'])

    // Ordinary repo deliverables under `history/` or beside generic `project/design-system.json`
    // MUST NEVER be falsely suppressed when the session has no Open Artifacts signals.
    const normalRepoMessages: Message[] = [
      makeMessage('m-normal-repo', {
        text: 'Updated timeline, diagram, and design system JSON.',
        tools: [
          {
            id: 't-hist',
            name: 'Write',
            input: {
              file_path: `${cwd}/history/timeline.html`,
              content: '<!doctype html><html><body>Timeline</body></html>',
            },
            status: 'done',
          },
          {
            id: 't-docs-hist',
            name: 'Write',
            input: {
              file_path: `${cwd}/docs/history/diagram.svg`,
              content: '<svg><circle r="10"/></svg>',
            },
            status: 'done',
          },
          {
            id: 't-ds',
            name: 'Write',
            input: {
              file_path: `${cwd}/my-app/project/design-system.json`,
              content: '{"tokens":{}}',
            },
            status: 'done',
          },
          {
            id: 't-app-page',
            name: 'Write',
            input: {
              file_path: `${cwd}/my-app/landing.html`,
              content: '<!doctype html><html><body>Landing</body></html>',
            },
            status: 'done',
          },
        ],
      }),
    ]
    const normalItems = discoverSessionArtifacts(normalRepoMessages, {
      workspaceTarget: { kind: 'herdr', address: 't1' },
      workspaceCwd: cwd,
    })
    expect(normalItems.map((i) => i.title)).toEqual([
      'timeline.html',
      'diagram.svg',
      'landing.html',
    ])

    // Remote Herdr addresses skip local Open Artifacts turn context completely.
    await expect(
      prependHerdrOpenArtifactContext('100.75.47.115/t13f', cwd, 'hello'),
    ).resolves.toBe('hello')

    // With a connected local Open Artifacts card carrying `root`, any file under `root`
    // (even standalone `index.html` inside a `page` artifact) is suppressed in favor of the OA card.
    const pageMessages: Message[] = [
      makeMessage('m-page', {
        tools: [
          {
            id: 't-oa-page',
            name: 'Write',
            input: {
              file_path: `${cwd}/artifacts/my-widget/index.html`,
              content: '<!doctype html><html><body>Widget</body></html>',
            },
            status: 'done',
          },
        ],
      }),
    ]
    const withOaCard = discoverSessionArtifacts(pageMessages, {
      workspaceTarget: { kind: 'herdr', address: 't1' },
      workspaceCwd: cwd,
      openArtifacts: [
        {
          id: 'art_widget1',
          url: 'open-artifacts://artifact/art_widget1',
          title: 'My Widget',
          type: 'page',
          viewUrl: 'http://127.0.0.1:4800/a/art_widget1',
          publicUrl: null,
          thumbnail: null,
          updatedAt: '2026-12-21T05:00:00Z',
          root: `${cwd}/artifacts/my-widget`,
          session: null,
          workspace: cwd,
        },
      ],
    })
    expect(withOaCard.map((i) => `${i.kind}:${i.title}`)).toEqual([
      'open-artifacts:My Widget',
    ])
  })

  test('matchesOpenArtifactsSessionFilter enforces strict native/Vela session ownership and eliminates cross-session leakage (#1112)', () => {
    const claudeCard: OpenArtifactsArtifactCard = {
      id: 'art_1',
      url: 'open-artifacts://artifact/art_1',
      title: 'Vela Desktop 介绍',
      type: 'slides',
      viewUrl: 'http://127.0.0.1:4800/a/art_1',
      publicUrl: null,
      thumbnail: null,
      updatedAt: '2026-12-21T05:00:00Z',
      root: '/Users/glows777/codes/wcg/Vela/artifacts/vela-desktop-介绍',
      ownerHarness: 'claude-code',
      session: '95e5fe04-646e-44d1-866f-a04ab3060c45',
      workspace: '/Users/glows777/codes/wcg/Vela',
    }
    // Exact native (harness, sessionId) binding matches.
    expect(
      matchesOpenArtifactsSessionFilter(claudeCard, 'herdr:t13f', {
        harness: 'claude-code',
        sessionId: '95e5fe04-646e-44d1-866f-a04ab3060c45',
      }),
    ).toBe(true)
    // Different engine or different sessionId in the same repo MUST NOT match.
    expect(
      matchesOpenArtifactsSessionFilter(claudeCard, 'herdr:t13d', {
        harness: 'antigravity',
        sessionId: 'other-agy-session',
      }),
    ).toBe(false)
    expect(
      matchesOpenArtifactsSessionFilter(claudeCard, 'herdr:t99', {
        harness: 'claude-code',
        sessionId: 'other-claude-session',
      }),
    ).toBe(false)
    // Unowned cards (session: null) are NOT blindly matched by ownership filter.
    expect(
      matchesOpenArtifactsSessionFilter(
        { ...claudeCard, ownerHarness: 'cli', session: null },
        'herdr:t13d',
      ),
    ).toBe(false)
    // Vela-owned cards match only their exact Vela/Herdr session key.
    expect(
      matchesOpenArtifactsSessionFilter(
        { ...claudeCard, ownerHarness: 'vela', session: 'herdr:t1' },
        'herdr:t1',
      ),
    ).toBe(true)
    expect(
      matchesOpenArtifactsSessionFilter(
        { ...claudeCard, ownerHarness: 'vela', session: 'herdr:t2' },
        'herdr:t1',
      ),
    ).toBe(false)
    expect(
      matchesOpenArtifactsSessionFilter(
        { ...claudeCard, ownerHarness: 'vela', session: 'vela:sess-42' },
        'herdr:t20',
        { harness: 'vela', sessionId: 'vela:sess-42' },
      ),
    ).toBe(true)

    // Repro exact image-6.png leakage: Antigravity session at cwd=/Users/glows777
    // must NEVER absorb Vela Desktop slides created in /Users/glows777/codes/wcg/Vela.
    const agyHomeMessages: Message[] = [
      makeMessage('m-agy-1', {
        text: 'Completed LockCaseQuery.tsx changes and committed 8ae5152.',
      }),
    ]
    const leakedCheck = discoverSessionArtifacts(agyHomeMessages, {
      workspaceTarget: { kind: 'herdr', address: 't13d' },
      workspaceCwd: '/Users/glows777',
      openArtifactsSessionKey: 'herdr:t13d',
      openArtifactsNativeBinding: {
        harness: 'antigravity',
        sessionId: 'agy-conv-t13d',
      },
      openArtifacts: [
        claudeCard,
        {
          ...claudeCard,
          id: 'art_unowned',
          url: 'open-artifacts://artifact/art_unowned',
          ownerHarness: 'cli',
          session: null,
        },
      ],
    })
    expect(leakedCheck).toEqual([])

    // Unowned card appears ONLY in a session that explicitly references its URL/path,
    // anchored directly under the referencing message (not blindly pinned to the last turn).
    const referencingMessages: Message[] = [
      makeMessage('m-turn-1', {
        text: 'Built the deck at http://127.0.0.1:4800/a/art_unowned for review.',
      }),
      makeMessage('m-turn-2', {
        text: 'Unrelated follow-up answer.',
      }),
    ]
    const unownedCard: OpenArtifactsArtifactCard = {
      ...claudeCard,
      id: 'art_unowned',
      url: 'open-artifacts://artifact/art_unowned',
      ownerHarness: 'cli',
      session: null,
    }
    expect(
      findOpenArtifactAnchorMessageId(
        referencingMessages,
        unownedCard,
        '/Users/glows777/codes/wcg/Vela',
      ),
    ).toBe('m-turn-1')
    const anchored = discoverSessionArtifacts(referencingMessages, {
      workspaceTarget: { kind: 'herdr', address: 't13f' },
      workspaceCwd: '/Users/glows777/codes/wcg/Vela',
      openArtifactsSessionKey: 'herdr:t13f',
      openArtifacts: [unownedCard],
    })
    expect(anchored).toHaveLength(1)
    expect(anchored[0]!.messageId).toBe('m-turn-1')

    // resolveHerdrNativeOpenArtifactsBinding maps all 5 engines cleanly.
    expect(
      resolveHerdrNativeOpenArtifactsBinding({
        kind: 'file',
        engine: 'claude',
        sessionId: 'c-1',
        source: 'pid',
      }),
    ).toEqual({ harness: 'claude-code', sessionId: 'c-1' })
    expect(
      resolveHerdrNativeOpenArtifactsBinding({
        kind: 'file',
        engine: 'codex',
        sessionId: 'x-1',
        source: 'lock',
      }),
    ).toEqual({ harness: 'codex', sessionId: 'x-1' })
    expect(
      resolveHerdrNativeOpenArtifactsBinding({
        kind: 'file',
        engine: 'agy',
        sessionId: 'a-1',
        source: 'lock',
      }),
    ).toEqual({ harness: 'antigravity', sessionId: 'a-1' })
    expect(
      resolveHerdrNativeOpenArtifactsBinding({
        kind: 'file',
        engine: 'pi',
        sessionId: 'p-1',
        source: 'pid',
      }),
    ).toEqual({ harness: 'pi', sessionId: 'p-1' })
    expect(
      resolveHerdrNativeOpenArtifactsBinding({
        kind: 'vela-rpc',
        engine: 'vela',
        sessionId: 'v-1',
        source: 'label',
      }),
    ).toEqual({ harness: 'vela', sessionId: 'vela:v-1' })
    expect(
      resolveHerdrNativeOpenArtifactsBinding({
        kind: 'unbound',
        engine: 'claude',
        reason: 'none',
      }),
    ).toBeUndefined()

    // Live artifact reports preserve `ownerHarness` through the renderer reducer (#1112 R1 fix).
    const updatedCards = applyOpenArtifactsReportToCards([], {
      ownerHarness: 'claude-code',
      session: '95e5fe04-646e-44d1-866f-a04ab3060c45',
      workspace: '/Users/glows777/codes/wcg/Vela',
      artifact: {
        id: 'art_live_1',
        url: 'open-artifacts://artifact/art_live_1',
        title: 'Live Claude Slides',
        type: 'slides',
        viewUrl: 'http://127.0.0.1:4800/a/art_live_1',
        publicUrl: null,
        thumbnail: null,
        updatedAt: '2026-12-21T06:30:00Z',
        root: '/Users/glows777/codes/wcg/Vela/artifacts/live',
      },
      change: 'updated',
    })
    expect(updatedCards).toHaveLength(1)
    expect(updatedCards[0]!.ownerHarness).toBe('claude-code')
    expect(
      matchesOpenArtifactsSessionFilter(updatedCards[0]!, 'herdr:t13f', {
        harness: 'claude-code',
        sessionId: '95e5fe04-646e-44d1-866f-a04ab3060c45',
      }),
    ).toBe(true)

    // Unowned card path/URL matching enforces strict boundaries (no `/slides/` substring or `art_1` -> `art_10` prefix leak).
    const narrowUnowned: OpenArtifactsArtifactCard = {
      ...claudeCard,
      id: 'art_1',
      url: 'open-artifacts://artifact/art_1',
      root: '/repo/vela/slides',
      ownerHarness: null,
      session: null,
      workspace: '/repo/vela',
    }
    expect(
      findOpenArtifactAnchorMessageId(
        [
          makeMessage('m-false-1', {
            text: 'Updated apps/desktop/src/slides/viewer.tsx and open-artifacts://artifact/art_10',
          }),
        ],
        narrowUnowned,
        '/repo/vela',
      ),
    ).toBeNull()
    expect(
      findOpenArtifactAnchorMessageId(
        [
          makeMessage('m-true-1', {
            text: 'Edited ./slides/cover.html',
          }),
        ],
        narrowUnowned,
        '/repo/vela',
      ),
    ).toBe('m-true-1')
  })
})
