import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge, Message } from '../src/shared/bridge.ts'
import type {
  HerdrBridge,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

const redPNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

declare global {
  interface Window {
    __a4UiTest?: {
      openedLinks: string[]
      copiedImages: string[]
    }
  }
}

async function installA4Fixture() {
  const pngUrl = `data:image/png;base64,${redPNG}`
  const terminal: HerdrTerminal = {
    address: 't-a4-1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Slice A4 Demo',
    labels: { 'herdr.space': 'sp-a4' },
    argv: ['claude'],
    cwd: '/fixture/vela',
    state: 'live',
    created_ms: Date.UTC(2026, 11, 25, 9, 0, 0),
    finished_ms: null,
    pid: 3100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'done', app: 'claude' },
    status_ms: Date.UTC(2026, 11, 25, 9, 5, 0),
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-t-a4-1',
  }

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.24',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: false,
    sessionTitles: {},
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-a4',
            name: 'vela',
            folder: '/fixture/vela',
            tabs: [
              { id: 'tab-1', name: 'Slice A4 Demo', terminals: ['t-a4-1'] },
            ],
          },
        ],
      },
    },
    terminals: [terminal],
  }

  const oldCode = [
    'const line1 = 1',
    'const line2 = 2',
    'const line3 = 3',
    'const line4 = 4',
    'const line5 = 5',
    'const line6 = 6',
    'const line7 = 7',
    'const line8 = 8',
    'const target = "old"',
    'const tail1 = 10',
    'const tail2 = 11',
  ].join('\n')
  const newCode = [
    'const line1 = 1',
    'const line2 = 2',
    'const line3 = 3',
    'const line4 = 4',
    'const line5 = 5',
    'const line6 = 6',
    'const line7 = 7',
    'const line8 = 8',
    'const target = "new"',
    'const added = true',
    'const tail1 = 10',
    'const tail2 = 11',
  ].join('\n')

  const transcript: HerdrTranscriptState<Message> = {
    terminal: 't-a4-1',
    binding: {
      kind: 'file',
      engine: 'claude',
      sessionId: 'sid-a4',
      source: 'pid',
    },
    messages: [
      {
        id: 'u-1',
        sessionId: 't-a4-1',
        role: 'user',
        text: 'Update target and capture preview',
        createdAt: '2026-12-25T09:01:00.000Z',
      },
      {
        id: 'a-1',
        sessionId: 't-a4-1',
        role: 'assistant',
        text: 'Updated `src/app.ts` and saved preview.\n\n![Preview](/fixture/vela/preview.png)',
        thinking:
          '**Strategy** for `src/app.ts`:\n\n- Patch **target** line\n- Check Linear issue',
        durationMs: 6000,
        createdAt: '2026-12-25T09:01:06.000Z',
        tools: [
          {
            id: 'tool-edit-1',
            name: 'Edit',
            input: {
              file_path: '/fixture/vela/src/app.ts',
              old_string: oldCode,
              new_string: newCode,
              StartLine: 10,
            },
            status: 'done',
          },
          {
            id: 'tool-edit-2',
            name: 'Edit',
            input: {
              file_path: '/fixture/vela/src/app.ts',
              old_string: 'const tail2 = 11',
              new_string: 'const tail2 = 12',
            },
            status: 'done',
          },
          {
            id: 'tool-mcp-1',
            name: 'mcp__linear__get_issue',
            input: {
              id: 'ENG-42',
              team: 'Desktop',
              docs: 'See https://linear.app/vela/issue/ENG-42 for context.',
            },
            output: 'Issue ENG-42: In Progress',
            status: 'done',
            resultBlocks: [
              {
                type: 'image',
                index: 0,
                image: {
                  name: 'tool-shot.png',
                  ref: { kind: 'message', messageId: 'a-1', part: 0 },
                },
              },
            ],
          },
        ],
        blocks: [
          {
            type: 'thinking',
            text: '**Strategy** for `src/app.ts`:\n\n- Patch **target** line\n- Check Linear issue',
          },
          { type: 'tool', id: 'tool-edit-1' },
          { type: 'tool', id: 'tool-edit-2' },
          { type: 'tool', id: 'tool-mcp-1' },
          {
            type: 'text',
            text: 'Updated `src/app.ts` and saved preview.\n\n![Preview](/fixture/vela/preview.png)',
          },
        ],
      },
      {
        id: 'u-2',
        sessionId: 't-a4-1',
        role: 'user',
        text: 'Explain briefly',
        createdAt: '2026-12-25T09:02:00.000Z',
      },
      {
        id: 'a-2',
        sessionId: 't-a4-1',
        role: 'assistant',
        thinking: '**Standalone** reasoning with `inline_code`',
        text: 'All checks look good.',
        createdAt: '2026-12-25T09:02:02.000Z',
      },
    ],
    hasEarlier: false,
    totalLines: 4,
  }

  return page.addInitScript(
    ({ settings, herdrSnapshot, transcript, pngUrl }) => {
      const openedLinks: string[] = []
      const copiedImages: string[] = []
      window.__a4UiTest = { openedLinks, copiedImages }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [],
        sessions: async () => [],
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off'],
        }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        openMessageLink: async (href) => {
          openedLinks.push(href)
        },
        readOutputImage: async () => pngUrl,
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        artifacts: {
          ...window.vela?.artifacts,
          copyImage: async (input) => {
            copiedImages.push(input.pngBase64)
          },
          saveFile: async () => ({ saved: true, path: '/tmp/annotated.png' }),
        } as DesktopBridge['artifacts'],
        herdr: {
          getSnapshot: async () => structuredClone(herdrSnapshot),
          onSnapshot: () => () => {},
          reconnect: async () => {},
          run: async () => herdrSnapshot.terminals[0]!,
          get: async () => herdrSnapshot.terminals[0]!,
          kill: async () => herdrSnapshot.terminals[0]!,
          rm: async () => {},
          label: async () => herdrSnapshot.terminals[0]!,
          rename: async () => herdrSnapshot.terminals[0]!,
          markSeen: async () => {},
          markUnread: async () => {},
          setPinned: async () => herdrSnapshot.terminals[0]!,
          send: async () => ({ turn: 3, started: true, status: 'working' }),
          keys: async () => ({ turn: 3, status: 'idle' }),
          interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
          put: async () => ({ path: '/tmp/file', bytes: 4 }),
          readAttachmentImage: async () => undefined,
          readAssistantImage: async () => pngUrl,
          readScreen: async () => ({
            text: '',
            complete: true,
            how: 'screen',
            why: null,
          }),
          openInHerdr: async () => {},
          renameSpace: async () => {},
          machineConnect: async () => {
            throw Error('no machines')
          },
          machineAdd: async () => {
            throw Error('no machines')
          },
          machineRename: async () => {
            throw Error('no machines')
          },
          machineRm: async () => {},
          attach: async () => ({
            terminal: herdrSnapshot.terminals[0]!,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }),
          getTranscript: async () => structuredClone(transcript),
          unwatchTranscript: async () => {},
          loadEarlierTranscript: async () => structuredClone(transcript),
          listTranscriptCandidates: async () => [],
          bindTranscript: async () => structuredClone(transcript),
          onTranscriptUpdate: () => () => {},
          onLivePreview: () => () => {},
          getApproval: async () => null,
          resolveApproval: async () => ({ ok: true, via: 'keys' }),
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
            status: 'answered',
            answer: '',
            thread: null,
            via: 'summary',
          }),
          cancelSideChat: async () => {},
          closeSideChat: async () => {},
          getModelControl: async () => null,
          applyModelChange: async () => ({
            ok: false,
            status: 'unsupported',
            message: '',
            state: null,
          }),
          listCommands: async () => [],
          enqueueMessage: async (input) => ({
            id: 'hq-mock',
            text: input.text,
            createdAt: Date.now(),
            attachments: [],
          }),
          steerMessage: async () => ({
            dispatched: true,
            steered: false,
            engine: null,
            uploadedPaths: [],
          }),
          sendQueuedNow: async () => ({
            dispatched: false,
            steered: false,
            uploadedPaths: [],
          }),
          takeQueuedMessage: async () => null,
          removeQueuedMessage: async () => false,
          clearQueue: async () => {},
        } satisfies HerdrBridge<Message>,
        workspaceInspector: {
          gitStatus: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 0,
            behind: 0,
            files: [
              {
                path: 'src/app.ts',
                status: 'M',
                staged: false,
                additions: 3,
                deletions: 2,
              },
            ],
            totalAdditions: 3,
            totalDeletions: 2,
          }),
          gitDiff: async () => ({
            patch: '@@ -1,2 +1,3 @@\n-old\n+new\n+added\n',
            truncated: false,
            binary: false,
          }),
        } as unknown as DesktopBridge['workspaceInspector'],
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    { settings: initialSettings, herdrSnapshot, transcript, pngUrl },
  )
}

