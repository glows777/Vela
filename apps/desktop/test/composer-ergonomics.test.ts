import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import tokensJson from '../design/tokens.json'
import {
  recordComposerHistory,
  resetComposerHistoryForTest,
  stepComposerHistory,
} from '../src/renderer/components/composer-history.ts'
import { continueMarkdownList } from '../src/renderer/components/composer-mdlist.ts'
import {
  COMPOSER_STASH_MAX,
  deleteStash,
  formatStashSnippet,
  getStashEntries,
  popStash,
  pushStash,
  resetStashForTest,
} from '../src/renderer/components/composer-stash.ts'
import {
  applyMentionReplacement,
  detectActiveMention,
  filterMentionFiles,
  filterMentionSkills,
} from '../src/renderer/components/mention-trigger.ts'
import { classifyTypeFocusKeyDown } from '../src/renderer/components/use-composer-type-focus.ts'
import { detectHerdrUsageLimit } from '../src/renderer/herdr/herdr-usage-limit.tsx'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrSlashCommand,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
} from '../src/shared/herdr-model.ts'
import type { WorkspaceInspectorTarget } from '../src/shared/workspace-inspector.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

describe('Slice B3 pure ergonomics modules', () => {
  afterEach(() => {
    resetComposerHistoryForTest(true)
    resetStashForTest(true)
  })

  test('detects @ and $ mention triggers with boundary guards and ranks fuzzy candidates', () => {
    expect(
      detectActiveMention('@comp', 5, { file: true, skill: false }),
    ).toEqual({ sigil: '@', start: 0, end: 5, query: 'comp' })
    expect(
      detectActiveMention('inspect @src/app', 16, { file: true, skill: false }),
    ).toEqual({ sigil: '@', start: 8, end: 16, query: 'src/app' })
    // Email addresses must not trigger `@` mentions.
    expect(
      detectActiveMention('user@example.com', 16, { file: true, skill: false }),
    ).toBeNull()
    // `$` only triggers when Codex skills are enabled.
    expect(
      detectActiveMention('run $ship', 9, { file: true, skill: false }),
    ).toBeNull()
    expect(
      detectActiveMention('run $ship', 9, { file: true, skill: true }),
    ).toEqual({ sigil: '$', start: 4, end: 9, query: 'ship' })

    const files = filterMentionFiles(
      [
        'src/renderer/components/composer-stash.ts',
        'src/renderer/components/composer.tsx',
        'README.md',
        'docs/guide.md',
      ],
      'cmpr',
    )
    expect(files.map((item) => item.value)).toEqual([
      'src/renderer/components/composer.tsx',
      'src/renderer/components/composer-stash.ts',
    ])

    const skills = filterMentionSkills(
      [
        { name: 'ship-it', description: 'Open and verify PR' },
        { name: 'review-pr', description: 'Adversarial review' },
      ],
      'shp',
    )
    expect(skills.map((s) => s.value)).toEqual(['ship-it'])

    const replaced = applyMentionReplacement(
      'check @cmpr now',
      { sigil: '@', start: 6, end: 11, query: 'cmpr' },
      'src/renderer/components/composer.tsx',
    )
    expect(replaced.text).toBe(
      'check @src/renderer/components/composer.tsx now',
    )
    expect(replaced.caret).toBe(
      'check @src/renderer/components/composer.tsx '.length,
    )

    const replacedAtEnd = applyMentionReplacement(
      'run $sh',
      { sigil: '$', start: 4, end: 7, query: 'sh' },
      'ship-it',
    )
    expect(replacedAtEnd).toEqual({
      text: 'run $ship-it ',
      caret: 'run $ship-it '.length,
    })
  })

  test('walks bounded per-session prompt history on ArrowUp/ArrowDown while preserving in-progress drafts', () => {
    const box = 'herdr:t-hist'
    for (let i = 1; i <= 55; i++) {
      recordComposerHistory(box, `prompt ${i}`)
    }
    // Consecutive duplicates are ignored.
    recordComposerHistory(box, 'prompt 55')

    // ArrowUp on line 1 preserves in-progress draft.
    const s1 = stepComposerHistory(box, 'up', 'half typed', 4, 4)
    expect(s1).toEqual({ text: 'prompt 55', caret: 9 })

    // ArrowUp again walks to prompt 54.
    const s2 = stepComposerHistory(box, 'up', 'prompt 55', 9, 9)
    expect(s2).toEqual({ text: 'prompt 54', caret: 9 })

    // ArrowDown walks back to prompt 55 and then restores in-progress draft.
    const s3 = stepComposerHistory(box, 'down', 'prompt 54', 9, 9)
    expect(s3).toEqual({ text: 'prompt 55', caret: 9 })

    const s4 = stepComposerHistory(box, 'down', 'prompt 55', 9, 9)
    expect(s4).toEqual({ text: 'half typed', caret: 10 })

    // Ring buffer caps at 50 entries (oldest retained is prompt 6).
    let cur = ''
    let caret = 0
    for (let i = 0; i < 60; i++) {
      const next = stepComposerHistory(box, 'up', cur, caret, caret)
      if (!next) break
      cur = next.text
      caret = next.caret
    }
    expect(cur).toBe('prompt 6')

    // ArrowUp on line 2 of a multi-line draft does not hijack native cursor motion.
    expect(stepComposerHistory(box, 'up', 'line 1\nline 2', 10, 10)).toBeNull()
  })

  test('maintains bounded 20-item LIFO Prompt Stash with merge and delete', () => {
    for (let i = 1; i <= 25; i++) {
      pushStash(`draft ${i}`, 1_700_000_000_000 + i * 1000)
    }
    const all = getStashEntries()
    expect(all).toHaveLength(COMPOSER_STASH_MAX)
    expect(all[0]!.text).toBe('draft 25')
    expect(all[19]!.text).toBe('draft 6')

    const poppedEmpty = popStash(all[0]!.id, '')
    expect(poppedEmpty?.nextText).toBe('draft 25')

    const poppedWithDraft = popStash(all[1]!.id, 'existing text')
    expect(poppedWithDraft?.nextText).toBe('existing text\n\ndraft 24')

    expect(deleteStash(all[2]!.id)).toBe(true)
    expect(getStashEntries()).toHaveLength(17)
    expect(formatStashSnippet('line 1\n\n  line 2  ', 10)).toBe('line 1 lin…')
  })

  test('continues and exits Markdown bullet, ordered, and task lists on Shift+Enter', () => {
    expect(continueMarkdownList('- first item', 12, 12)).toEqual({
      text: '- first item\n- ',
      caret: 15,
    })
    expect(continueMarkdownList('  * nested', 10, 10)).toEqual({
      text: '  * nested\n  * ',
      caret: 15,
    })
    expect(continueMarkdownList('1. first', 8, 8)).toEqual({
      text: '1. first\n2. ',
      caret: 12,
    })
    expect(continueMarkdownList('- [x] done', 10, 10)).toEqual({
      text: '- [x] done\n- [ ] ',
      caret: 17,
    })
    // Empty marker clears cleanly.
    expect(continueMarkdownList('1. first\n2. ', 12, 12)).toEqual({
      text: '1. first\n',
      caret: 9,
    })
    expect(continueMarkdownList('- ', 2, 2)).toEqual({
      text: '',
      caret: 0,
    })
    // Plain prose returns null.
    expect(continueMarkdownList('just prose', 10, 10)).toBeNull()
  })

  test('classifies type-to-focus keydowns with strict IME, modal, editable, and terminal guards', () => {
    const base = {
      key: 'a',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      isComposing: false,
    }
    const stageCtx = {
      isMac: true,
      hasBlockingOverlay: false,
      inEditable: false,
      inTerminal: false,
      inStage: true,
    }

    expect(classifyTypeFocusKeyDown(base, stageCtx)).toBe('type')
    expect(
      classifyTypeFocusKeyDown({ ...base, key: 'A', shiftKey: true }, stageCtx),
    ).toBe('type')
    expect(
      classifyTypeFocusKeyDown({ ...base, key: 'v', metaKey: true }, stageCtx),
    ).toBe('paste')
    expect(classifyTypeFocusKeyDown({ ...base, key: ' ' }, stageCtx)).toBeNull()
    expect(
      classifyTypeFocusKeyDown({ ...base, isComposing: true }, stageCtx),
    ).toBeNull()
    expect(
      classifyTypeFocusKeyDown({ ...base, key: 'Process' }, stageCtx),
    ).toBeNull()
    expect(
      classifyTypeFocusKeyDown({ ...base, keyCode: 229 }, stageCtx),
    ).toBeNull()
    expect(
      classifyTypeFocusKeyDown(base, { ...stageCtx, inTerminal: true }),
    ).toBeNull()
    expect(
      classifyTypeFocusKeyDown(base, { ...stageCtx, hasBlockingOverlay: true }),
    ).toBeNull()
    expect(
      classifyTypeFocusKeyDown(base, { ...stageCtx, inEditable: true }),
    ).toBeNull()
  })

  test('detects Herdr usage/rate-limit stops without false positives on normal code prose', () => {
    const stopped = {
      state: 'live',
      turn: 3,
      status: { state: 'idle', app: 'claude' },
    }
    expect(
      detectHerdrUsageLimit(stopped, {
        messages: [
          {
            id: 'm-limit',
            sessionId: 's1',
            role: 'assistant',
            text: "You've hit your usage limit. Resets at 3pm.",
            createdAt: '2026-12-25T00:00:00Z',
          },
        ],
      }),
    ).toMatchObject({
      signature: '3:msg:m-limit',
      detail: "You've hit your usage limit. Resets at 3pm.",
    })

    // Long technical discussion with code fences about rate limits must NOT trigger banner.
    expect(
      detectHerdrUsageLimit(stopped, {
        messages: [
          {
            id: 'm-prose',
            sessionId: 's1',
            role: 'assistant',
            text: 'Here is how to handle rate limit errors:\n```ts\nif (res.status === 429) retry()\n```',
            createdAt: '2026-12-25T00:00:00Z',
          },
        ],
      }),
    ).toBeNull()

    // While actively working or blocked on an approval prompt, usage-limit banner stays hidden.
    expect(
      detectHerdrUsageLimit(
        { ...stopped, status: { state: 'working', app: 'claude' } },
        { error: 'Rate limit exceeded (HTTP 429)' },
      ),
    ).toBeNull()
    expect(
      detectHerdrUsageLimit(
        {
          ...stopped,
          status: {
            state: 'blocked',
            app: 'claude',
            msg: 'Usage limit reached',
          },
        },
        { messages: [] },
      ),
    ).toBeNull()
  })

  test('all new and modified B3 source files stay within line ceilings and design tokens', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files: Array<[string, number]> = [
      ['src/renderer/components/composer.tsx', 800],
      ['src/renderer/components/composer-attachments.tsx', 800],
      ['src/renderer/components/composer-listbox.tsx', 800],
      ['src/renderer/components/composer-history.ts', 800],
      ['src/renderer/components/composer-stash.ts', 800],
      ['src/renderer/components/composer-stash-drawer.tsx', 800],
      ['src/renderer/components/composer-mdlist.ts', 800],
      ['src/renderer/components/mention-trigger.ts', 800],
      ['src/renderer/components/mention-menu.tsx', 800],
      ['src/renderer/components/use-composer-mentions.ts', 800],
      ['src/renderer/components/use-composer-type-focus.ts', 800],
      ['src/renderer/components/use-composer-ergonomics.ts', 800],
      ['src/renderer/components/slash-menu.tsx', 800],
      ['src/renderer/frame/use-app-shortcuts.ts', 800],
      ['src/renderer/herdr/herdr-context-ring.tsx', 800],
      ['src/renderer/herdr/herdr-model-picker.tsx', 700],
      ['src/renderer/herdr/herdr-model-footer.tsx', 800],
      ['src/renderer/herdr/herdr-usage-limit.tsx', 800],
      ['src/renderer/herdr/herdr-chat-hooks.ts', 800],
      ['src/renderer/herdr/herdr-chat-stage.tsx', 800],
      ['src/renderer/herdr/herdr-chat-view.tsx', 760],
      ['src/renderer/herdr/use-herdr-commands.ts', 800],
      ['src/renderer/session/session-view.tsx', 800],
    ]
    for (const [rel, maxLines] of files) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      const lineCount = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(lineCount).toBeLessThanOrEqual(maxLines)
      for (const match of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
        expect(knownTokens.has(match[1]!.slice(2))).toBe(true)
      }
      expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
    }
  })
})

