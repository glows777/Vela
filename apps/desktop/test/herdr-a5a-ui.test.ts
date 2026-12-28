import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import tokensJson from '../design/tokens.json'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrLaunchAgentIntent,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  HerdrCheckoutPrWorktreeInput,
  HerdrCheckoutPrWorktreeResult,
  HerdrLookupWorktreePrInput,
  HerdrLookupWorktreePrResult,
  HerdrWorktreeInspection,
} from '../src/shared/herdr-worktree.ts'
import type {
  WorkspaceDiffPatch,
  WorkspaceGitStatus,
} from '../src/shared/workspace-inspector.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
    engine: 'claude',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/vela-app',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_700_000_050_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-app',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

const SAMPLE_PATCH: WorkspaceDiffPatch = {
  path: 'src/auth.ts',
  binary: false,
  truncated: false,
  text: [
    'diff --git a/src/auth.ts b/src/auth.ts',
    'index 1111111..2222222 100644',
    '--- a/src/auth.ts',
    '+++ b/src/auth.ts',
    '@@ -10,4 +10,5 @@ export function verify(token: string) {',
    ' const trimmed = token.trim()',
    '-if (!trimmed) return false',
    '+if (trimmed.length < 8) return false',
    '+const ok = trimmed.startsWith("vk_")',
    ' return ok',
  ].join('\n'),
}

const SAMPLE_STATUS: WorkspaceGitStatus = {
  isRepo: true,
  branch: 'feat/a5a',
  ahead: 1,
  behind: 0,
  totalAdditions: 2,
  totalDeletions: 1,
  files: [
    {
      path: 'src/auth.ts',
      status: 'M',
      staged: false,
      additions: 2,
      deletions: 1,
      binary: false,
    },
  ],
}

