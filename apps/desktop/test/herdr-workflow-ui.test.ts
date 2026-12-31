import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  HerdrLaunchAgentIntent,
  HerdrPermissionState,
  HerdrRunInput,
  HerdrSetPermissionModeInput,
  HerdrSetPermissionModeResult,
  HerdrTerminal,
  HerdrTranscriptSearchInput,
  HerdrTranscriptSearchResult,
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
import {
  makeTerminal as makeBaseTerminal,
  makeLocalSpaceDocs,
  makeSnapshot,
} from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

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

type DiffQuotePrCalls = {
  lookupCalls: HerdrLookupWorktreePrInput[]
  checkoutCalls: HerdrCheckoutPrWorktreeInput[]
  launchCalls: HerdrLaunchAgentIntent[]
  renameCalls: Array<{ address: string; title: string }>
}

type SearchPermHarness = {
  searchCalls: HerdrTranscriptSearchInput[]
  permCalls: HerdrSetPermissionModeInput[]
  runCalls: HerdrRunInput[]
}

declare global {
  interface Window {
    __diffPrCalls?: DiffQuotePrCalls
    __searchPermUiTest?: SearchPermHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

describe('Herdr workflow Electron E2E (diff-quote/PR, search/permissions)', () => {
  test('diff line-quote (Changes + Commits + native drag), PR Checkout dialog, and Cmd+Shift+L previous worktree', async () => {
    const now = Date.UTC(2026, 11, 28, 8, 0, 0)
    const makeWt = (
      addr: string,
      title: string,
      pid: number,
      delta: number,
    ) => {
      const cwd = `/Users/tester/.vela/herdr-worktrees/vela-${addr}`
      return makeBaseTerminal(addr, {
        title,
        cwd,
        pid: 100,
        rows: 36,
        turn: 2,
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

    const snapshot = makeSnapshot([wtA, wtB], {
      socketPath: '/tmp/herdr-diff-pr-ui.sock',
      coreName: 'herdr-diff-pr',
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
      docs: makeLocalSpaceDocs(['wt-a', 'wt-b'], {
        spaceName: 'Vela',
        tabName: 'Local',
      }),
      sessionTitles: { 'wt-a': 'Worktree A', 'wt-b': 'Worktree B' },
    })

    const handle = await installHerdrUiBridge(
      page,
      {
        settings: {
          ...initialSettings,
          theme: 'light',
          themePreset: 'mono',
          locale: 'en',
          homeDir: '/Users/tester',
        },
        snapshot,
      },
      ({
        statusArg,
        patchArg,
      }: {
        statusArg: WorkspaceGitStatus
        patchArg: WorkspaceDiffPatch
      }) => {
        const b = window.__velaTestBridge!
        const lookupCalls: HerdrLookupWorktreePrInput[] = []
        const checkoutCalls: HerdrCheckoutPrWorktreeInput[] = []
        const launchCalls: HerdrLaunchAgentIntent[] = []
        const renameCalls: Array<{ address: string; title: string }> = []
        window.__diffPrCalls = {
          lookupCalls,
          checkoutCalls,
          launchCalls,
          renameCalls,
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

        b.patchBridge({
          copyMessageCode: async () => {},
          workspaceInspector: {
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
          },
        })

        b.patchHerdr({
          setDraftTerminals: async () => {},
          readAssistantImage: async () => null,
          launchAgent: async (intent: HerdrLaunchAgentIntent) => {
            launchCalls.push(intent)
            const snap = b.getSnapshot()
            const created: HerdrTerminal = {
              ...snap.terminals[0]!,
              address: 'wt-pr42',
              title: intent.name ?? 'PR #42',
              labels: {
                'herdr.space': 'sp-vela',
                'vela.gui': '1',
                'vela.title': intent.name ?? 'PR #42',
              },
              cwd:
                intent.folder ??
                '/Users/tester/.vela/herdr-worktrees/vela-pr-42',
              foreground: {
                pid: 300,
                name: 'claude',
                argv: ['claude'],
                cwd:
                  intent.folder ??
                  '/Users/tester/.vela/herdr-worktrees/vela-pr-42',
              },
            }
            b.emitSnapshot({
              ...snap,
              terminals: [...snap.terminals, created],
            })
            return created
          },
          rename: async (addr: string, title: string) => {
            renameCalls.push({ address: addr, title })
            const snap = b.getSnapshot()
            return (
              snap.terminals.find((t) => t.address === addr) ??
              snap.terminals[0]!
            )
          },
          getTranscript: async (terminal: string) => ({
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
          }),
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
        })
        localStorage.removeItem('vela:herdr-worktree-prefs')
      },
      { statusArg: SAMPLE_STATUS, patchArg: SAMPLE_PATCH },
    )

    const pageErrors: string[] = []
    const onPageError = (err: Error) => pageErrors.push(err.message)
    page.on('pageerror', onPageError)

    try {
      await openRenderer()
      await page
        .locator('[data-herdr-row="wt-a"]')
        .waitFor({ state: 'visible' })

      await page.locator('[data-herdr-row="wt-a"] button').first().click()
      await page.waitForSelector('textarea[data-draft="herdr:wt-a"]', {
        timeout: 5_000,
      })
      await page.locator('[data-inspector-trigger="change"]').click()
      await page.waitForSelector('tr[data-diff-row-index="7"]', {
        timeout: 5_000,
      })

      await page
        .locator('tr[data-diff-row-index="7"] td[data-diff-gutter="new"]')
        .click()
      await page
        .locator('tr[data-diff-row-index="9"] td[data-diff-gutter="new"]')
        .click({ modifiers: ['Shift'] })
      await page.waitForSelector('[data-diff-quote-bar="true"]', {
        timeout: 3_000,
      })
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
      expect(composerAfterCode).toContain(
        'const ok = trimmed.startsWith("vk_")',
      )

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
      expect(composerAfterDiff).toContain(
        '+if (trimmed.length < 8) return false',
      )

      await page.locator('textarea[data-draft="herdr:wt-a"]').fill('')
      await page.locator('[data-inspector-trigger="commit"]').click()
      await page.waitForSelector('tr[data-diff-row-index="8"]', {
        timeout: 5_000,
      })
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
      await page.waitForSelector('[data-diff-quote-bar="true"]', {
        timeout: 3_000,
      })
      await page.locator('[data-diff-quote-btn="true"]').click()
      const composerAfterCommitNative = await page
        .locator('textarea[data-draft="herdr:wt-a"]')
        .inputValue()
      expect(composerAfterCommitNative).toContain('`src/auth.ts:L11-L12`')
      expect(composerAfterCommitNative).toContain('```typescript')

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

      const palKey = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'
      await page.keyboard.press(palKey)
      await page.waitForSelector('input[aria-label="Command palette search"]', {
        timeout: 5_000,
      })
      await page.fill(
        'input[aria-label="Command palette search"]',
        'pull request',
      )
      await page.getByText('Check out pull request…').first().click()
      await page.waitForSelector('[data-pr-checkout-dialog="true"]', {
        timeout: 5_000,
      })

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

      const calls = await page.evaluate(() => window.__diffPrCalls!)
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
      expect(calls.launchCalls[0]?.name).toBeUndefined()
      expect(calls.renameCalls).toContainEqual({
        address: 'wt-pr42',
        title: 'PR #42 · Harden token validation in auth',
      })
      expect(pageErrors).toEqual([])
    } finally {
      page.off('pageerror', onPageError)
      await handle.dispose()
    }
  }, 45_000)

  test('Cmd+K In Agent Chats -> pre-filled Cmd+F + Live & Lazy Permission Tier chips', async () => {
    const now = Date.UTC(2026, 11, 25, 6, 0, 0)
    const localClaude = makeBaseTerminal('t-local', {
      engine: 'claude',
      argv: ['claude'],
      title: 'Gateway Auth Refactor',
      cwd: '/fixture/vela-app',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Gateway Auth Refactor',
        'vela.permission_mode': 'ask',
      },
      foreground: {
        pid: 201,
        name: 'claude',
        argv: ['claude'],
        cwd: '/fixture/vela-app',
      },
      status_ms: now - 30_000,
    })
    const remotePi = makeBaseTerminal('gpu-box/t-pi', {
      machine: 'gpu-box',
      engine: 'pi',
      argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
      title: 'GPU Inference Worker',
      cwd: '/srv/ml-gateway',
      labels: {
        'herdr.space': 'sp-gpu',
        'vela.gui': '1',
        'vela.title': 'GPU Inference Worker',
        'vela.permission_mode': 'ask',
      },
      foreground: {
        pid: 301,
        name: 'pi',
        argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
        cwd: '/srv/ml-gateway',
      },
      status_ms: now - 5_000,
    })
    const localVela = makeBaseTerminal('t-vela', {
      engine: 'vela',
      argv: ['vela'],
      title: 'Vela Release Helper',
      cwd: '/fixture/vela-app',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Vela Release Helper',
        'vela.session': 'vela:id:sess-v1',
      },
      foreground: {
        pid: 401,
        name: 'vela',
        argv: ['vela'],
        cwd: '/fixture/vela-app',
      },
      status_ms: now - 60_000,
    })

    const herdrSnapshot = makeSnapshot([localClaude, remotePi, localVela], {
      socketPath: '/tmp/herdr-search-perm-ui.sock',
      coreName: 'herdr-search-perm',
      machines: [
        {
          name: 'gpu-box',
          host: 'gpu-box.internal',
          state: 'connected',
          version: '0.1.23',
        },
      ],
      docs: {
        ...makeLocalSpaceDocs(['t-local', 't-vela'], {
          tabId: 'tab-local',
          tabName: 'Local',
        }),
        'gpu-box': {
          machine: 'gpu-box',
          version: 1,
          spaces: [
            {
              id: 'sp-gpu',
              name: 'ml-gateway',
              folder: '/srv/ml-gateway',
              tabs: [
                {
                  id: 'tab-gpu',
                  name: 'GPU',
                  terminals: ['gpu-box/t-pi'],
                },
              ],
            },
          ],
        },
      },
    })

    const transcripts: Record<string, HerdrTranscriptState> = {
      't-local': {
        terminal: 't-local',
        binding: {
          kind: 'file',
          engine: 'claude',
          path: '/fixture/.claude/projects/vela/local.jsonl',
          sessionId: '11111111-2222-4333-8444-555555555555',
        },
        messages: [
          {
            id: 'l-1',
            role: 'user',
            text: 'Check local OAuth refresh handling.',
            at: new Date(now - 40_000).toISOString(),
          },
          {
            id: 'l-2',
            role: 'assistant',
            text: 'Local gateway OAuth refresh lock is verified and race-free.',
            at: new Date(now - 30_000).toISOString(),
          },
        ],
        totalLines: 2,
        hasEarlier: false,
        model: 'claude-sonnet-4-5',
      },
      'gpu-box/t-pi': {
        terminal: 'gpu-box/t-pi',
        binding: {
          kind: 'file',
          engine: 'pi',
          path: '/home/gpu/.pi/agent/sessions/ml/pi.jsonl',
          sessionId: '22222222-2222-4333-8444-555555555555',
        },
        messages: [
          {
            id: 'r-1',
            role: 'user',
            text: 'Trace the intermittent token timeout on gpu-box.',
            at: new Date(now - 20_000).toISOString(),
          },
          {
            id: 'r-2',
            role: 'assistant',
            text: 'Found it: the remote worker skipped OAuth refresh backoff on HTTP 429 and retried synchronously.',
            at: new Date(now - 10_000).toISOString(),
          },
          {
            id: 'r-3',
            role: 'assistant',
            text: 'Patched OAuth refresh retry jitter and re-ran inference smoke tests cleanly.',
            at: new Date(now - 5_000).toISOString(),
          },
        ],
        totalLines: 3,
        hasEarlier: false,
        model: 'claude-opus-4-6',
      },
      't-vela': {
        terminal: 't-vela',
        binding: {
          kind: 'vela-rpc',
          engine: 'vela',
          sessionId: 'sess-v1',
        },
        messages: [
          {
            id: 'v-1',
            role: 'assistant',
            text: 'Ready to inspect release checklist.',
            at: new Date(now - 60_000).toISOString(),
          },
        ],
        totalLines: 1,
        hasEarlier: false,
      },
    }

    const handle = await installHerdrUiBridge(
      page,
      {
        settings: initialSettings,
        snapshot: herdrSnapshot,
        transcripts,
      },
      () => {
        const b = window.__velaTestBridge!
        const searchCalls: HerdrTranscriptSearchInput[] = []
        const permCalls: HerdrSetPermissionModeInput[] = []
        const runCalls: HerdrRunInput[] = []

        const permStateFor = (addr: string): HerdrPermissionState | null => {
          const t = b
            .getSnapshot()
            .terminals.find((item) => item.address === addr)
          if (!t) return null
          if (t.engine === 'vela') {
            return {
              terminal: t.address,
              engine: 'vela',
              supported: false,
              tier: 'ask',
              source: 'default',
              switchMechanism: 'unsupported',
              canSwitch: false,
              reason:
                'Vela CLI permissions are managed by project and environment settings.',
            }
          }
          const label = t.labels['vela.permission_mode']
          const tier = label === 'bypass' ? 'bypass' : 'ask'
          return {
            terminal: t.address,
            engine: t.engine ?? 'pi',
            supported: true,
            tier,
            source: label ? 'label' : 'default',
            switchMechanism:
              t.engine === 'pi' ? 'live_label' : 'restart_resume',
            canSwitch: true,
          }
        }

        b.patchBridge({
          legacyProjects: async () => [
            {
              channel: 'local',
              id: 'proj-vela',
              name: 'Vela',
              cwd: '/fixture/vela-app',
              hubSessionId: 'hub-1',
            },
          ],
        })

        b.patchHerdr({
          run: async (input: HerdrRunInput) => {
            runCalls.push(structuredClone(input))
            const snap = b.getSnapshot()
            const created = structuredClone(snap.terminals[0]!)
            created.address = 't-launched'
            created.title = 'Launched Agent'
            created.turn = 0
            created.labels = {
              'herdr.space': 'sp-vela',
              'vela.gui': '1',
              'vela.permission_mode': input.bypassPermissions
                ? 'bypass'
                : 'ask',
            }
            b.emitSnapshot({ ...snap, terminals: [...snap.terminals, created] })
            return structuredClone(created)
          },
          getTranscript: async (addr: string) => {
            await new Promise((r) => setTimeout(r, 40))
            return structuredClone(
              b.getTranscript(addr) ?? {
                terminal: addr,
                binding: { kind: 'pending', engine: 'claude' },
                messages: [],
                totalLines: 0,
                hasEarlier: false,
              },
            )
          },
          searchTranscripts: async (
            input: HerdrTranscriptSearchInput,
          ): Promise<HerdrTranscriptSearchResult> => {
            searchCalls.push(structuredClone(input))
            const q = input.query.trim().toLowerCase()
            const hits = []
            for (const t of b.getSnapshot().terminals) {
              const tx = b.getTranscript(t.address)
              if (!tx) continue
              const match = [...tx.messages]
                .reverse()
                .find((m) => m.text.toLowerCase().includes(q))
              if (!match) continue
              hits.push({
                terminal: t.address,
                engine: t.engine ?? 'pi',
                machine: t.machine,
                title: t.title || t.address,
                workspace: t.cwd.split('/').pop(),
                snippet: match.text,
                role:
                  match.role === 'user'
                    ? ('user' as const)
                    : ('assistant' as const),
                live: t.state === 'live',
                updatedAt: t.status_ms ?? t.created_ms,
              })
            }
            return { query: input.query.trim(), hits, truncated: false }
          },
          getPermissionState: async (addr: string) => permStateFor(addr),
          setPermissionMode: async (
            input: HerdrSetPermissionModeInput,
          ): Promise<HerdrSetPermissionModeResult<HerdrTerminal>> => {
            permCalls.push(structuredClone(input))
            const snap = b.getSnapshot()
            const idx = snap.terminals.findIndex(
              (t) => t.address === input.terminal,
            )
            if (idx < 0) {
              return { ok: false, code: 'not_found', message: 'Not found' }
            }
            const cur = snap.terminals[idx]!
            if (cur.engine === 'vela') {
              return {
                ok: false,
                code: 'unsupported',
                message:
                  'Vela CLI permissions are managed by project settings.',
              }
            }
            const isRestart = cur.engine !== 'pi'
            const nextAddress = isRestart
              ? `${cur.address}-${input.tier}`
              : cur.address
            const updated: HerdrTerminal = {
              ...cur,
              address: nextAddress,
              argv:
                cur.engine === 'claude' && input.tier === 'bypass'
                  ? ['claude', '--dangerously-skip-permissions']
                  : cur.argv,
              labels: {
                ...cur.labels,
                'vela.permission_mode': input.tier,
              },
            }
            const prevTx = b.getTranscript(cur.address)
            if (isRestart && prevTx) {
              b.setTranscript(nextAddress, {
                ...structuredClone(prevTx),
                terminal: nextAddress,
              })
            }
            b.emitSnapshot({
              ...snap,
              terminals: snap.terminals.map((t, i) =>
                i === idx ? updated : t,
              ),
            })
            return {
              ok: true,
              tier: input.tier,
              appliedVia: isRestart ? 'restart_resume' : 'live_label',
              terminal: structuredClone(updated),
              restarted: isRestart,
            }
          },
        })

        window.__searchPermUiTest = { searchCalls, permCalls, runCalls }
        localStorage.removeItem('vela:rail-width')
        localStorage.removeItem('vela:theme')
      },
    )

    try {
      await openRenderer()

      const targetCombo = page.getByRole('combobox', { name: 'Project' })
      await targetCombo.waitFor()
      await targetCombo.click()
      await page.getByRole('option', { name: /Claude Code · Herdr/ }).click()

      const lazyChip = page.locator(
        '[data-herdr-permission-chip="ask"][data-herdr-permission-lazy="true"]',
      )
      await lazyChip.waitFor()
      await lazyChip.click()
      await page.locator('[data-herdr-permission-option="bypass"]').click()
      await page
        .locator(
          '[data-herdr-permission-chip="bypass"][data-herdr-permission-lazy="true"]',
        )
        .waitFor()
      await page.locator('[data-herdr-permission-chip="bypass"]').click()
      await page.locator('[data-herdr-permission-option="ask"]').click()
      await lazyChip.waitFor()

      const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
      await page.keyboard.press(`${mod}+k`)
      const paletteInput = page.getByRole('combobox', {
        name: 'Command palette',
      })
      await paletteInput.waitFor()
      await paletteInput.fill('oauth refresh')

      await page.getByText('In Agent Chats', { exact: true }).waitFor()
      const remoteHitOption = page.getByRole('option', {
        name: /GPU Inference Worker/,
      })
      await remoteHitOption.waitFor()
      await page
        .getByRole('option', { name: /Gateway Auth Refactor/ })
        .waitFor()
      expect(await remoteHitOption.textContent()).toContain(
        'ml-gateway · gpu-box',
      )
      expect(await remoteHitOption.locator('mark').count()).toBeGreaterThan(0)

      await remoteHitOption.click()
      await page
        .getByRole('heading', { name: 'GPU Inference Worker', exact: true })
        .waitFor()

      const findBar = page.locator('[data-session-find="true"]')
      await findBar.waitFor()
      expect(await findBar.getByRole('textbox').inputValue()).toBe(
        'oauth refresh',
      )
      await page.locator('[data-find-current="true"]').waitFor()
      expect(await findBar.textContent()).toContain('2 of 2')

      const liveAskChip = page.locator('[data-herdr-permission-chip="ask"]')
      await liveAskChip.waitFor()
      await liveAskChip.click()
      await page
        .getByText(/Takes effect immediately without restarting/i)
        .waitFor()
      await page.locator('[data-herdr-permission-option="bypass"]').click()
      const liveBypassChip = page.locator(
        '[data-herdr-permission-chip="bypass"]',
      )
      await liveBypassChip.waitFor()
      await liveBypassChip.click()
      await page.locator('[data-herdr-permission-option="ask"]').click()
      await liveAskChip.waitFor()

      expect(
        await page.evaluate(() => window.__searchPermUiTest?.permCalls ?? []),
      ).toEqual([
        { terminal: 'gpu-box/t-pi', tier: 'bypass' },
        { terminal: 'gpu-box/t-pi', tier: 'ask' },
      ])

      await page.getByRole('button', { name: /Gateway Auth Refactor/ }).click()
      await page
        .getByRole('heading', { name: 'Gateway Auth Refactor', exact: true })
        .waitFor()
      const claudeComposer = page.getByRole('textbox', {
        name: 'Message Gateway Auth Refactor',
        exact: true,
      })
      await claudeComposer.waitFor()
      await claudeComposer.fill(
        'Keep my unsent prompt across permission restart',
      )
      await page.locator('[data-herdr-permission-chip="ask"]').click()
      await page.locator('[data-herdr-permission-option="bypass"]').click()
      await page.locator('[data-herdr-terminal="t-local-bypass"]').waitFor()
      await page.locator('[data-herdr-permission-chip="bypass"]').waitFor()
      expect(await claudeComposer.inputValue()).toBe(
        'Keep my unsent prompt across permission restart',
      )

      await page.getByRole('button', { name: /Vela Release Helper/ }).click()
      await page
        .getByRole('heading', { name: 'Vela Release Helper', exact: true })
        .waitFor()
      const velaChip = page.locator('[data-herdr-permission-chip="ask"]')
      await velaChip.waitFor()
      await velaChip.click()
      await page
        .getByText(/Vela CLI permissions are managed by project/i)
        .waitFor()
      expect(
        await page
          .locator('[data-herdr-permission-option="bypass"]')
          .isDisabled(),
      ).toBe(true)
    } finally {
      await handle.dispose()
    }
  }, 30_000)
})
