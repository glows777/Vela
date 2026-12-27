import { expect } from 'bun:test'
import type { Locator, Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Message,
  Session,
  SettingsState,
  StreamEvent,
} from '../src/shared/bridge.ts'
import type { SessionBranchInfo } from '../src/shared/session-branching.ts'
import type { SessionDiff } from '../src/shared/worktree.ts'

type ReadingHarness = {
  copied: string[]
  branchActions: Array<{ entryId?: string; kind: string; label?: string }>
  holdNextDiff: () => void
  releaseDiff: (updated?: boolean) => void
  emit: (event: Event) => void
  setSession: (next: Session) => void
}

declare global {
  interface Window {
    __wave1Reading?: ReadingHarness
  }
}

function relativeLuminance(rgb: string): number {
  const parts = rgb.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0]
  const [r = 0, g = 0, b = 0] = parts.map((channel) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function makePatch(suffix: string): string {
  const lines = ['@@ -1,3 +1,38 @@']
  for (let i = 1; i <= 36; i++) {
    const num = String(i).padStart(2, '0')
    lines.push(
      `+export const line${num} = '${suffix}-${num}-inspector-diff-line'`,
    )
  }
  return lines.join('\n')
}

async function expectNoComposerOverlap(page: Page, picker: Locator) {
  const layout = await page.evaluate(
    async (dialog) => {
      await Promise.all(
        dialog.getAnimations().map((animation) => animation.finished),
      ).catch(() => {})
      const panel = dialog.getBoundingClientRect()
      const textarea = document
        .querySelector<HTMLTextAreaElement>('textarea[aria-label]')
        ?.getBoundingClientRect()
      const form = document
        .querySelector<HTMLFormElement>('form:has(textarea[aria-label])')
        ?.getBoundingClientRect()
      const trigger = document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Engine and model"]',
        )
        ?.getBoundingClientRect()
      return {
        panel: {
          top: panel.top,
          bottom: panel.bottom,
          left: panel.left,
          right: panel.right,
        },
        textarea: textarea
          ? { top: textarea.top, bottom: textarea.bottom }
          : null,
        form: form ? { top: form.top, bottom: form.bottom } : null,
        trigger: trigger ? { left: trigger.left } : null,
        width: innerWidth,
        height: innerHeight,
      }
    },
    (await picker.elementHandle())!,
  )
  expect(layout.textarea).not.toBeNull()
  const clearsTextarea =
    layout.panel.bottom <= layout.textarea!.top + 1 ||
    layout.panel.top >= layout.textarea!.bottom - 1
  expect(clearsTextarea, JSON.stringify(layout)).toBe(true)
  expect(layout.panel.top, JSON.stringify(layout)).toBeGreaterThanOrEqual(-1)
  expect(layout.panel.bottom, JSON.stringify(layout)).toBeLessThanOrEqual(
    layout.height + 1,
  )
  expect(layout.panel.left, JSON.stringify(layout)).toBeGreaterThanOrEqual(9)
  expect(layout.panel.right, JSON.stringify(layout)).toBeLessThanOrEqual(
    layout.width + 1,
  )
  if (layout.trigger) {
    const aligned =
      Math.abs(layout.panel.left - layout.trigger.left) <= 2 ||
      layout.panel.right >= layout.width - 12
    expect(aligned, JSON.stringify(layout)).toBe(true)
  }
}

const SAMPLE_CODE = [
  'export async function syncConversationAnchor(node: HTMLElement, id: string, reason: string, extraLongArgumentNameToVerifyHorizontalOverflowAndWrappingBehaviourInDesktopCodeBlocks: number) {',
  "  const rows = node.querySelectorAll<HTMLElement>('[data-reading-id],[data-streaming]') // scan",
  '  if (rows.length === 0) return { anchored: false, reason, count: 42 }',
  '  return { anchored: true, id, count: rows.length }',
  '}',
].join('\n')

