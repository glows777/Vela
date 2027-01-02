import { afterEach, describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SkillSuggestionCard } from '../src/renderer/herdr/skill-suggestion-card.tsx'
import { applyLocalePreference } from '../src/renderer/i18n.tsx'
import { filterSettingsSearchEntries } from '../src/renderer/settings/settings-search.ts'
import { SkillExtractionSection } from '../src/renderer/settings/skill-extraction-section.tsx'
import type {
  DesktopPreferences,
  Message,
  SettingsState,
} from '../src/shared/bridge.ts'
import type { HerdrTranscriptState } from '../src/shared/herdr.ts'
import type {
  SkillExtractionSnapshot,
  SkillSuggestionActionResult,
  SkillSuggestionRecord,
  SkillSuggestionUpdate,
} from '../src/shared/herdr-skill-extraction.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'
import {
  makeLocalSpaceDocs,
  makeSnapshot,
  makeTerminal,
} from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

const SAMPLE_SKILL_MD = `---
name: deploy-staging
description: Safely deploy staging builds with migration checks.
---

# Deploy Staging

1. Run schema migration dry-run.
2. Push tag and verify health probe.
`

function makeSuggestion(
  overrides: Partial<SkillSuggestionRecord> = {},
): SkillSuggestionRecord {
  return {
    id: 'skill_1',
    sessionKey: 'codex:sess-1',
    terminal: 't-codex',
    turnId: 'm-assistant-1',
    status: 'pending',
    action: 'created',
    skillName: 'deploy-staging',
    skillDescription: 'Safely deploy staging builds with migration checks.',
    reasoning: 'Multi-step verified staging deployment workflow.',
    content: SAMPLE_SKILL_MD,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

afterEach(() => {
  applyLocalePreference('en', undefined, false)
})

describe('SkillSuggestionCard & SkillExtractionSection (static SSR)', () => {
  test('renders pending created/updated, error, accepted confirmation, and hides dismissed/analyzing', () => {
    const createdHtml = renderToStaticMarkup(
      createElement(SkillSuggestionCard, {
        suggestion: makeSuggestion(),
        terminalAddress: 't-codex',
      }),
    )
    expect(createdHtml).toContain('data-skill-suggestion-status="pending"')
    expect(createdHtml).toContain('New skill')
    expect(createdHtml).toContain('deploy-staging')
    expect(createdHtml).toContain(
      'Safely deploy staging builds with migration checks.',
    )
    expect(createdHtml).toContain(
      'Multi-step verified staging deployment workflow.',
    )
    expect(createdHtml).toContain('Preview SKILL.md')
    expect(createdHtml).toContain('Save skill')
    expect(createdHtml).toContain('Dismiss')
    expect(createdHtml).toContain(
      'Dismissing silences skill suggestions for this session.',
    )

    const updatedWithErrorHtml = renderToStaticMarkup(
      createElement(SkillSuggestionCard, {
        suggestion: makeSuggestion({
          action: 'updated',
          error: 'Target file is read-only.',
        }),
        terminalAddress: 't-codex',
      }),
    )
    expect(updatedWithErrorHtml).toContain('Update skill')
    expect(updatedWithErrorHtml).toContain('data-skill-suggestion-error="true"')
    expect(updatedWithErrorHtml).toContain('Target file is read-only.')

    const acceptedHtml = renderToStaticMarkup(
      createElement(SkillSuggestionCard, {
        suggestion: makeSuggestion({
          status: 'accepted',
          existingPath: '/Users/test/.agents/skills/deploy-staging',
          syncedEngines: ['claude', 'agy', 'pi', 'vela', 'codex'],
        }),
        terminalAddress: 't-codex',
        onHideAccepted: () => {},
      }),
    )
    expect(acceptedHtml).toContain('data-skill-suggestion-status="accepted"')
    expect(acceptedHtml).toContain('Saved skill')
    expect(acceptedHtml).toContain('~/.agents/skills/deploy-staging')
    for (const eng of ['claude', 'agy', 'pi', 'vela', 'codex']) {
      expect(acceptedHtml).toContain(`data-skill-synced-engine="${eng}"`)
    }
    expect(acceptedHtml).toContain('data-skill-suggestion-close="true"')

    const dismissedHtml = renderToStaticMarkup(
      createElement(SkillSuggestionCard, {
        suggestion: makeSuggestion({ status: 'dismissed' }),
        terminalAddress: 't-codex',
      }),
    )
    expect(dismissedHtml).toBe('')

    const analyzingHtml = renderToStaticMarkup(
      createElement(SkillSuggestionCard, {
        suggestion: makeSuggestion({ status: 'analyzing' }),
        terminalAddress: 't-codex',
      }),
    )
    expect(analyzingHtml).toBe('')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(SkillSuggestionCard, {
        suggestion: makeSuggestion(),
        terminalAddress: 't-codex',
      }),
    )
    expect(zhHtml).toContain('新建技能')
    expect(zhHtml).toContain('保存技能')
    expect(zhHtml).toContain('预览 SKILL.md')
    expect(zhHtml).toContain('忽略后本会话将不再提示技能建议。')
  })

  test('SkillExtractionSection renders defaults, utility-off hint, and bilingual ⌘F search hits', () => {
    const html = renderToStaticMarkup(
      createElement(SkillExtractionSection, {
        settings: {
          ...initialSettings,
          utilityModel: 'off',
          skillExtractionEnabled: true,
          skillExtractionMinToolCalls: 7,
          skillExtractionAutoSave: false,
        },
      }),
    )
    expect(html).toContain('data-skill-extraction-section="true"')
    expect(html).toContain('Skill Auto-Extraction')
    expect(html).toContain('value="7"')
    expect(html).toContain('data-skill-extraction-utility-off-hint="true"')

    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    const enHits = filterSettingsSearchEntries('skill extraction', tEn)
    expect(enHits.some((h) => h.entry.rowId === 'row-skill-extraction')).toBe(
      true,
    )
    expect(
      enHits.some((h) => h.entry.rowId === 'row-skill-extraction-min-tools'),
    ).toBe(true)
    expect(
      enHits.some((h) => h.entry.rowId === 'row-skill-extraction-auto-save'),
    ).toBe(true)
    expect(enHits.every((h) => h.entry.section === 'agents')).toBe(true)

    const zhHits = filterSettingsSearchEntries('技能 自动提炼', tZh)
    expect(zhHits.some((h) => h.entry.rowId === 'row-skill-extraction')).toBe(
      true,
    )
    const zhAutoSaveHits = filterSettingsSearchEntries('跳过审查', tZh)
    expect(
      zhAutoSaveHits.some(
        (h) => h.entry.rowId === 'row-skill-extraction-auto-save',
      ),
    ).toBe(true)
  })
})

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

declare global {
  interface Window {
    __skillUiTest?: {
      copiedTexts: string[]
      getCalls: string[]
      acceptCalls: Array<{ terminal: string; id: string }>
      dismissCalls: Array<{ terminal: string; id: string }>
      savedPrefPatches: Array<Partial<DesktopPreferences>>
      emitSkillSuggestion: (update: SkillSuggestionUpdate) => void
      resolveDelayedGet: (
        terminal: string,
        snap: SkillExtractionSnapshot,
      ) => void
      setHoldLocalGet: (hold: boolean) => void
      setFailNextGet: (errorText: string | null) => void
      setFailNextAccept: (errorText: string | null) => void
      setFailNextPrefSave: (errorText: string | null) => void
      addHiddenWindowSuggestion: (
        terminal: string,
        rec: SkillSuggestionRecord,
      ) => void
      emitReconnect: () => void
    }
  }
}

function makeTranscript(
  terminal: string,
  engine: 'codex' | 'claude',
): HerdrTranscriptState<Message> {
  const userMsg: Message = {
    id: `u-${terminal}`,
    sessionId: terminal,
    role: 'user',
    text: 'Run deployment verification',
    createdAt: '2026-12-30T06:00:00.000Z',
  }
  const assistantMsg: Message = {
    id: `a-${terminal}`,
    sessionId: terminal,
    role: 'assistant',
    text: 'Deployment verified cleanly.',
    createdAt: '2026-12-30T06:00:04.000Z',
  }
  return {
    terminal,
    binding: {
      kind: 'file',
      engine,
      sessionId: `sess-${terminal}`,
      source: 'pid',
    },
    messages: [userMsg, assistantMsg],
    canonicalTurns: [
      {
        id: userMsg.id,
        mergedMessageIds: [userMsg.id],
        message: userMsg,
        segments: [
          { kind: 'markdown', id: `seg-${userMsg.id}`, text: userMsg.text },
        ],
      },
      {
        id: assistantMsg.id,
        mergedMessageIds: [assistantMsg.id],
        message: assistantMsg,
        segments: [
          {
            kind: 'markdown',
            id: `seg-${assistantMsg.id}`,
            text: assistantMsg.text,
          },
        ],
      },
    ],
    hasEarlier: false,
    totalLines: 2,
  }
}

describe('Skill Auto-Extraction full-window Electron renderer flows', () => {
  test('exercises SkillSuggestionCard preview/copy/error/accept/close/dismiss, terminal-switch stale guard, multi-host addressing, and Settings clamping', async () => {
    const localAddr = 't-codex'
    const remoteAddr = 'bridge:mac-studio:t-remote'

    const localTerm = makeTerminal(localAddr, {
      engine: 'codex',
      name: localAddr,
      title: 'Local Staging Session',
      labels: { 'vela.gui_launch': '1', 'herdr.space': 'sp-vela' },
      argv: ['codex'],
      cwd: '/workspace/vela',
      pid: 5100,
      status_ms: 1_700_000_005_000,
      foreground: {
        pid: 5100,
        name: 'codex',
        argv: ['codex'],
        cwd: '/workspace/vela',
      },
      first_message: { sent: true, started: true, turn: 1 },
    })
    const remoteTerm = makeTerminal(remoteAddr, {
      engine: 'claude',
      name: remoteAddr,
      title: 'Remote Mac Session',
      labels: { 'vela.gui_launch': '1', 'herdr.space': 'sp-vela' },
      argv: ['claude'],
      cwd: '/workspace/vela',
      pid: 5200,
      status_ms: 1_700_000_006_000,
      foreground: {
        pid: 5200,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/vela',
      },
      first_message: { sent: true, started: true, turn: 1 },
    })

    const snapshot = makeSnapshot([localTerm, remoteTerm], {
      socketPath: '/tmp/herdr-skill-ui.sock',
      version: '0.1.24',
      coreName: 'default',
      docs: makeLocalSpaceDocs([localAddr, remoteAddr], {
        spaceName: 'vela',
        folder: '/workspace/vela',
        tabName: '1',
      }),
    })

    const settings: SettingsState = {
      ...initialSettings,
      model: 'deepseek/deepseek-chat',
      skillExtractionEnabled: true,
      skillExtractionMinToolCalls: 5,
      skillExtractionAutoSave: false,
      providers: [
        {
          name: 'deepseek',
          credential: 'auth.json',
          custom: false,
          models: [{ id: 'deepseek-flash' }, { id: 'deepseek-chat' }],
        },
      ],
    }

    const handle = await installHerdrUiBridge(
      page,
      {
        settings,
        snapshot,
        transcripts: {
          [localAddr]: makeTranscript(localAddr, 'codex'),
          [remoteAddr]: makeTranscript(remoteAddr, 'claude'),
        },
        defaultBypassPermissions: true,
        withDefaultWorkspaceInspector: true,
      },
      () => {
        const tb = window.__velaTestBridge!
        let currentSettings: SettingsState = {
          ...tb.getSettings(),
          homeDir: '/fixture/home',
          skillExtractionEnabled: true,
          skillExtractionMinToolCalls: 5,
          skillExtractionAutoSave: false,
        }
        const skillListeners = new Set<(u: SkillSuggestionUpdate) => void>()
        const delayedResolvers = new Map<
          string,
          Array<(snap: SkillExtractionSnapshot) => void>
        >()
        const copiedTexts: string[] = []
        const getCalls: string[] = []
        const acceptCalls: Array<{ terminal: string; id: string }> = []
        const dismissCalls: Array<{ terminal: string; id: string }> = []
        const savedPrefPatches: Array<Partial<DesktopPreferences>> = []
        let failNextAccept: string | null = 'Disk write failed (EACCES)'
        let failNextGet: string | null = 'SSH host disconnected'
        let failNextPrefSave: string | null = null
        let holdLocalGet = false
        const persistedByTerminal = new Map<string, SkillSuggestionRecord[]>()

        const baseSuggestion: SkillSuggestionRecord = {
          id: 'skill_local_1',
          sessionKey: 'codex:sess-t-codex',
          terminal: 't-codex',
          turnId: 'a-t-codex',
          status: 'pending',
          action: 'created',
          skillName: 'deploy-staging',
          skillDescription:
            'Safely deploy staging builds with migration checks.',
          reasoning: 'Multi-step verified staging deployment workflow.',
          content:
            '---\nname: deploy-staging\ndescription: Safely deploy staging builds.\n---\n\n# Deploy Staging\n',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        }

        const remoteSuggestion: SkillSuggestionRecord = {
          id: 'skill_remote_1',
          sessionKey: 'claude:sess-remote',
          terminal: 'bridge:mac-studio:t-remote',
          turnId: 'a-remote',
          status: 'pending',
          action: 'updated',
          skillName: 'xcode-sim-triage',
          skillDescription: 'Diagnose stuck iOS Simulator sessions.',
          reasoning: 'Repeated simctl verification loop.',
          content:
            '---\nname: xcode-sim-triage\ndescription: Diagnose stuck iOS Simulator sessions.\n---\n\n# Steps\n',
          createdAt: 1_700_000_010_000,
          updatedAt: 1_700_000_010_000,
        }

        persistedByTerminal.set('t-codex', [baseSuggestion])
        persistedByTerminal.set('bridge:mac-studio:t-remote', [
          remoteSuggestion,
        ])

        window.__skillUiTest = {
          copiedTexts,
          getCalls,
          acceptCalls,
          dismissCalls,
          savedPrefPatches,
          emitSkillSuggestion(update) {
            for (const fn of skillListeners) fn(update)
          },
          resolveDelayedGet(terminal, snap) {
            const list = delayedResolvers.get(terminal) ?? []
            delayedResolvers.delete(terminal)
            for (const resolve of list) resolve(snap)
          },
          setHoldLocalGet(hold) {
            holdLocalGet = hold
          },
          setFailNextGet(err) {
            failNextGet = err
          },
          setFailNextAccept(err) {
            failNextAccept = err
          },
          setFailNextPrefSave(err) {
            failNextPrefSave = err
          },
          addHiddenWindowSuggestion(terminal, rec) {
            const list = (persistedByTerminal.get(terminal) ?? []).filter(
              (item) => item.id !== rec.id,
            )
            list.unshift(rec)
            persistedByTerminal.set(terminal, list)
          },
          emitReconnect() {
            const cur = tb.getSnapshot()
            tb.emitSnapshot({
              ...cur,
              connection: 'disconnected',
            })
            setTimeout(() => {
              tb.emitSnapshot({
                ...tb.getSnapshot(),
                connection: 'connected',
              })
            }, 20)
          },
        }

        tb.patchHerdr({
          getSkillSuggestions: async (
            terminal: string,
          ): Promise<SkillExtractionSnapshot> => {
            getCalls.push(terminal)
            if (failNextGet) {
              throw new Error(failNextGet)
            }
            if (terminal === 't-codex') {
              if (!holdLocalGet) {
                return {
                  terminal,
                  sessionKey: 'codex:sess-t-codex',
                  silenced: false,
                  quietUntilMs: 0,
                  suggestions: [...(persistedByTerminal.get(terminal) ?? [])],
                }
              }
              return await new Promise<SkillExtractionSnapshot>((resolve) => {
                const existing = delayedResolvers.get(terminal) ?? []
                existing.push(resolve)
                delayedResolvers.set(terminal, existing)
              })
            }
            return {
              terminal,
              sessionKey: 'claude:sess-remote',
              silenced: false,
              quietUntilMs: 0,
              suggestions: [...(persistedByTerminal.get(terminal) ?? [])],
            }
          },
          onSkillSuggestion: (fn: (u: SkillSuggestionUpdate) => void) => {
            skillListeners.add(fn)
            return () => skillListeners.delete(fn)
          },
          acceptSkillSuggestion: async (
            terminal: string,
            id: string,
          ): Promise<SkillSuggestionActionResult> => {
            acceptCalls.push({ terminal, id })
            if (failNextAccept) {
              const err = failNextAccept
              failNextAccept = null
              return { ok: false, error: err }
            }
            const src =
              id === remoteSuggestion.id ? remoteSuggestion : baseSuggestion
            const accepted: SkillSuggestionRecord = {
              ...src,
              terminal,
              status: 'accepted',
              existingPath: `/Users/test/.agents/skills/${src.skillName}`,
              syncedEngines: ['claude', 'agy', 'pi', 'vela', 'codex'],
              error: null,
              updatedAt: Date.now(),
            }
            const nextList = (persistedByTerminal.get(terminal) ?? []).filter(
              (item) => item.id !== accepted.id,
            )
            nextList.unshift(accepted)
            persistedByTerminal.set(terminal, nextList)
            return { ok: true, suggestion: accepted }
          },
          dismissSkillSuggestion: async (
            terminal: string,
            id: string,
          ): Promise<SkillSuggestionActionResult> => {
            dismissCalls.push({ terminal, id })
            return {
              ok: true,
              suggestion: {
                ...baseSuggestion,
                id,
                terminal,
                status: 'dismissed',
                updatedAt: Date.now(),
              },
            }
          },
          getReplySuggestions: async () => ({
            terminal: 't-codex',
            turnHash: 'h1',
            chips: [],
            pending: false,
          }),
          onReplySuggestions: () => () => {},
          getStepSummaries: async () => ({ summaries: {}, pending: [] }),
          onStepSummary: () => () => {},
          listFiles: async () => [],
          getQueueState: async () => ({ terminal: 't-codex', items: [] }),
          onQueueUpdate: () => () => {},
          listArchivedChats: async () => [],
          listRewindPoints: async () => [],
          listWorktrees: async () => ({ isGitRepo: false, worktrees: [] }),
        })

        tb.patchBridge({
          settings: async () => currentSettings,
          savePreferences: async (patch: Partial<DesktopPreferences>) => {
            if (failNextPrefSave) {
              const err = failNextPrefSave
              failNextPrefSave = null
              throw new Error(err)
            }
            savedPrefPatches.push(patch)
            currentSettings = {
              ...currentSettings,
              ...(typeof patch.skillExtractionEnabled === 'boolean'
                ? { skillExtractionEnabled: patch.skillExtractionEnabled }
                : {}),
              ...(typeof patch.skillExtractionMinToolCalls === 'number'
                ? {
                    skillExtractionMinToolCalls: Math.max(
                      3,
                      Math.min(
                        15,
                        Math.trunc(patch.skillExtractionMinToolCalls),
                      ),
                    ),
                  }
                : {}),
              ...(typeof patch.skillExtractionAutoSave === 'boolean'
                ? { skillExtractionAutoSave: patch.skillExtractionAutoSave }
                : {}),
            }
            return currentSettings
          },
          copyMessageCode: async (code: string) => {
            copiedTexts.push(code)
          },
          onStatus: () => () => {},
          onFocus: () => () => {},
          onStateChanged: () => () => {},
          chooseFiles: async () => [],
        })
      },
    )

    try {
      await openRenderer()

      const sidebar = page.getByLabel('Sidebar')
      await sidebar
        .getByRole('button', { name: /Local Staging Session/ })
        .click()

      // Initial load failure surfaces loudly with actionable Retry (never silent empty state).
      const loadErr = page.locator('[data-skill-suggestions-load-error="true"]')
      await loadErr.waitFor({ state: 'visible' })
      expect(await loadErr.textContent()).toContain('SSH host disconnected')
      await page.evaluate(() => {
        window.__skillUiTest?.setFailNextGet(null)
      })
      await page.locator('[data-skill-suggestions-retry="true"]').click()

      // Retry succeeds -> pending card renders inline cleanly and error clears.
      const card = page.locator('[data-skill-suggestion-card="skill_local_1"]')
      await card.waitFor({ state: 'visible' })
      await loadErr.waitFor({ state: 'detached' })
      expect(await card.getAttribute('data-skill-suggestion-status')).toBe(
        'pending',
      )

      // Expand SKILL.md preview and copy content.
      await card
        .locator('[data-skill-suggestion-preview-toggle="true"]')
        .click()
      await card
        .locator('[data-skill-suggestion-preview="true"]')
        .waitFor({ state: 'visible' })
      await card.locator('[data-skill-suggestion-copy="true"]').click()
      await card.getByText('Copied').waitFor({ state: 'visible' })
      const copied = await page.evaluate(
        () => window.__skillUiTest?.copiedTexts ?? [],
      )
      expect(copied.length).toBe(1)
      expect(copied[0]).toContain('name: deploy-staging')

      // First Save fails -> inline error shown without losing card.
      await card.locator('[data-skill-suggestion-accept="true"]').click()
      await card
        .locator('[data-skill-suggestion-error="true"]')
        .waitFor({ state: 'visible' })
      expect(
        await card
          .locator('[data-skill-suggestion-error="true"]')
          .textContent(),
      ).toContain('Disk write failed (EACCES)')

      // Retry Save succeeds -> transitions to accepted confirmation with synced engines.
      await card.locator('[data-skill-suggestion-accept="true"]').click()
      await page
        .locator(
          '[data-skill-suggestion-card="skill_local_1"][data-skill-suggestion-status="accepted"]',
        )
        .waitFor({ state: 'visible' })
      expect(await card.locator('[data-skill-synced-engine]').count()).toBe(5)

      // Quiet close button hides accepted confirmation cleanly.
      await card.locator('[data-skill-suggestion-close="true"]').click()
      await card.waitFor({ state: 'detached' })

      // Live push arrives -> Dismiss calls dismissSkillSuggestion and hides card.
      await page.evaluate(() => {
        window.__skillUiTest?.emitSkillSuggestion({
          terminal: 't-codex',
          suggestion: {
            id: 'skill_local_2',
            sessionKey: 'codex:sess-t-codex',
            terminal: 't-codex',
            turnId: 'a-t-codex-2',
            status: 'pending',
            action: 'created',
            skillName: 'lint-fix-loop',
            skillDescription: 'Fix lint failures systematically.',
            reasoning: 'Repeatable lint triage.',
            content:
              '---\nname: lint-fix-loop\ndescription: Fix lint failures systematically.\n---\n\n# Steps\n',
            createdAt: 1_700_000_050_000,
            updatedAt: 1_700_000_050_000,
          },
        })
      })
      const pushedCard = page.locator(
        '[data-skill-suggestion-card="skill_local_2"]',
      )
      await pushedCard.waitFor({ state: 'visible' })
      await pushedCard.locator('[data-skill-suggestion-dismiss="true"]').click()
      await pushedCard.waitFor({ state: 'detached' })
      const dismissCalls = await page.evaluate(
        () => window.__skillUiTest?.dismissCalls ?? [],
      )
      expect(dismissCalls).toEqual([
        { terminal: 't-codex', id: 'skill_local_2' },
      ])

      // Multi-host addressing + stale-response guard across terminal switches + persistent hidden-accepted guard:
      // Switch to remote terminal, switch back to local (non-delayed) -> closed accepted `skill_local_1` MUST stay hidden!
      await sidebar.getByRole('button', { name: /Remote Mac Session/ }).click()
      const remoteCard = page.locator(
        '[data-skill-suggestion-card="skill_remote_1"]',
      )
      await remoteCard.waitFor({ state: 'visible' })

      await sidebar
        .getByRole('button', { name: /Local Staging Session/ })
        .click()
      await page.waitForTimeout(80)
      expect(
        await page
          .locator('[data-skill-suggestion-card="skill_local_1"]')
          .count(),
      ).toBe(0)

      // Hidden-window recovery (`⌘W`/`⌘H`): a suggestion generated while hidden misses `onSkillSuggestion`,
      // then `visibilitychange` back to `'visible'` automatically refetches and renders it.
      await page.evaluate(() => {
        window.__skillUiTest?.addHiddenWindowSuggestion('t-codex', {
          id: 'skill_visibility_1',
          sessionKey: 'codex:sess-t-codex',
          terminal: 't-codex',
          turnId: 'a-vis-1',
          status: 'pending',
          action: 'created',
          skillName: 'release-smoke-check',
          skillDescription:
            'Verify release artifacts after hidden-window turn.',
          reasoning: 'Generated while window was hidden.',
          content:
            '---\nname: release-smoke-check\ndescription: Verify release artifacts.\n---\n\n# Steps\n',
          createdAt: 1_700_000_060_000,
          updatedAt: 1_700_000_060_000,
        })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await page
        .locator('[data-skill-suggestion-card="skill_visibility_1"]')
        .waitFor({ state: 'visible' })

      // Switch back to remote, then hold local fetch & rapidly switch local -> remote to verify stale guard.
      await sidebar.getByRole('button', { name: /Remote Mac Session/ }).click()
      await remoteCard.waitFor({ state: 'visible' })

      await page.evaluate(() => {
        window.__skillUiTest?.setHoldLocalGet(true)
      })
      await sidebar
        .getByRole('button', { name: /Local Staging Session/ })
        .click()
      await sidebar.getByRole('button', { name: /Remote Mac Session/ }).click()
      await remoteCard.waitFor({ state: 'visible' })

      await page.evaluate(() => {
        window.__skillUiTest?.resolveDelayedGet('t-codex', {
          terminal: 't-codex',
          sessionKey: 'codex:sess-t-codex',
          silenced: false,
          quietUntilMs: 0,
          suggestions: [
            {
              id: 'skill_stale_leak',
              sessionKey: 'codex:sess-t-codex',
              terminal: 't-codex',
              turnId: 'a-stale',
              status: 'pending',
              action: 'created',
              skillName: 'stale-leak',
              skillDescription: 'Should never appear on remote terminal.',
              reasoning: 'Stale async response.',
              content:
                '---\nname: stale-leak\ndescription: Stale.\n---\n\n# Body\n',
              createdAt: 1_700_000_090_000,
              updatedAt: 1_700_000_090_000,
            },
          ],
        })
      })
      await page.waitForTimeout(60)
      expect(
        await page
          .locator('[data-skill-suggestion-card="skill_stale_leak"]')
          .count(),
      ).toBe(0)

      // Accept on remote terminal passes exact `bridge:mac-studio:t-remote` address.
      await remoteCard.locator('[data-skill-suggestion-accept="true"]').click()
      await page
        .locator(
          '[data-skill-suggestion-card="skill_remote_1"][data-skill-suggestion-status="accepted"]',
        )
        .waitFor({ state: 'visible' })

      // Host reconnect after a transient load error automatically reloads persisted suggestions.
      await page.evaluate(() => {
        window.__skillUiTest?.setFailNextGet(null)
        window.__skillUiTest?.emitReconnect()
      })
      await page.waitForTimeout(80)
      const callsAfterReconnect = await page.evaluate(
        () => window.__skillUiTest?.getCalls ?? [],
      )
      expect(
        callsAfterReconnect.filter((addr) => addr === remoteAddr).length,
      ).toBeGreaterThanOrEqual(2)
      const acceptCalls = await page.evaluate(
        () => window.__skillUiTest?.acceptCalls ?? [],
      )
      expect(acceptCalls[acceptCalls.length - 1]).toEqual({
        terminal: 'bridge:mac-studio:t-remote',
        id: 'skill_remote_1',
      })

      // Open Settings › Agents & Models and verify Skill Auto-Extraction controls.
      await sidebar
        .getByRole('button', { name: 'Settings', exact: true })
        .click()
      await page
        .getByRole('button', { name: 'Agents & Models', exact: true })
        .click()
      const section = page.locator('[data-skill-extraction-section="true"]')
      await section.waitFor({ state: 'visible' })
      await section.scrollIntoViewIfNeeded()

      // Clamping minToolCalls above 15 -> 15, below 3 -> 3, increment -> 4.
      const minInput = page.locator('[data-skill-extraction-min-input="true"]')
      await minInput.fill('99')
      await minInput.blur()
      expect(await minInput.inputValue()).toBe('15')

      await minInput.fill('1')
      await minInput.blur()
      expect(await minInput.inputValue()).toBe('3')

      await page.locator('[data-skill-extraction-min-inc="true"]').click()
      expect(await minInput.inputValue()).toBe('4')

      // Failed savePreferences rolls back the numeric input draft cleanly and surfaces inline error.
      await page.evaluate(() => {
        window.__skillUiTest?.setFailNextPrefSave('Preferences file locked')
      })
      await minInput.fill('12')
      await minInput.blur()
      await page
        .getByRole('alert')
        .filter({ hasText: 'Preferences file locked' })
        .waitFor({ state: 'visible' })
      expect(await minInput.inputValue()).toBe('4')

      // Opt-in auto-save toggle.
      const autoSaveSwitch = page
        .locator('[data-skill-extraction-auto-save-row="true"]')
        .getByRole('switch')
      await autoSaveSwitch.click()

      // Master enable toggle.
      const enabledSwitch = page
        .locator('[data-skill-extraction-enabled-row="true"]')
        .getByRole('switch')
      await enabledSwitch.click()

      const prefPatches = await page.evaluate(
        () => window.__skillUiTest?.savedPrefPatches ?? [],
      )
      expect(prefPatches).toEqual([
        { skillExtractionMinToolCalls: 15 },
        { skillExtractionMinToolCalls: 3 },
        { skillExtractionMinToolCalls: 4 },
        { skillExtractionAutoSave: true },
        { skillExtractionEnabled: false },
      ])
    } finally {
      await handle.dispose()
    }
  }, 30_000)
})