test('Slice A4 end-to-end UI: Thinking Markdown, LCS diff, MCP key-value fields, collapsed tool images, +N -M footer, and Annotate -> Composer', async () => {
  const script = await installA4Fixture()
  try {
    await page.setViewportSize({ width: 1200, height: 820 })
    await openRenderer()
    await page
      .locator('aside[aria-label="Sidebar"] button')
      .filter({ hasText: 'Slice A4 Demo' })
      .first()
      .click()

    const turn1 = page.locator('[data-reading-id="a-1"]')
    await turn1.waitFor()

    // 1. Smart step summary deduplicates repeated Edit(src/app.ts) & names MCP tool,
    //    and renders tool-result images beneath collapsed settled step run.
    const stepTrigger = turn1.locator('[data-step-block="true"] > button')
    const stepLabel = await stepTrigger.textContent()
    expect(stepLabel).toContain('Edited 1 file')
    expect(stepLabel).toContain('Get issue ENG-42')
    expect(stepLabel).not.toContain('other step')
    await turn1.locator('[data-step-collapsed-images="true"]').waitFor()

    // 2. Expand step block -> verify step thought Markdown, LCS EditDiffView, and MCP key/value rows.
    await stepTrigger.click()
    const stepThought = turn1.locator('[data-step-thought="true"]')
    await stepThought.waitFor()
    expect(await stepThought.locator('strong').first().textContent()).toBe(
      'Strategy',
    )
    expect(await stepThought.locator('code').first().textContent()).toBe(
      'src/app.ts',
    )
    expect(await stepThought.textContent()).not.toContain('**Strategy**')

    // Expand Edit tool -> verify interleaved LCS diff with line numbers and clickable collapsed context.
    const editToolBtn = turn1
      .locator('[data-tool-name="Edit"]')
      .first()
      .locator('> button')
    await editToolBtn.click()
    const diffBox = turn1.locator('[data-edit-diff="true"]').first()
    await diffBox.waitFor()
    expect(await diffBox.locator('[data-diff-op="remove"]').count()).toBe(1)
    expect(await diffBox.locator('[data-diff-op="add"]').count()).toBe(2)
    const collapseBtn = diffBox.locator('[data-diff-collapsed="true"]')
    await collapseBtn.waitFor()
    await collapseBtn.click()
    expect(await diffBox.locator('[data-diff-collapsed="true"]').count()).toBe(
      0,
    )
    expect(await diffBox.textContent()).toContain('const line1 = 1')

    // Expand MCP tool -> verify 2-column key/value rows omitting primary `id` and linkifying URL.
    const mcpToolBtn = turn1
      .locator('[data-tool-name="mcp__linear__get_issue"] > button')
      .first()
    await mcpToolBtn.click()
    const fields = turn1.locator('[data-tool-fields="true"]')
    await fields.waitFor()
    expect(await fields.locator('[data-tool-field-key="id"]').count()).toBe(0)
    expect(
      await fields.locator('[data-tool-field-key="team"]').textContent(),
    ).toContain('Desktop')
    const urlLink = fields.locator(
      'a[href="https://linear.app/vela/issue/ENG-42"]',
    )
    await urlLink.waitFor()
    await urlLink.click()
    await page.waitForFunction(
      () =>
        window.__a4UiTest?.openedLinks[0] ===
        'https://linear.app/vela/issue/ENG-42',
    )

    // Standalone ThinkingBlock Markdown rendering + crisp bold contrast vs muted prose.
    const turn2 = page.locator('[data-reading-id="a-2"]')
    await turn2.locator('[data-thinking-session] > button').click()
    const thinkingBody = turn2.locator('[data-thinking-body="true"]')
    await thinkingBody.waitFor()
    expect(await thinkingBody.locator('strong').textContent()).toBe(
      'Standalone',
    )
    expect(await thinkingBody.locator('code').textContent()).toBe('inline_code')
    const contrastCheck = await thinkingBody.evaluate((el) => {
      const p = el.querySelector('p')
      const strong = el.querySelector('strong')
      return {
        fontSize: p ? getComputedStyle(p).fontSize : '',
        pColor: p ? getComputedStyle(p).color : '',
        strongColor: strong ? getComputedStyle(strong).color : '',
      }
    })
    expect(contrastCheck.fontSize).toBe('12.5px')
    expect(contrastCheck.pColor).not.toBe(contrastCheck.strongColor)

    // 3. Persistent turn-footer +N -M changed-files pill (visible at rest) -> expand -> jump to Changes drawer.
    const changesPill = turn1.locator('[data-turn-changes-pill="true"]')
    await changesPill.waitFor()
    expect(
      await changesPill.evaluate((el) => Number(getComputedStyle(el).opacity)),
    ).toBe(1)
    expect(await changesPill.textContent()).toContain('+3')
    expect(await changesPill.textContent()).toContain('−2')
    await changesPill.click()
    const changesList = turn1.locator('[data-turn-changes-list="true"]')
    await changesList.waitFor()
    expect(await changesList.textContent()).toContain('app.ts')
    await changesList
      .locator('[data-turn-changes-open-inspector="true"]')
      .click()
    await page.locator('[data-drawer-tab="change"]').waitFor()
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()
    await page
      .locator('[data-drawer-tab="change"]')
      .waitFor({ state: 'hidden' })

    // 4. Hover Annotate pill on rendered chat image -> draw rect + arrow + pen + text -> undo -> Attach to chat.
    const previewWrap = turn1.locator('[data-assistant-image="true"]').first()
    await previewWrap.scrollIntoViewIfNeeded()
    await previewWrap.hover()
    const annotateBtn = previewWrap.locator('[data-image-annotate="true"]')
    await annotateBtn.waitFor()
    await annotateBtn.click()

    const dialog = page.locator('[data-annotate-dialog="true"]')
    await dialog.waitFor()
    const canvas = dialog.locator('[data-annotate-canvas="true"]')
    await canvas.waitFor()
    const box = (await canvas.boundingBox())!
    expect(box.width).toBeGreaterThan(20)
    expect(box.height).toBeGreaterThan(20)

    // Draw rectangle
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6)
    await page.mouse.up()

    // Draw arrow
    await dialog.locator('[data-annotate-tool="arrow"]').click()
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.8)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.3)
    await page.mouse.up()

    // Add text callout
    await dialog.locator('[data-annotate-tool="text"]').click()
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.3)
    const textInput = dialog.locator('[data-annotate-text-input="true"]')
    await textInput.waitFor()
    await textInput.fill('Check alignment')
    await textInput.press('Enter')
    await textInput.waitFor({ state: 'detached' })

    // Undo removes last mark cleanly
    const undoBtn = dialog.locator('[data-annotate-undo="true"]')
    expect(await undoBtn.isDisabled()).toBe(false)
    await undoBtn.click()

    // Verify Light, Dark, and High-Contrast themes render dialog cleanly before attaching.
    for (const theme of ['light', 'dark', 'high-contrast'] as const) {
      await page.evaluate((next) => {
        document.documentElement.dataset.theme = next
      }, theme)
      const bg = await dialog.evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      )
      expect(bg).not.toBe('rgba(0, 0, 0, 0)')
    }
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })

    // Attach annotated PNG straight into active Composer draft and keep focus on Composer.
    await dialog.locator('[data-annotate-attach="true"]').click()
    await dialog.waitFor({ state: 'hidden' })
    const attachedImg = page.locator('[aria-label="Attachments"] img')
    await attachedImg.waitFor()
    expect(await attachedImg.getAttribute('alt')).toBe('annotated-preview.png')
    await page.waitForFunction(
      () => document.activeElement?.tagName === 'TEXTAREA',
    )

    // 5. Also verify Annotate entry point inside the ImageViewer lightbox HUD.
    await previewWrap.locator('button[aria-label="View Preview"]').click()
    const lightboxAnnotate = page.locator('[data-pan-zoom-annotate="true"]')
    await lightboxAnnotate.waitFor()
    await lightboxAnnotate.click()
    await dialog.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  } finally {
    await script.dispose()
  }
}, 30_000)