const RICH_MARKDOWN = [
  'Reading and diff verification summary:',
  '',
  '| Module | File | Observation | Severity | Status | 备注说明 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| Conversation | `components/conversation.tsx` | Full ResizeObserver scan across transcript rows | P0 | Open | 5,146 条消息下每次滚动扫描全表 |',
  '| Message | `components/message.tsx` | Missing syntax highlight and overlapping Copy button | P1 | Fixed | 表格单词不再按字符折断 |',
  '| Inspector | `session/changes-view.tsx` | Diff area truncated to roughly six visible lines | P1 | Fixed | 撑满右侧 Inspector 剩余高度 |',
  '',
  '```ts',
  SAMPLE_CODE,
  '```',
  '',
  '- [x] Checked `desktop-v0.13.1` against `origin/main`',
  '- [ ] Verify dark mode sidebar and code block contrast',
].join('\n')

export type Wave1ReadingScenario =
  | 'markdown-and-code'
  | 'error-and-picker'
  | 'inspector-and-diff'
  | 'branch-tree'

export async function verifyWave1Reading(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  scenario: Wave1ReadingScenario,
) {
  const initialPatch = makePatch('initial')
  const updatedPatch = makePatch('updated')
  const script = await page.addInitScript(
    ({ settings, markdown, initialPatch, updatedPatch }) => {
      const listeners = new Set<(event: Event) => void>()
      const readingProject = {
        channel: 'local' as const,
        id: 'proj-w1-reading',
        name: 'Wave 1 Reading',
        cwd: '/fixture/repo',
        hubSessionId: 'w1-reading',
      }
      let session: Session = {
        channel: 'local',
        sessionId: 'w1-reading',
        chatKind: 'direct',
        chatId: null,
        projectId: readingProject.id,
        isHub: true,
        task: 'Wave 1 Reading',
        state: 'stopped',
        runId: 'run-w1-1',
        requester: { id: 'owner', name: 'You' },
        updatedAt: '2026-12-16T04:00:00.000Z',
        lastFailure: {
          runId: 'run-w1-1',
          message: 'Codex failed to resume thread (-32600): writer lock held.',
          errorKind: 'provider',
          retryText: 'retry reading',
        },
      }
      const messages: Message[] = [
        {
          id: 'u-1',
          sessionId: session.sessionId,
          role: 'user',
          text: 'Inspect reading layout and broken image retry.',
          createdAt: '2026-12-16T03:59:00.000Z',
          images: [{ source: 'original', name: 'missing.png' }],
        },
        {
          id: 'a-1',
          sessionId: session.sessionId,
          role: 'assistant',
          text: markdown,
          createdAt: '2026-12-16T03:59:30.000Z',
          tools: [
            {
              id: 'bash-live',
              name: 'bash',
              status: 'running',
              input: { command: 'bun run desktop:check' },
              output: 'Running static checks...\n',
            },
          ],
        },
      ]
      const branchInfo: SessionBranchInfo = {
        native: true,
        busy: false,
        leafId: 'b-3',
        canClone: true,
        entries: [
          {
            id: 'b-1',
            parentId: null,
            tipId: 'b-3',
            role: 'user',
            text: 'Prepare checkout',
            active: true,
          },
          {
            id: 'b-2',
            parentId: 'b-1',
            tipId: 'b-3',
            role: 'assistant',
            text: '| Module | Status |\n| --- | --- |\n| Diff | Ready |',
            active: true,
          },
          {
            id: 'b-3',
            parentId: 'b-2',
            tipId: 'b-3',
            role: 'user',
            text: 'Saved node',
            label: 'checkpoint',
            active: true,
          },
        ],
      }
      let holdDiff = false
      let useUpdatedDiff = false
      const pendingDiffs: Array<() => void> = []
      const harness: ReadingHarness = {
        copied: [],
        branchActions: [],
        holdNextDiff: () => {
          holdDiff = true
        },
        releaseDiff: (updated = true) => {
          useUpdatedDiff = updated
          holdDiff = false
          while (pendingDiffs.length > 0) pendingDiffs.shift()?.()
        },
        emit: (event) => {
          for (const listener of listeners) listener(event)
        },
        setSession: (next) => {
          session = next
        },
      }
      window.__wave1Reading = harness

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({
          ...settings,
          pinnedWorkspaces: ['/fixture/repo'],
        }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [readingProject],
        sessions: async () => [{ ...session }],
        messages: async () => ({ messages }),
        readUserImage: async () => undefined,
        copyMessageCode: async (text) => {
          harness.copied.push(text)
        },
        listDrivers: async () => [
          { id: 'vela', available: true },
          { id: 'codex', available: true },
        ],
        driverModels: async () => ({
          models: [
            { id: 'test-provider/original', name: 'Original' },
            { id: 'test-provider/fast', name: 'Fast' },
            { id: 'test-provider/deep', name: 'Deep' },
          ],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture/repo',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'medium',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
          usage: {
            tokens: 12000,
            contextWindow: 128000,
            percent: 9,
            costTotal: 0.012,
          },
          activeTools: ['read', 'edit'],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        sessionDiff: async (_sessionId, options): Promise<SessionDiff> => {
          if (holdDiff) {
            await new Promise<void>((resolve) => {
              pendingDiffs.push(resolve)
            })
          }
          const files = [
            {
              path: 'src/index.ts',
              untracked: false,
              additions: 36,
              deletions: 2,
              binary: false,
            },
            {
              path: 'src/helper.ts',
              untracked: true,
              additions: 12,
              deletions: 0,
              binary: false,
            },
          ]
          if (!options?.path) return { files }
          return {
            files,
            patch: {
              path: options.path,
              text: useUpdatedDiff ? updatedPatch : initialPatch,
              binary: false,
              truncated: false,
            },
          }
        },
        workspaceInspector: {
          gitStatus: async () => {
            if (holdDiff)
              await new Promise<void>((resolve) => {
                pendingDiffs.push(resolve)
              })
            return {
              isRepo: true,
              branch: 'main',
              ahead: 0,
              behind: 0,
              files: [
                {
                  path: 'src/index.ts',
                  status: 'M' as const,
                  staged: false,
                  additions: 36,
                  deletions: 2,
                  binary: false,
                },
                {
                  path: 'src/helper.ts',
                  status: '?' as const,
                  staged: false,
                  additions: 12,
                  deletions: 0,
                  binary: false,
                },
              ],
              totalAdditions: 48,
              totalDeletions: 2,
            }
          },
          gitDiff: async (_target, options) => ({
            path: options.path,
            text: useUpdatedDiff ? updatedPatch : initialPatch,
            binary: false,
            truncated: false,
          }),
        } as DesktopBridge['workspaceInspector'],
        branchInfo: async () => structuredClone(branchInfo),
        branchAction: async (_id, action) => {
          if (action.kind === 'label') {
            harness.branchActions.push({
              kind: action.kind,
              entryId: action.entryId,
              label: action.label,
            })
            const target = branchInfo.entries.find(
              (entry) => entry.id === action.entryId,
            )
            if (target) target.label = action.label
          } else {
            harness.branchActions.push({ kind: action.kind })
          }
          return {}
        },
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
      window.vela = { ...window.vela, ...bridge }
    },
    {
      settings: initialSettings,
      markdown: RICH_MARKDOWN,
      initialPatch,
      updatedPatch,
    },
  )

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()
    await page.evaluate(() => localStorage.removeItem('vela:inspector-width'))

    if (scenario === 'error-and-picker') {
      // EnginePicker on Home at 800x600 must not cover the Composer textarea.
      await page.setViewportSize({ width: 800, height: 600 })
      const homeEngine = page.getByRole('button', {
        name: 'Engine and model',
        exact: true,
      })
      const homePicker = page.getByRole('dialog', {
        name: 'Engine and model',
        exact: true,
      })
      await homeEngine.click()
      await homePicker.getByRole('group', { name: 'Model' }).waitFor()
      await expectNoComposerOverlap(page, homePicker)
      await page.keyboard.press('Escape')
      await homePicker.waitFor({ state: 'hidden' })
      await page.setViewportSize({ width: 1280, height: 800 })
    }

    // Open the fixture session.
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Wave 1 Reading Local' })
      .click()
    const assistant = page.locator('[data-role="assistant"]').first()
    await assistant.locator('pre code').waitFor()

    if (scenario === 'markdown-and-code') {
      // 1. Code block: header language, opaque non-overlapping Copy, Wrap toggle, syntax tokens.
      await assistant.getByText('ts', { exact: true }).waitFor()
      const copyBtn = assistant.getByRole('button', {
        name: 'Copy',
        exact: true,
      })
      const wrapBtn = assistant.getByRole('button', {
        name: 'Wrap',
        exact: true,
      })
      const pre = assistant.locator('pre:has(code)').first()
      const codeMetrics = await assistant.evaluate(() => {
        const preEl = document.querySelector<HTMLPreElement>(
          '[data-role="assistant"] pre:has(code)',
        )!
        const buttons = Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            '[data-role="assistant"] button',
          ),
        )
        const copy = buttons.find((b) => b.textContent?.trim() === 'Copy')!
        const copyStyle = getComputedStyle(copy)
        const preRect = preEl.getBoundingClientRect()
        const copyRect = copy.getBoundingClientRect()
        return {
          preWhiteSpace: getComputedStyle(preEl).whiteSpace,
          copyBg: copyStyle.backgroundColor,
          copyOpacity: Number(copyStyle.opacity),
          copyBottom: copyRect.bottom,
          preTop: preRect.top,
          kwCount: preEl.querySelectorAll('[data-token="kw"]').length,
          strCount: preEl.querySelectorAll('[data-token="str"]').length,
          cmCount: preEl.querySelectorAll('[data-token="cm"]').length,
          numCount: preEl.querySelectorAll('[data-token="num"]').length,
          typeCount: preEl.querySelectorAll('[data-token="type"]').length,
          hasOverflow: preEl.scrollWidth > preEl.clientWidth,
        }
      })
      expect(codeMetrics.preWhiteSpace).toBe('pre')
      expect(codeMetrics.copyOpacity).toBe(1)
      expect(codeMetrics.copyBg).not.toBe('rgba(0, 0, 0, 0)')
      expect(codeMetrics.copyBg).not.toBe('transparent')
      expect(codeMetrics.copyBottom).toBeLessThanOrEqual(codeMetrics.preTop + 1)
      expect(codeMetrics.kwCount).toBeGreaterThan(0)
      expect(codeMetrics.strCount).toBeGreaterThan(0)
      expect(codeMetrics.cmCount).toBeGreaterThan(0)
      expect(codeMetrics.numCount).toBeGreaterThan(0)
      expect(codeMetrics.typeCount).toBeGreaterThan(0)
      expect(codeMetrics.hasOverflow).toBe(true)

      await wrapBtn.click()
      const noWrapBtn = assistant.getByRole('button', {
        name: 'No wrap',
        exact: true,
      })
      expect(await noWrapBtn.getAttribute('aria-pressed')).toBe('true')
      expect(await pre.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe(
        'pre-wrap',
      )
      await noWrapBtn.click()
      expect(await pre.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe(
        'pre',
      )

      await copyBtn.click()
      await assistant
        .getByRole('button', { name: 'Copied', exact: true })
        .waitFor()
      expect(await page.evaluate(() => window.__wave1Reading?.copied)).toEqual([
        SAMPLE_CODE,
      ])

      // 2. Table: no overflow-wrap: anywhere, single-line words, horizontal scroll inside wrapper.
      const tableMetrics = await assistant.evaluate(() => {
        const table = document.querySelector<HTMLTableElement>(
          '[data-role="assistant"] table',
        )!
        const wrap = table.parentElement!
        const th = table.querySelector('th')!
        const td = table.querySelector('td')!
        return {
          wrapScrollWidth: wrap.scrollWidth,
          wrapClientWidth: wrap.clientWidth,
          wrapOverflowX: getComputedStyle(wrap).overflowX,
          thWrap: getComputedStyle(th).overflowWrap,
          tdWrap: getComputedStyle(td).overflowWrap,
          tdWhiteSpace: getComputedStyle(td).whiteSpace,
          tdHeight: td.getBoundingClientRect().height,
          tdText: td.textContent?.trim(),
        }
      })
      expect(tableMetrics.tdText).toBe('Conversation')
      expect(tableMetrics.thWrap).not.toBe('anywhere')
      expect(tableMetrics.tdWrap).not.toBe('anywhere')
      expect(tableMetrics.tdWhiteSpace).toBe('nowrap')
      expect(tableMetrics.tdHeight).toBeLessThanOrEqual(44)
      expect(tableMetrics.wrapScrollWidth).toBeGreaterThan(
        tableMetrics.wrapClientWidth,
      )
      expect(['auto', 'scroll']).toContain(tableMetrics.wrapOverflowX)

      // 3. GFM task list: no bullet disc, custom checkbox appearance, inline code stays inline.
      const taskMetrics = await assistant.evaluate(() => {
        const ul = document.querySelector<HTMLUListElement>(
          '[data-role="assistant"] ul.contains-task-list',
        )!
        const items = Array.from(
          ul.querySelectorAll<HTMLLIElement>('li.task-list-item'),
        )
        const [checked, unchecked] = items.map(
          (li) => li.querySelector<HTMLInputElement>('input[type="checkbox"]')!,
        )
        const firstCode = items[0]!.querySelector('code')!
        return {
          ulListStyle: getComputedStyle(ul).listStyleType,
          liListStyle: getComputedStyle(items[0]!).listStyleType,
          appearance: getComputedStyle(checked!).appearance,
          checkedBg: getComputedStyle(checked!).backgroundColor,
          uncheckedBg: getComputedStyle(unchecked!).backgroundColor,
          liHeight: items[0]!.getBoundingClientRect().height,
          codeTop: firstCode.getBoundingClientRect().top,
          liTop: items[0]!.getBoundingClientRect().top,
        }
      })
      expect(taskMetrics.ulListStyle).toBe('none')
      expect(taskMetrics.liListStyle).toBe('none')
      expect(taskMetrics.appearance).toBe('none')
      expect(taskMetrics.checkedBg).not.toBe(taskMetrics.uncheckedBg)
      expect(taskMetrics.liHeight).toBeLessThanOrEqual(40)
      expect(Math.abs(taskMetrics.codeTop - taskMetrics.liTop)).toBeLessThan(12)

      // 4. Failed-image Retry button is styled with Desktop tokens (no raw browser default underline/box).
      const userMsg = page.locator('[data-reading-id="u-1"]')
      await userMsg.scrollIntoViewIfNeeded()
      const imgRetry = userMsg.getByRole('button', {
        name: 'Retry',
        exact: true,
      })
      await imgRetry.waitFor()
      const retryStyle = await imgRetry.evaluate((el) => {
        const s = getComputedStyle(el)
        return {
          radius: Number.parseFloat(s.borderTopLeftRadius),
          textDecoration: s.textDecorationLine,
          bg: s.backgroundColor,
        }
      })
      expect(retryStyle.radius).toBeGreaterThanOrEqual(6)
      expect(retryStyle.textDecoration).toBe('none')

      // 5. Dark-mode bashCard live running dot contrast >= 3:1 (and syntax tokens exist across themes).
      for (const theme of ['light', 'dark', 'high-contrast'] as const) {
        await page.evaluate((next) => {
          document.documentElement.dataset.theme = next
        }, theme)
        const colors = await page.evaluate(() => {
          const card = document.querySelector<HTMLElement>(
            '[data-tool-name="bash"][data-tool-status="running"] [data-bash-drawer="true"]',
          )!
          const head = card.firstElementChild as HTMLElement
          const dot = head.querySelector<HTMLElement>('span span')!
          const root = getComputedStyle(document.documentElement)
          return {
            headBg: getComputedStyle(head).backgroundColor,
            dotBg: getComputedStyle(dot).backgroundColor,
            synKw: root.getPropertyValue('--vela-syn-kw').trim(),
            codeBg: root.getPropertyValue('--vela-code-bg').trim(),
            codeHead: root.getPropertyValue('--vela-code-head').trim(),
            needRing: root.getPropertyValue('--vela-need-ring').trim(),
          }
        })
        expect(
          contrastRatio(colors.dotBg, colors.headBg),
          `${theme} bashDot contrast: ${JSON.stringify(colors)}`,
        ).toBeGreaterThanOrEqual(3)
        expect(colors.synKw).not.toBe('')
        expect(colors.codeBg).not.toBe('')
        expect(colors.codeHead).not.toBe('')
        expect(colors.needRing).not.toBe('')
      }
      await page.evaluate(() => {
        delete document.documentElement.dataset.theme
      })

      // 7. Streaming CodeBlock stays mounted across deltas (preserves Wrap state).
      const streamPreSame = await page.evaluate(async () => {
        const settle = () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
          )
        const emit = (value: StreamEvent) =>
          window.__wave1Reading?.emit({
            type: 'stream',
            channel: 'local',
            value,
          })
        const ids = { sessionId: 'w1-reading', runId: 'run-stream' }
        emit({ ...ids, type: 'run_started' })
        emit({
          ...ids,
          type: 'text_delta',
          contentIndex: 0,
          delta: '```ts\nconst a = 1',
        })
        await settle()
        const live = document.querySelector<HTMLElement>('[data-streaming]')!
        const preBefore = live.querySelector('pre')
        const wrap = Array.from(live.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === 'Wrap',
        )
        wrap?.click()
        await settle()
        emit({
          ...ids,
          type: 'text_delta',
          contentIndex: 0,
          delta: '\nconst b = 2\n```',
        })
        await settle()
        const preAfter = live.querySelector('pre')
        const keptWrap = Array.from(live.querySelectorAll('button')).some(
          (b) =>
            b.textContent?.trim() === 'No wrap' &&
            b.getAttribute('aria-pressed') === 'true',
        )
        emit({ ...ids, type: 'run_finished' })
        await settle()
        return { same: preBefore !== null && preBefore === preAfter, keptWrap }
      })
      expect(streamPreSame).toEqual({ same: true, keptWrap: true })
      return
    }

    if (scenario === 'error-and-picker') {
      // 6. D1 compact error strip (role="alert", heading, Retry, Copy, Dismiss, 3px left accent, long <details>).
      const alert = page.getByRole('alert')
      await alert.scrollIntoViewIfNeeded()
      await alert
        .getByText('Vela stopped on an error.', { exact: true })
        .waitFor()
      await alert.getByRole('button', { name: 'Retry', exact: true }).waitFor()
      await alert.getByRole('button', { name: 'Copy', exact: true }).waitFor()
      await alert
        .getByRole('button', { name: 'Dismiss', exact: true })
        .waitFor()
      const alertStyle = await alert.evaluate((el) => {
        const s = getComputedStyle(el)
        return {
          borderLeftWidth: s.borderLeftWidth,
          radius: s.borderTopLeftRadius,
          details: el.querySelectorAll('details').length,
        }
      })
      expect(alertStyle.borderLeftWidth).toBe('3px')
      expect(alertStyle.radius).toBe('10px')
      expect(alertStyle.details).toBe(0)

      await page.evaluate(() => {
        const longMsg = 'L1\nL2\nL3\nL4\nL5 stack detail'
        const next: Session = {
          channel: 'local',
          sessionId: 'w1-reading',
          chatKind: 'direct',
          chatId: null,
          projectId: 'proj-w1-reading',
          isHub: true,
          workspaceCwd: '/fixture/repo',
          task: 'Wave 1 Reading',
          state: 'stopped',
          runId: 'run-w1-2',
          requester: { id: 'owner', name: 'You' },
          updatedAt: '2026-12-16T04:01:00.000Z',
          lastFailure: {
            runId: 'run-w1-2',
            message: longMsg,
            errorKind: 'provider',
            retryText: 'retry reading',
          },
        }
        window.__wave1Reading?.setSession(next)
        window.__wave1Reading?.emit({
          type: 'local',
          channel: 'local',
          value: {
            version: 1,
            id: 'ev-long-err',
            time: next.updatedAt,
            type: 'session',
            sessionId: next.sessionId,
            runId: 'run-w1-2',
            data: next,
          },
        })
      })
      await alert.locator('details').waitFor()
      expect(await alert.locator('details').count()).toBe(1)

      // 8. EnginePicker on Session page never overlaps the Composer textarea.
      const sessionEngine = page.getByRole('button', {
        name: 'Engine and model',
        exact: true,
      })
      const sessionPicker = page.getByRole('dialog', {
        name: 'Engine and model',
        exact: true,
      })
      await sessionEngine.click()
      await sessionPicker.getByRole('group', { name: 'Model' }).waitFor()
      await expectNoComposerOverlap(page, sessionPicker)
      await page.keyboard.press('Escape')
      await sessionPicker.waitFor({ state: 'hidden' })
      return
    }

    // 9. Inspector: default 480px, borderless 52px header, drag resize, narrow clamp.
    await page.getByRole('button', { name: 'Toggle Inspector' }).click()
    const inspector = page.getByRole('complementary', { name: 'Inspector' })
    await inspector.waitFor()

    if (scenario === 'inspector-and-diff') {
      const inspBox = (await inspector.boundingBox())!
      expect(Math.round(inspBox.width)).toBe(480)
      const headStyle = await inspector.locator('header').evaluate((el) => {
        const s = getComputedStyle(el)
        return {
          height: Math.round(el.getBoundingClientRect().height),
          borderBottomWidth: s.borderBottomWidth,
        }
      })
      expect(headStyle).toEqual({ height: 52, borderBottomWidth: '0px' })

      // Wait for the motion.aside slide-in (x: 16 -> 0) to finish before grabbing the 5px resizer.
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>(
          'aside[aria-label="Inspector"]',
        )
        return (
          el !== null &&
          Math.abs(el.getBoundingClientRect().right - innerWidth) <= 1
        )
      })
      await inspector.evaluate((el) =>
        Promise.all(
          el
            .getAnimations({ subtree: true })
            .map((animation) => animation.finished),
        ).catch(() => {}),
      )
      const resizer = inspector.getByRole('separator', {
        name: 'Resize inspector panel',
      })
      await resizer.hover()
      const resizerBox = (await resizer.boundingBox())!
      const startX = resizerBox.x + resizerBox.width / 2
      const startY = resizerBox.y + 120
      await page.mouse.move(startX, startY)
      await page.mouse.down()
      await page.mouse.move(startX - 80, startY, { steps: 6 })
      await page.mouse.up()
      await page.waitForFunction(
        () =>
          (document
            .querySelector<HTMLElement>('aside[aria-label="Inspector"]')
            ?.getBoundingClientRect().width ?? 0) > 520,
      )
      const resizedBox = (await inspector.boundingBox())!
      expect(resizedBox.width).toBeGreaterThan(520)
      await resizer.dblclick()
      await page.waitForFunction(
        () =>
          Math.round(
            document
              .querySelector<HTMLElement>('aside[aria-label="Inspector"]')
              ?.getBoundingClientRect().width ?? 0,
          ) === 480,
      )
      const resetBox = (await inspector.boundingBox())!
      expect(Math.round(resetBox.width)).toBe(480)

      await page.setViewportSize({ width: 1040, height: 800 })
      await page.waitForFunction(
        () =>
          (document
            .querySelector<HTMLElement>('aside[aria-label="Inspector"]')
            ?.getBoundingClientRect().width ?? 999) <= 400,
      )
      await page.setViewportSize({ width: 800, height: 600 })
      await page.waitForFunction(
        () =>
          (document
            .querySelector<HTMLElement>('aside[aria-label="Inspector"]')
            ?.getBoundingClientRect().width ?? 999) < 480,
      )
      const narrowBox = (await inspector.boundingBox())!
      expect(narrowBox.width).toBeLessThan(480)
      expect(narrowBox.x).toBeGreaterThanOrEqual(0)
      expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(801)
      await page.setViewportSize({ width: 1280, height: 800 })

      // 10. ChangePanel: full-height diff & no flicker on updatedAt refresh.
      await inspector.getByRole('tab', { name: 'Changes', exact: true }).click()
      const patch = inspector.getByLabel('File diff').locator('table')
      await patch.getByText('initial-01-inspector-diff-line').waitFor()
      const patchBox = (await patch.boundingBox())!
      expect(patchBox.height).toBeGreaterThanOrEqual(360)

      await page.evaluate(() => {
        window.__wave1Reading?.holdNextDiff()
        const next: Session = {
          channel: 'local',
          sessionId: 'w1-reading',
          chatKind: 'direct',
          chatId: null,
          projectId: 'proj-w1-reading',
          isHub: true,
          workspaceCwd: '/fixture/repo',
          task: 'Wave 1 Reading',
          state: 'stopped',
          runId: 'run-w1-2',
          requester: { id: 'owner', name: 'You' },
          updatedAt: '2026-12-16T04:02:00.000Z',
        }
        window.__wave1Reading?.setSession(next)
        window.__wave1Reading?.emit({
          type: 'local',
          channel: 'local',
          value: {
            version: 1,
            id: 'ev-diff-tick',
            time: next.updatedAt,
            type: 'session',
            sessionId: next.sessionId,
            data: next,
          },
        })
      })
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      expect(await inspector.getByText('Loading changes…').count()).toBe(0)
      expect(await inspector.getByText('Loading diff…').count()).toBe(0)
      expect(
        await patch.getByText('initial-01-inspector-diff-line').count(),
      ).toBe(1)
      await page.evaluate(() => window.__wave1Reading?.releaseDiff(true))
      await patch.getByText('updated-01-inspector-diff-line').waitFor()

      // 10b. End-to-end App -> ProjectPage -> SessionInspector macOS traffic-light clearance when maximized with collapsed sidebar.
      const isMac = await page.evaluate(() =>
        navigator.platform.startsWith('Mac'),
      )
      await page.getByRole('button', { name: 'Hide sidebar' }).click()
      await inspector.getByRole('button', { name: 'Expand inspector' }).click()
      const inspHeader = inspector.locator('header').first()
      expect(await inspHeader.getAttribute('data-maximized')).toBe('true')
      expect(await inspHeader.getAttribute('data-sidebar-collapsed')).toBe(
        'true',
      )
      expect(await inspHeader.getAttribute('data-mac')).toBe(
        isMac ? 'true' : null,
      )
      expect(
        await inspHeader.evaluate((el) => getComputedStyle(el).paddingLeft),
      ).toBe(isMac ? '84px' : '14px')
      await inspector.getByRole('button', { name: 'Restore inspector' }).click()
      await page.getByRole('button', { name: 'Show sidebar' }).click()
      return
    }

    // 11. BranchTree: collapsed Bookmark inputs & stripped Markdown pipe/table syntax.
    await inspector
      .getByRole('tab', { name: 'Branch Tree', exact: true })
      .click()
    const tree = inspector.getByRole('list', { name: 'Session branches' })
    await tree.getByRole('button', { name: /Prepare checkout/ }).waitFor()
    expect(await tree.locator('input').count()).toBe(0)
    const tableNodeText = await tree
      .getByRole('listitem')
      .nth(1)
      .locator('button')
      .first()
      .innerText()
    expect(tableNodeText).toContain('Module')
    expect(tableNodeText).toContain('Diff')
    expect(tableNodeText).not.toContain('|')
    expect(tableNodeText).not.toContain('---')
    await tree.getByRole('button', { name: /checkpoint/ }).waitFor()

    const firstRow = tree.getByRole('listitem').first()
    await firstRow.getByRole('button', { name: 'Add bookmark' }).click()
    const bookmarkInput = tree.getByLabel('Bookmark for Prepare checkout')
    await bookmarkInput.waitFor()
    await bookmarkInput.press('Escape')
    await bookmarkInput.waitFor({ state: 'detached' })
    expect(
      await page.evaluate(() => window.__wave1Reading?.branchActions),
    ).toEqual([])

    await firstRow.getByRole('button', { name: 'Add bookmark' }).click()
    await bookmarkInput.fill('original')
    await bookmarkInput.press('Enter')
    await bookmarkInput.waitFor({ state: 'detached' })
    expect(
      await page.evaluate(() => window.__wave1Reading?.branchActions),
    ).toEqual([{ kind: 'label', entryId: 'b-1', label: 'original' }])
  } finally {
    await script.dispose()
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme
      localStorage.removeItem('vela:inspector-width')
    })
    await page.setViewportSize({ width: 1280, height: 800 })
  }
}