type ErgonomicsHarness = {
  sendCalls: Array<{ terminal: string; text: string }>
  applyCalls: HerdrModelChangeInput[]
  searchCalls: Array<{ target: WorkspaceInspectorTarget; query: string }>
  pushLimitMessage(address: string, text: string): void
}

declare global {
  interface Window {
    __b3Test?: ErgonomicsHarness
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-b3', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 5100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice B3 end-to-end in Electron: @ files, $ Codex skills, type-to-focus, history, Cmd+L, Cmd+S stash, Shift+Enter list, clickable ContextRing, and Switch model & Continue', async () => {
  const terminals: HerdrTerminal[] = [
    makeTerminal('t-claude', {
      title: 'Claude B3',
      engine: 'claude',
      argv: ['claude'],
      status: { state: 'idle', app: 'claude' },
    }),
    makeTerminal('t-codex', {
      title: 'Codex B3',
      engine: 'codex',
      argv: ['codex'],
      status: { state: 'idle', app: 'codex' },
    }),
  ]

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-b3.sock',
    version: '0.1.0',
    coreName: 'herdr-test',
    features: ['automatic_input'],
    terminals,
    machines: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-b3',
            name: 'Vela Repo',
            folder: '/fixture/vela',
            tabs: [
              {
                id: 'tab-b3',
                name: 'Agents',
                terminals: ['t-claude', 't-codex'],
              },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
  }

  const claudeModelState: HerdrModelState = {
    terminal: 't-claude',
    via: 'claude',
    binding: 'bind-b3-1',
    capabilities: { model: 'live', effort: 'live', mode: 'live' },
    models: [
      {
        id: 'claude-sonnet-4-6',
        label: 'Sonnet 4.6',
        efforts: ['low', 'medium', 'high'],
      },
      {
        id: 'claude-opus-4-6',
        label: 'Opus 4.6',
        efforts: ['low', 'medium', 'high'],
      },
      {
        id: 'claude-haiku-4-5',
        label: 'Haiku 4.5',
        efforts: ['low', 'medium'],
      },
    ],
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    modes: [{ id: 'default', label: 'Default' }],
    current: {
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      mode: 'default',
    },
    persistsDefault: true,
  }

  const codexCommands: HerdrSlashCommand[] = [
    { name: 'compact', description: 'Compact context', source: 'builtin' },
    {
      name: 'ship-it',
      description: 'Verify checks and open PR',
      source: 'skill',
    },
    {
      name: 'live-verify',
      description: 'Drive real product verification',
      source: 'skill',
    },
  ]
  const claudeCommands: HerdrSlashCommand[] = [
    { name: 'compact', description: 'Compact context', source: 'builtin' },
    {
      name: 'ship-it',
      description: 'Verify checks and open PR',
      source: 'skill',
    },
  ]

  const project: Project = {
    id: 'proj-b3',
    name: 'Vela Project',
    channel: 'local',
    cwd: '/fixture/vela',
    location: { environment: 'local', cwd: '/fixture/vela' },
    hubSessionId: 'sess-b3',
  }
  const session: Session = {
    sessionId: 'sess-b3',
    projectId: 'proj-b3',
    channel: 'local',
    task: 'Main session',
    state: 'idle',
    updatedAt: '2026-12-25T00:00:00.000Z',
    isHub: true,
    hasActivity: true,
    blank: false,
    location: { environment: 'local', cwd: '/fixture/vela' },
  }

  await page.addInitScript(
    ({
      settings,
      snapshot,
      modelState,
      claudeCmds,
      codexCmds,
      proj,
      sess,
    }: {
      settings: SettingsState
      snapshot: HerdrSnapshot
      modelState: HerdrModelState
      claudeCmds: HerdrSlashCommand[]
      codexCmds: HerdrSlashCommand[]
      proj: Project
      sess: Session
    }) => {
      const sendCalls: Array<{ terminal: string; text: string }> = []
      const applyCalls: HerdrModelChangeInput[] = []
      const searchCalls: Array<{
        target: WorkspaceInspectorTarget
        query: string
      }> = []
      const transcriptListeners = new Set<
        (state: HerdrTranscriptState) => void
      >()
      const liveModel = structuredClone(modelState)
      const messagesByAddr = new Map<string, Message[]>([
        [
          't-claude',
          [
            {
              id: 'c-1',
              sessionId: 's-claude',
              role: 'assistant',
              text: 'Ready to inspect workspace files.',
              createdAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        ],
        [
          't-codex',
          [
            {
              id: 'x-1',
              sessionId: 's-codex',
              role: 'assistant',
              text: 'Codex ready.',
              createdAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        ],
      ])

      const allFiles = [
        'apps/desktop/src/renderer/components/composer.tsx',
        'apps/desktop/src/renderer/components/composer-stash.ts',
        'apps/desktop/src/renderer/herdr/herdr-context-ring.tsx',
        'README.md',
      ]

      const buildTranscript = (addr: string): HerdrTranscriptState => ({
        terminal: addr,
        binding: {
          kind: 'file',
          engine: addr === 't-codex' ? 'codex' : 'claude',
          sessionId: `s-${addr}`,
          source: 'label',
        },
        messages: structuredClone(messagesByAddr.get(addr) ?? []),
        model:
          addr === 't-claude'
            ? (liveModel.current.model ?? undefined)
            : 'gpt-5.4',
        contextUsage: { usedTokens: 96_000, maxTokens: 200_000, percent: 48 },
        hasEarlier: false,
        totalLines: (messagesByAddr.get(addr) ?? []).length,
      })

      window.__b3Test = {
        sendCalls,
        applyCalls,
        searchCalls,
        pushLimitMessage(address, text) {
          const list = messagesByAddr.get(address) ?? []
          list.push({
            id: `limit-${list.length + 1}`,
            sessionId: `s-${address}`,
            role: 'assistant',
            text,
            createdAt: '2026-12-25T00:05:00.000Z',
          })
          messagesByAddr.set(address, list)
          const next = buildTranscript(address)
          for (const listener of transcriptListeners) listener(next)
        },
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(snapshot),
        onSnapshot: () => () => {},
        reconnect: async () => {},
        run: async () => snapshot.terminals[0]!,
        get: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        kill: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        rm: async () => {},
        label: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        rename: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        send: async (terminal: string, text: string) => {
          sendCalls.push({ terminal, text })
          return { turn: 3, started: true, status: 'working' }
        },
        keys: async () => ({ turn: 3, status: 'idle' }),
        interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
        put: async (_t: string, name: string) => ({
          path: `/tmp/${name}`,
          bytes: 12,
        }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => {
          throw new Error('no remote')
        },
        machineAdd: async () => {
          throw new Error('no remote')
        },
        machineRename: async () => {
          throw new Error('no remote')
        },
        machineRm: async () => {},
        attach: async (opts: { terminal: string }) => ({
          terminal: snapshot.terminals.find(
            (t) => t.address === opts.terminal,
          )!,
          automaticInput: true,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async (addr: string) => buildTranscript(addr),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async (addr: string) => buildTranscript(addr),
        listTranscriptCandidates: async () => [],
        bindTranscript: async (addr: string) => buildTranscript(addr),
        onTranscriptUpdate: (
          listener: (state: HerdrTranscriptState) => void,
        ) => {
          transcriptListeners.add(listener)
          return () => transcriptListeners.delete(listener)
        },
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        askSideChat: async () => ({
          ok: true as const,
          answer: 'ok',
          via: 'fork' as const,
          thread: null,
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async (addr: string) =>
          addr === 't-claude' ? structuredClone(liveModel) : null,
        applyModelChange: async (
          input: HerdrModelChangeInput,
        ): Promise<HerdrModelChangeResult> => {
          applyCalls.push(structuredClone(input))
          if (input.change.kind === 'model') {
            liveModel.current.model = input.change.model
          }
          return {
            ok: true,
            applied: true,
            state: structuredClone(liveModel),
          }
        },
        listCommands: async (addr: string) =>
          addr === 't-codex'
            ? structuredClone(codexCmds)
            : structuredClone(claudeCmds),
      }

      const workspaceInspector = {
        gitStatus: async () => ({
          isRepo: true,
          branch: 'main',
          ahead: 0,
          behind: 0,
          files: [
            {
              path: 'README.md',
              status: 'M' as const,
              staged: false,
              additions: 1,
              deletions: 0,
              binary: false,
            },
          ],
          totalAdditions: 1,
          totalDeletions: 0,
        }),
        gitDiff: async () => ({
          path: 'README.md',
          text: '@@ -1 +1 @@\n-old\n+new\n',
          binary: false,
          truncated: false,
        }),
        searchFiles: async (
          target: WorkspaceInspectorTarget,
          query: string,
        ) => {
          searchCalls.push({ target, query })
          const needle = query.trim().toLowerCase()
          const entries = allFiles
            .filter((p) => !needle || p.toLowerCase().includes(needle))
            .map((p) => ({
              name: p.slice(p.lastIndexOf('/') + 1),
              path: p,
              kind: 'file' as const,
            }))
          return { rootName: 'vela', entries, truncated: false }
        },
      }

      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [proj],
        sessions: async () => [sess],
        messages: async () => ({
          messages: [
            {
              id: 'p-1',
              sessionId: sess.sessionId,
              role: 'assistant',
              text: 'Project assistant ready.',
              createdAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        }),
        listApprovals: async () => [],
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settings, ...patch }),
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'medium', 'high'],
        }),
        listEnvironments: async () => [],
        inspectSession: async () => ({
          sessionId: sess.sessionId,
          cwd: '/fixture/vela',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'medium',
          availableThinkingLevels: ['off', 'medium', 'high'],
          usage: {
            tokens: 1200,
            contextWindow: 200_000,
            percent: 0.6,
            costTotal: 0.01,
          },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        showContextMenu: async () => null,
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr: herdrBridge as unknown as DesktopBridge['herdr'],
        workspaceInspector:
          workspaceInspector as unknown as DesktopBridge['workspaceInspector'],
      }

      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    {
      settings: initialSettings,
      snapshot: herdrSnapshot,
      modelState: claudeModelState,
      claudeCmds: claudeCommands,
      codexCmds: codexCommands,
      proj: project,
      sess: session,
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.stack ?? err.message)
  page.on('pageerror', onPageError)

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const mod = isMac ? 'Meta' : 'Control'
    const sidebar = page.getByLabel('Sidebar')
    const agents = sidebar.getByRole('region', { name: 'Agents' })
    await agents.waitFor({ timeout: 10_000 })

    // Open Claude Herdr chat
    await agents.getByRole('button', { name: /Claude B3/ }).click()
    const composer = page.locator('textarea[data-draft="herdr:t-claude"]')
    await composer.waitFor()

    // 1. Inline `@` workspace file autocomplete (debounced, fuzzy-filtered, ArrowDown + Enter -> `@<relPath> `)
    await composer.click()
    await composer.type('check @comp')
    const fileMenu = page.getByRole('listbox', { name: 'Workspace files' })
    await fileMenu.waitFor({ timeout: 5_000 })
    await fileMenu
      .getByRole('option', { name: /@composer\.tsx/ })
      .waitFor({ timeout: 5_000 })
    expect(await fileMenu.textContent()).toContain('@composer-stash.ts')
    await composer.press('ArrowDown')
    await composer.press('Enter')
    expect(await composer.inputValue()).toBe(
      'check @apps/desktop/src/renderer/components/composer-stash.ts ',
    )
    // `$` must NOT open skill picker in Claude sessions.
    await composer.fill('cost $sh')
    await page.waitForTimeout(80)
    expect(
      await page.getByRole('listbox', { name: 'Codex skills' }).count(),
    ).toBe(0)

    // 2. Markdown list auto-continuation on Shift+Enter
    await composer.fill('- item one')
    await composer.focus()
    await composer.press('Shift+Enter')
    expect(await composer.inputValue()).toBe('- item one\n- ')
    await composer.press('Shift+Enter')
    expect(await composer.inputValue()).toBe('- item one\n')

    await composer.fill('1. step one')
    await composer.press('Shift+Enter')
    expect(await composer.inputValue()).toBe('1. step one\n2. ')
    await composer.press('Shift+Enter')
    expect(await composer.inputValue()).toBe('1. step one\n')

    // 3. ArrowUp / ArrowDown input history preserving in-progress draft
    await composer.fill('first sent prompt')
    await composer.press('Enter')
    await composer.fill('second sent prompt')
    await composer.press('Enter')
    await page.waitForFunction(
      () => (window.__b3Test?.sendCalls.length ?? 0) === 2,
    )
    await composer.fill('work in progress')
    await composer.press('ArrowUp')
    expect(await composer.inputValue()).toBe('second sent prompt')
    await composer.press('ArrowUp')
    expect(await composer.inputValue()).toBe('first sent prompt')
    await composer.press('ArrowDown')
    expect(await composer.inputValue()).toBe('second sent prompt')
    await composer.press('ArrowDown')
    expect(await composer.inputValue()).toBe('work in progress')

    // 4. Cmd+S global persistent Prompt Stash (single pop + multi-item keyboard drawer)
    await page.keyboard.press(`${mod}+s`)
    expect(await composer.inputValue()).toBe('')
    const stashPill = page.locator('[data-composer-stash-trigger="true"]')
    await stashPill.waitFor()
    expect(await stashPill.textContent()).toContain('Stash 1')
    // Cmd+S on empty composer with 1 item pops it directly.
    await page.keyboard.press(`${mod}+s`)
    expect(await composer.inputValue()).toBe('work in progress')
    expect(await stashPill.count()).toBe(0)

    // Push 2 items -> Cmd+S on empty composer opens keyboard-navigable Stash drawer.
    await page.keyboard.press(`${mod}+s`)
    await composer.fill('second stashed note')
    await page.keyboard.press(`${mod}+s`)
    await composer.fill('third stashed note')
    await page.keyboard.press(`${mod}+s`)
    await stashPill.waitFor()
    expect(await stashPill.textContent()).toContain('Stash 3')
    await page.keyboard.press(`${mod}+s`)
    const stashDrawer = page.locator('[data-composer-stash-drawer="true"]')
    await stashDrawer.waitFor()
    // Delete highlighted top item ('third stashed note') via Delete key.
    await composer.press('Delete')
    expect(await stashDrawer.textContent()).not.toContain('third stashed note')
    // ArrowDown to 'work in progress' and Enter to restore.
    await composer.press('ArrowDown')
    await composer.press('Enter')
    await stashDrawer.waitFor({ state: 'hidden' })
    expect(await composer.inputValue()).toBe('work in progress')
    // 1 item ('second stashed note') remains stashed globally.
    expect(await stashPill.textContent()).toContain('Stash 1')

    // Regression: Cmd/Ctrl+S inside a non-Composer <textarea> (Workspace Inspector commit box)
    // must NOT stash the adjacent Composer draft or steal focus.
    await composer.fill('keep this composer draft')
    await page.getByRole('button', { name: /Changes/ }).click()
    const commitBox = page.getByRole('textbox', { name: /Commit message/i })
    await commitBox.waitFor({ timeout: 5_000 })
    await commitBox.click()
    await commitBox.fill('draft commit note')
    await page.keyboard.press(`${mod}+s`)
    expect(await composer.inputValue()).toBe('keep this composer draft')
    expect(await stashPill.textContent()).toContain('Stash 1')
    expect(
      await commitBox.evaluate((el) => document.activeElement === el),
    ).toBe(true)
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()
    await composer.fill('')

    // 5. Type-to-focus redirect (printable text & paste) + Cmd+L focus composer
    const transcriptMsg = page.getByText('Ready to inspect workspace files.', {
      exact: true,
    })
    await transcriptMsg.click()
    expect(
      await page.evaluate(
        () => document.activeElement?.getAttribute('data-draft') ?? null,
      ),
    ).toBeNull()
    await page.keyboard.type('hi')
    expect(
      await page.evaluate(
        () => document.activeElement?.getAttribute('data-draft') ?? null,
      ),
    ).toBe('herdr:t-claude')
    expect(await composer.inputValue()).toBe('hi')

    // Paste text while focused on transcript redirects into Composer at end.
    await transcriptMsg.click()
    await page.evaluate(() => {
      const dt = new DataTransfer()
      dt.setData('text/plain', ' pasted')
      window.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    expect(await composer.inputValue()).toBe('hi pasted')

    // Paste an image file while focused on transcript attaches cleanly.
    await transcriptMsg.click()
    await page.evaluate(() => {
      const dt = new DataTransfer()
      const file = new File([new Uint8Array([137, 80, 78, 71])], 'clip.png', {
        type: 'image/png',
      })
      dt.items.add(file)
      window.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    await page.getByText('clip.png', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Remove clip.png' }).click()
    await composer.fill('')

    // Cmd+L focuses composer cleanly from transcript.
    await transcriptMsg.click()
    await page.keyboard.press(`${mod}+l`)
    expect(
      await page.evaluate(
        () => document.activeElement?.getAttribute('data-draft') ?? null,
      ),
    ).toBe('herdr:t-claude')

    // Terminal mode MUST NOT be hijacked by type-to-focus or Cmd+L.
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Terminal', { exact: true })
      .click()
    await page.locator('[data-herdr-terminal-stage="true"]').waitFor()
    await page.keyboard.press('x')
    expect(await composer.count()).toBe(0)
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await composer.waitFor()

    // 6. Clickable HerdrContextRing -> sends /compact
    const sendsBeforeCompact = await page.evaluate(
      () => window.__b3Test?.sendCalls.length ?? 0,
    )
    const ring = page.locator('button[data-herdr-context-ring="true"]')
    await ring.waitFor()
    await ring.click()
    await page.waitForFunction(
      (n) => (window.__b3Test?.sendCalls.length ?? 0) === n,
      sendsBeforeCompact + 1,
    )
    expect(
      await page.evaluate(() => window.__b3Test?.sendCalls.at(-1)),
    ).toEqual({ terminal: 't-claude', text: '/compact' })

    // 7. Usage/rate-limit stop banner -> one-click Switch model & Continue
    await page.evaluate(() => {
      window.__b3Test?.pushLimitMessage(
        't-claude',
        "You've hit your usage limit. Switch models or try again later.",
      )
    })
    const limitBanner = page.locator('[data-herdr-usage-limit="true"]')
    await limitBanner.waitFor()
    const sendsBeforeContinue = await page.evaluate(
      () => window.__b3Test?.sendCalls.length ?? 0,
    )
    await limitBanner.locator('[data-herdr-usage-limit-switch="true"]').click()
    const modelDialog = page.getByRole('dialog', { name: 'Model', exact: true })
    await modelDialog.waitFor()
    await modelDialog.locator('[data-herdr-continue-hint="true"]').waitFor()
    await modelDialog.getByRole('button', { name: /Opus 4\.6/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    // Waits briefly (~600ms) for settlement, then sends "Continue".
    await page.waitForFunction(
      (n) => (window.__b3Test?.sendCalls.length ?? 0) === n,
      sendsBeforeContinue + 1,
      { timeout: 5_000 },
    )
    expect(
      await page.evaluate(() => window.__b3Test?.sendCalls.at(-1)),
    ).toEqual({ terminal: 't-claude', text: 'Continue' })
    expect(await limitBanner.count()).toBe(0)

    // Model picker footer exposes Switch model & Continue directly (arm + pick model).
    const modelBtn = page.getByRole('button', { name: 'Model', exact: true })
    await modelBtn.click()
    await modelDialog.waitFor()
    const switchContinueBtn = modelDialog.locator(
      '[data-herdr-switch-continue="true"]',
    )
    await switchContinueBtn.waitFor()
    await switchContinueBtn.click()
    await modelDialog.locator('[data-herdr-continue-hint="true"]').waitFor()
    await modelDialog.getByRole('button', { name: /Haiku 4\.5/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      (n) => (window.__b3Test?.sendCalls.length ?? 0) === n,
      sendsBeforeContinue + 2,
      { timeout: 5_000 },
    )
    expect(
      await page.evaluate(() => window.__b3Test?.sendCalls.at(-1)),
    ).toEqual({ terminal: 't-claude', text: 'Continue' })

    // After switching models normally, reopening picker allows one-click Continue from footer.
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Sonnet 4\.6/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    await modelBtn.click()
    await modelDialog.waitFor()
    await switchContinueBtn.click()
    await modelDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      (n) => (window.__b3Test?.sendCalls.length ?? 0) === n,
      sendsBeforeContinue + 3,
      { timeout: 5_000 },
    )
    expect(
      await page.evaluate(() => window.__b3Test?.sendCalls.at(-1)),
    ).toEqual({ terminal: 't-claude', text: 'Continue' })

    // 8. Codex `$` skill completion + global stash shared across chats!
    await agents.getByRole('button', { name: /Codex B3/ }).click()
    const codexComposer = page.locator('textarea[data-draft="herdr:t-codex"]')
    await codexComposer.waitFor()
    // Global stash item pushed in Claude is still visible in Codex!
    await page.locator('[data-composer-stash-trigger="true"]').waitFor()
    await codexComposer.click()
    await codexComposer.type('please run $sh')
    const skillMenu = page.getByRole('listbox', { name: 'Codex skills' })
    await skillMenu.waitFor({ timeout: 5_000 })
    expect(await skillMenu.textContent()).toContain('$ship-it')
    await codexComposer.press('Tab')
    expect(await codexComposer.inputValue()).toBe('please run $ship-it ')

    // 9. Vela Project SessionView also supports inline `@` file completion & type-to-focus.
    await sidebar.getByRole('button', { name: /Vela Project/ }).click()
    const projComposer = page.locator('textarea[data-draft="session:sess-b3"]')
    await projComposer.waitFor()
    await page.getByText('Project assistant ready.', { exact: true }).click()
    await page.keyboard.type('@ring')
    await fileMenu.waitFor({ timeout: 5_000 })
    await fileMenu
      .getByRole('option', { name: /@herdr-context-ring\.tsx/ })
      .waitFor({ timeout: 5_000 })
    await projComposer.press('Enter')
    expect(await projComposer.inputValue()).toBe(
      '@apps/desktop/src/renderer/herdr/herdr-context-ring.tsx ',
    )

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
  }
}, 60_000)