describe('Slice 1 (A5a) static <=800-line & Mono token guardrails', () => {
  test('all new and modified A5a source files stay <=800 lines, use valid tokens.json vars, and preserve renderer isolation', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files = [
      'src/shared/pr-ref.ts',
      'src/shared/herdr-worktree.ts',
      'src/shared/protocol/herdr-worktree-schemas.ts',
      'src/main/herdr/worktree-checkout.ts',
      'src/main/herdr/worktree-service.ts',
      'src/main/herdr/worktree-ipc.ts',
      'src/renderer/inspector/diff-quote.ts',
      'src/renderer/inspector/inspector-diff-viewer.tsx',
      'src/renderer/inspector/inspector-styles.ts',
      'src/renderer/inspector/change-panel.tsx',
      'src/renderer/inspector/change-branch-diff.tsx',
      'src/renderer/inspector/commit-panel.tsx',
      'src/renderer/herdr/herdr-inspector-state.ts',
      'src/renderer/herdr/herdr-chat-drawer.tsx',
      'src/renderer/herdr/herdr-space-picker.tsx',
      'src/renderer/herdr/pr-checkout-dialog.tsx',
      'src/renderer/herdr/worktree-history.ts',
      'src/renderer/herdr/new-agent-dialog.tsx',
      'src/renderer/frame/use-app-shortcuts.ts',
      'src/renderer/frame/app-palette.ts',
      'test/herdr-a5a-ui.test.ts',
      'test/herdr/a5a-diffquote-prwt.test.ts',
      'test/herdr/a5a-pr-security-regressions.test.ts',
    ]
    for (const rel of files) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      const lineCount = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(
        lineCount,
        `${rel} exceeds 800 lines (${lineCount})`,
      ).toBeLessThanOrEqual(800)
      for (const match of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
        expect(
          knownTokens.has(match[1]!.slice(2)),
          `Unknown token ${match[1]} in ${rel}`,
        ).toBe(true)
      }
      if (rel.startsWith('src/renderer/')) {
        expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
      }
    }
  })
})

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice 1 (A5a) end-to-end in Electron: diff line-quote (Changes + Commits + native drag), PR Checkout dialog, and Cmd+Shift+L previous worktree', async () => {
  const now = Date.UTC(2026, 11, 28, 8, 0, 0)
  const makeWt = (addr: string, title: string, pid: number, delta: number) => {
    const cwd = `/Users/tester/.vela/herdr-worktrees/vela-${addr}`
    return makeTerminal(addr, {
      title,
      cwd,
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': title,
      },
      foreground: { pid, name: 'claude', argv: ['claude'], cwd },
      status_ms: now - delta,
    })
  }
  const wtA = makeWt('wt-a', 'Worktree A', 201, 10_000)
  const wtB = makeWt('wt-b', 'Worktree B', 202, 5_000)

  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-a5a-ui.sock',
    version: '0.1.24',
    coreName: 'herdr-a5a',
    features: ['automatic_input'],
    terminals: [wtA, wtB],
    machines: [
      {
        name: 'gpu-box',
        target: 'gpu-box',
        id: 'm-gpu',
        host: 'gpu-box.internal',
        version: '0.1.24',
        state: 'connected',
        session: 'default',
        temporary: false,
        via: false,
        since_ms: now - 60_000,
        why: null,
      },
    ],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: '/fixture/vela-app',
            tabs: [
              {
                id: 'tab-1',
                name: 'Local',
                terminals: ['wt-a', 'wt-b'],
              },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: { 'wt-a': 'Worktree A', 'wt-b': 'Worktree B' },
  }

  const settings: SettingsState = {
    ...initialSettings,
    theme: 'light',
    themePreset: 'mono',
    locale: 'en',
    homeDir: '/Users/tester',
  }

  await page.addInitScript(
    ({
      settingsArg,
      snapshotArg,
      statusArg,
      patchArg,
    }: {
      settingsArg: SettingsState
      snapshotArg: HerdrSnapshot
      statusArg: WorkspaceGitStatus
      patchArg: WorkspaceDiffPatch
    }) => {
      const lookupCalls: HerdrLookupWorktreePrInput[] = []
      const checkoutCalls: HerdrCheckoutPrWorktreeInput[] = []
      const launchCalls: HerdrLaunchAgentIntent[] = []
      const renameCalls: Array<{ address: string; title: string }> = []
      ;(window as unknown as Record<string, unknown>).__a5aCalls = {
        lookupCalls,
        checkoutCalls,
        launchCalls,
        renameCalls,
      }

      let liveSnap = structuredClone(snapshotArg)
      const listeners = new Set<(s: HerdrSnapshot) => void>()
      const emitSnap = () => {
        const clone = structuredClone(liveSnap)
        for (const fn of listeners) fn(clone)
      }

      const commitItem = {
        sha: '1234567890abcdef',
        shortSha: '1234567',
        subject: 'Harden auth check',
        body: '',
        author: 'Vela Test',
        relativeTime: '2m ago',
        unpushed: true,
      }
      const workspaceInspector = {
        gitStatus: async () => statusArg,
        gitDiff: async () => patchArg,
        gitBranchDiff: async () => ({ files: [], patch: patchArg }),
        stage: async () => statusArg,
        unstage: async () => statusArg,
        discard: async () => statusArg,
        commit: async () => ({ sha: 'abc1234', status: statusArg }),
        push: async () => ({ summary: 'ok' }),
        gitLog: async () => ({
          isRepo: true,
          branch: 'feat/a5a',
          ahead: 1,
          behind: 0,
          commits: [commitItem],
        }),
        gitCommitDetail: async () => ({
          commit: commitItem,
          files: statusArg.files,
        }),
        gitCommitDiff: async () => patchArg,
        listDir: async () => ({
          rootName: 'vela-app',
          dir: '',
          entries: [],
          truncated: false,
        }),
        searchFiles: async () => ({
          rootName: 'vela-app',
          entries: [],
          truncated: false,
        }),
        readFile: async () => ({
          path: 'src/auth.ts',
          binary: false,
          truncated: false,
          size: 20,
          lineCount: 1,
          content: 'export const x = 1\n',
        }),
      }

      const herdr = {
        getSnapshot: async () => structuredClone(liveSnap),
        onSnapshot: (fn: (s: HerdrSnapshot) => void) => {
          listeners.add(fn)
          fn(structuredClone(liveSnap))
          return () => listeners.delete(fn)
        },
        reconnect: async () => structuredClone(liveSnap),
        run: async () => liveSnap.terminals[0]!,
        launchAgent: async (intent: HerdrLaunchAgentIntent) => {
          launchCalls.push(intent)
          const created: HerdrTerminal = {
            ...liveSnap.terminals[0]!,
            address: 'wt-pr42',
            title: intent.name ?? 'PR #42',
            labels: {
              'herdr.space': 'sp-vela',
              'vela.gui': '1',
              'vela.title': intent.name ?? 'PR #42',
            },
            cwd:
              intent.folder ?? '/Users/tester/.vela/herdr-worktrees/vela-pr-42',
            foreground: {
              pid: 300,
              name: 'claude',
              argv: ['claude'],
              cwd:
                intent.folder ??
                '/Users/tester/.vela/herdr-worktrees/vela-pr-42',
            },
          }
          liveSnap = {
            ...liveSnap,
            terminals: [...liveSnap.terminals, created],
          }
          emitSnap()
          return created
        },
        get: async (addr: string) =>
          liveSnap.terminals.find((t) => t.address === addr) ??
          liveSnap.terminals[0]!,
        kill: async () => {},
        rm: async () => {},
        label: async (addr: string) =>
          liveSnap.terminals.find((t) => t.address === addr) ??
          liveSnap.terminals[0]!,
        rename: async (addr: string, title: string) => {
          renameCalls.push({ address: addr, title })
          return (
            liveSnap.terminals.find((t) => t.address === addr) ??
            liveSnap.terminals[0]!
          )
        },
        markSeen: async () => liveSnap.terminals[0]!,
        markUnread: async () => liveSnap.terminals[0]!,
        setPinned: async () => liveSnap.terminals[0]!,
        send: async () => {},
        keys: async () => {},
        interrupt: async () => {},
        put: async () => ({ path: '/tmp/a' }),
        readAttachmentImage: async () => null,
        readAssistantImage: async () => null,
        readScreen: async () => ({ text: '', lines: 0 }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => {},
        machineAdd: async () => {},
        machineRename: async () => {},
        machineRm: async () => {},
        attach: async () => {
          throw new Error('attach unused')
        },
        setActiveTerminal: async () => {},
        setDraftTerminals: async () => {},
        ...(() => {
          const hs = {
            enabled: true,
            notifyOnTurnComplete: true,
            bypassPermissionsByDefault: false,
            defaultAgent: 'claude',
            autoSleepMinutes: 0,
            mutedSpaces: [] as string[],
            mutedTerminals: [] as string[],
            hostContextEnabled: true,
          }
          const unbound = (terminal: string) => ({
            terminal,
            binding: { kind: 'unbound' as const },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          })
          return {
            getSettings: async () => hs,
            saveSettings: async () => hs,
            loadEarlierTranscript: async (t: string) => unbound(t),
            bindTranscript: async (t: string) => unbound(t),
          }
        })(),
        getTranscript: async (terminal: string) =>
          ({
            terminal,
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: `sess-${terminal}`,
              source: 'label',
            },
            messages: [
              {
                id: 'm1',
                role: 'assistant',
                text: `Ready in ${terminal}.`,
                at: '2026-12-28T08:00:00.000Z',
              },
            ],
            hasEarlier: false,
            totalLines: 1,
          }) as unknown as HerdrTranscriptState,
        unwatchTranscript: async () => {},
        listTranscriptCandidates: async () => [],
        getApproval: async () => null,
        resolveApproval: async () => {},
        askSideChat: async () => ({
          ok: false,
          code: 'side_question_failed',
          message: 'unused',
        }),
        cancelSideChat: async () => true,
        closeSideChat: async () => true,
        listCommands: async () => [],
        getModelControl: async () => null,
        applyModelChange: async () => ({
          ok: false as const,
          code: 'unsupported' as const,
          message: 'none',
        }),
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        onReplySuggestions: () => () => {},
        onStepSummary: () => () => {},
        onNavigateTerminal: () => () => {},
        getHostContextHookStatus: async () => ({
          installed: true,
          outdated: false,
        }),
        manageHostContextHook: async () => ({
          installed: true,
          outdated: false,
        }),
        inspectWorktree: async (input: {
          machine?: string | null
          worktreePath: string
        }): Promise<HerdrWorktreeInspection> => ({
          machine: input.machine ?? null,
          isGitRepo: true,
          isWorktree: input.worktreePath.includes('herdr-worktrees'),
          repoRoot: '/fixture/vela-app',
          worktreePath: input.worktreePath,
          branchName: 'feat/a5a',
          detached: false,
          defaultBranch: 'main',
          headSha: 'a'.repeat(40),
          dirty: true,
          dirtyCount: 1,
          stagedCount: 0,
          unstagedCount: 1,
          untrackedCount: 0,
          dirtyFiles: ['src/auth.ts'],
          unpushedCount: 1,
          aheadOfDefaultCount: 1,
          landed: false,
          landedState: {
            landed: false,
            reason: 'dirty',
            headSha: 'a'.repeat(40),
            baseRef: 'origin/main',
            baseSha: 'b'.repeat(40),
            cached: false,
          },
          safeToRemove: false,
          warnings: [],
        }),
        getWorktreePrStatus: async () => ({
          available: false,
          reason: 'no_pr',
          branch: 'feat/a5a',
          pr: null,
          checkedAtMs: Date.now(),
          cached: false,
        }),
        lookupWorktreePr: async (
          input: HerdrLookupWorktreePrInput,
        ): Promise<HerdrLookupWorktreePrResult> => {
          lookupCalls.push(input)
          const expLower = input.expectedRepo?.toLowerCase()
          if (expLower?.includes('unverified/repo')) {
            // Simulate gh unavailable without a verified remoteName -> dialog MUST still block submit!
            return { available: false, reason: 'gh_unavailable', pr: null }
          }
          if (expLower && !expLower.includes('glows777/vela')) {
            return {
              available: false,
              reason: 'repo_mismatch',
              error: `Repository does not match ${input.expectedRepo}`,
              pr: null,
            }
          }
          if (input.prNumber === 404) {
            return {
              available: false,
              reason: 'not_found',
              error: 'Pull request #404 was not found in this repository',
              pr: null,
            }
          }
          return {
            available: true,
            remoteName: 'origin',
            pr: {
              number: input.prNumber,
              url: `https://github.com/glows777/Vela/pull/${input.prNumber}`,
              title: 'Harden token validation in auth',
              state: 'OPEN',
              isDraft: false,
              headRefName: 'fix/auth-token',
              baseRefName: 'main',
              authorLogin: 'contributor',
              isCrossRepository: true,
            },
          }
        },
        checkoutPrWorktree: async (
          input: HerdrCheckoutPrWorktreeInput,
        ): Promise<HerdrCheckoutPrWorktreeResult> => {
          checkoutCalls.push(input)
          return {
            machine: input.machine ?? null,
            repoRoot: '/fixture/vela-app',
            worktreePath: `/Users/tester/.vela/herdr-worktrees/vela-app-pr-${input.prNumber}-test`,
            branchName: `pr/${input.prNumber}-fix-auth-token`,
            prNumber: input.prNumber,
            commitSha: 'c'.repeat(40),
            setupRan: false,
          }
        },
      }

      const noopAsync = async () => {}
      const emptyArr = async () => []
      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({ connected: channel === 'local' }),
        legacyProjects: emptyArr,
        sessions: emptyArr,
        messages: async () => ({ messages: [] }),
        listApprovals: emptyArr,
        settings: async () => ({ ...settingsArg }),
        savePreferences: async (patch) => ({ ...settingsArg, ...patch }),
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: emptyArr,
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'medium', 'high'],
        }),
        listEnvironments: emptyArr,
        searchMessages: emptyArr,
        copyMessageCode: noopAsync,
        onEvent: () => () => {},
        herdr: herdr as unknown as DesktopBridge['herdr'],
        workspaceInspector:
          workspaceInspector as unknown as DesktopBridge['workspaceInspector'],
      }
      ;(window as unknown as { vela: DesktopBridge }).vela = {
        ...(window as unknown as { vela?: DesktopBridge }).vela,
        ...bridge,
      } as DesktopBridge
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
      localStorage.removeItem('vela:herdr-worktree-prefs')
    },
    {
      settingsArg: settings,
      snapshotArg: snapshot,
      statusArg: SAMPLE_STATUS,
      patchArg: SAMPLE_PATCH,
    },
  )

  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await openRenderer()
  await page.locator('[data-herdr-row="wt-a"]').waitFor({ state: 'visible' })

  // 1. Open Worktree A and open Changes drawer.
  await page.locator('[data-herdr-row="wt-a"] button').first().click()
  await page.waitForSelector('textarea[data-draft="herdr:wt-a"]', {
    timeout: 5_000,
  })
  await page.locator('[data-inspector-trigger="change"]').click()
  await page.waitForSelector('tr[data-diff-row-index="7"]', { timeout: 5_000 })

  // Click added line (row 7) and Shift+click context line (row 9) -> code quote `src/auth.ts:L11-L13`.
  await page
    .locator('tr[data-diff-row-index="7"] td[data-diff-gutter="new"]')
    .click()
  await page
    .locator('tr[data-diff-row-index="9"] td[data-diff-gutter="new"]')
    .click({ modifiers: ['Shift'] })
  await page.waitForSelector('[data-diff-quote-bar="true"]', { timeout: 3_000 })
  expect(
    await page
      .locator('[data-diff-quote-bar="true"]')
      .getAttribute('data-diff-quote-mode'),
  ).toBe('code')

  await page.locator('[data-diff-quote-btn="true"]').click()
  const composerAfterCode = await page
    .locator('textarea[data-draft="herdr:wt-a"]')
    .inputValue()
  expect(composerAfterCode).toContain('`src/auth.ts:L11-L13`')
  expect(composerAfterCode).toContain('```typescript')
  expect(composerAfterCode).toContain('const ok = trimmed.startsWith("vk_")')

  // Clear composer, then select removed line (row 6) + added line (row 7) -> diff quote with +/- and @@ hunk.
  await page.locator('textarea[data-draft="herdr:wt-a"]').fill('')
  await page
    .locator('tr[data-diff-row-index="6"] td[data-diff-gutter="old"]')
    .click()
  await page
    .locator('tr[data-diff-row-index="7"] td[data-diff-gutter="new"]')
    .click({ modifiers: ['Shift'] })
  expect(
    await page
      .locator('[data-diff-quote-bar="true"]')
      .getAttribute('data-diff-quote-mode'),
  ).toBe('diff')
  await page.locator('[data-diff-quote-btn="true"]').click()
  const composerAfterDiff = await page
    .locator('textarea[data-draft="herdr:wt-a"]')
    .inputValue()
  expect(composerAfterDiff).toContain('```diff')
  expect(composerAfterDiff).toContain('@@ -10,4 +10,5 @@')
  expect(composerAfterDiff).toContain('-if (!trimmed) return false')
  expect(composerAfterDiff).toContain('+if (trimmed.length < 8) return false')

  // Verify native browser text selection across diff code cells in Commits drawer too.
  await page.locator('textarea[data-draft="herdr:wt-a"]').fill('')
  await page.locator('[data-inspector-trigger="commit"]').click()
  await page.waitForSelector('tr[data-diff-row-index="8"]', { timeout: 5_000 })
  await page.evaluate(() => {
    const startCell = document.querySelector(
      'tr[data-diff-row-index="7"] [data-diff-code-cell="true"]',
    )
    const endCell = document.querySelector(
      'tr[data-diff-row-index="8"] [data-diff-code-cell="true"]',
    )
    if (!startCell || !endCell) throw new Error('diff cells missing')
    const range = document.createRange()
    range.setStart(startCell, 0)
    range.setEnd(endCell, endCell.childNodes.length)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  })
  await page.waitForSelector('[data-diff-quote-bar="true"]', { timeout: 3_000 })
  await page.locator('[data-diff-quote-btn="true"]').click()
  const composerAfterCommitNative = await page
    .locator('textarea[data-draft="herdr:wt-a"]')
    .inputValue()
  expect(composerAfterCommitNative).toContain('`src/auth.ts:L11-L12`')
  expect(composerAfterCommitNative).toContain('```typescript')

  // 2. Switch to Worktree B, then press Cmd+Shift+L (or Ctrl+Shift+L on Linux) to toggle A <-> B.
  await page.locator('[data-herdr-row="wt-b"] button').first().click()
  await page.waitForSelector('textarea[data-draft="herdr:wt-b"]', {
    timeout: 5_000,
  })
  const shortcut =
    process.platform === 'darwin' ? 'Meta+Shift+L' : 'Control+Shift+L'
  await page.keyboard.press(shortcut)
  await page.waitForSelector('textarea[data-draft="herdr:wt-a"]', {
    timeout: 5_000,
  })
  await page.keyboard.press(shortcut)
  await page.waitForSelector('textarea[data-draft="herdr:wt-b"]', {
    timeout: 5_000,
  })

  // 3. Open Command Palette (Cmd+K / Ctrl+K) -> Check out pull request… -> preview & checkout PR #42.
  const palKey = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'
  await page.keyboard.press(palKey)
  await page.waitForSelector('input[aria-label="Command palette search"]', {
    timeout: 5_000,
  })
  await page.fill('input[aria-label="Command palette search"]', 'pull request')
  await page.getByText('Check out pull request…').first().click()
  await page.waitForSelector('[data-pr-checkout-dialog="true"]', {
    timeout: 5_000,
  })

  // Cross-repo URL mismatch (and direct-Git fallback without verified remote) blocks submit with alert.
  for (const badUrl of [
    'https://github.com/other/repo/pull/42',
    'https://github.com/unverified/repo/pull/42',
  ]) {
    await page.fill('[data-pr-checkout-input="true"]', badUrl)
    await page.waitForSelector(
      '[data-pr-checkout-dialog="true"] [role="alert"]',
      { timeout: 5_000 },
    )
    expect(
      await page.locator('[data-pr-checkout-submit="true"]').isDisabled(),
    ).toBe(true)
  }

  // Valid PR URL resolves preview card and enables submit.
  await page.fill(
    '[data-pr-checkout-input="true"]',
    'https://github.com/glows777/Vela/pull/42',
  )
  await page.waitForSelector('[data-pr-checkout-preview="true"]', {
    timeout: 5_000,
  })
  const previewText = await page
    .locator('[data-pr-checkout-preview="true"]')
    .textContent()
  expect(previewText).toContain('Harden token validation in auth')
  expect(previewText).toContain('#42')
  expect(previewText).toContain('fix/auth-token → main')
  expect(previewText).toContain('Fork')

  await page.locator('[data-pr-checkout-submit="true"]').click()
  await page.waitForSelector('textarea[data-draft="herdr:wt-pr42"]', {
    timeout: 5_000,
  })

  const calls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __a5aCalls: {
            lookupCalls: HerdrLookupWorktreePrInput[]
            checkoutCalls: HerdrCheckoutPrWorktreeInput[]
            launchCalls: HerdrLaunchAgentIntent[]
            renameCalls: Array<{ address: string; title: string }>
          }
        }
      ).__a5aCalls,
  )
  expect(calls.checkoutCalls).toHaveLength(1)
  expect(calls.checkoutCalls[0]).toMatchObject({
    repoPath: '/fixture/vela-app',
    prNumber: 42,
    remoteName: 'origin',
    expectedRepo: 'https://github.com/glows777/Vela/pull/42',
    headRefName: 'fix/auth-token',
    baseRefName: 'main',
  })
  expect(calls.launchCalls).toHaveLength(1)
  expect(calls.launchCalls[0]).toMatchObject({
    folder: '/Users/tester/.vela/herdr-worktrees/vela-app-pr-42-test',
  })
  // Never pass a free-form human title as herdr-core's strict terminal `name` slug.
  expect(calls.launchCalls[0]?.name).toBeUndefined()
  expect(calls.renameCalls).toContainEqual({
    address: 'wt-pr42',
    title: 'PR #42 · Harden token validation in auth',
  })
  expect(pageErrors).toEqual([])
}, 45_000)
