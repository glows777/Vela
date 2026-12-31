import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  HerdrQueuedItemSummary,
  HerdrTakenQueuedItem,
  HerdrTerminalQueueState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'
import {
  makeLocalSpaceDocs,
  makeSnapshot,
  makeTerminal,
  makeTranscriptState,
} from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

declare global {
  interface Window {
    __herdrNativeQueueUiTest?: {
      sendQueuedNowCalls: Array<{ terminal: string; id?: string }>
      takeQueuedCalls: Array<{ terminal: string; id: string }>
      setQueueState: (
        address: string,
        state: HerdrTerminalQueueState | null,
      ) => void
      setNextTakenItem: (item: HerdrTakenQueuedItem | null) => void
      setNextChosenFiles: (
        files: Array<{
          id: string
          name: string
          mimeType?: string
          size: number
          isImage: boolean
          dataBase64: string
        }> | null,
      ) => void
    }
  }
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

async function installNativeQueueUiFixture() {
  const now = Date.UTC(2026, 11, 29, 10, 0, 0)
  const agyTerminal = makeTerminal('t-agy', {
    engine: 'agy',
    title: 'Agy Native Queue',
    labels: { 'herdr.space': 'sp-vela' },
    argv: ['agy'],
    cwd: '/fixture/vela',
    created_ms: now - 60_000,
    pid: 3101,
    status: { state: 'working', app: 'agy', msg: 'Running tests' },
    status_ms: now - 2_000,
    foreground: {
      pid: 3101,
      name: 'agy',
      argv: ['agy'],
      cwd: '/fixture/vela',
    },
    first_message: { sent: true, started: true, turn: 1 },
  })

  const initialQueues: Record<string, HerdrTerminalQueueState> = {
    't-agy': {
      paused: false,
      items: [
        {
          id: 'agy-queued-0-abc123',
          text: 'Recalled native TUI prompt',
          createdAt: now - 1_500,
          attachments: [{ name: 'recalled.png', isImage: true, size: 68 }],
          native: true,
          editable: true,
          canSendNow: true,
        },
      ],
    },
  }

  const initialHerdr = makeSnapshot([agyTerminal], {
    socketPath: '/tmp/herdr-native-queue-ui.sock',
    version: '0.1.23',
    coreName: 'default',
    docs: makeLocalSpaceDocs(['t-agy'], {
      spaceName: 'vela',
      folder: '/fixture/vela',
      tabName: '1',
    }),
    queues: initialQueues,
  })

  return installHerdrUiBridge(
    page,
    {
      settings: initialSettings,
      snapshot: initialHerdr,
      defaultBypassPermissions: true,
      withDefaultWorkspaceInspector: true,
      transcripts: {
        't-agy': makeTranscriptState('t-agy', {
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 'sess-agy-native',
            source: 'pid',
          },
          messages: [
            {
              id: 'u1',
              sessionId: 'sess-agy-native',
              role: 'user',
              text: 'Run full test suite',
              createdAt: '2026-12-29T09:59:00.000Z',
            },
          ],
        }),
      },
    },
    ({ pngBase64 }: { pngBase64: string }) => {
      const tb = window.__velaTestBridge!
      const sendQueuedNowCalls: Array<{ terminal: string; id?: string }> = []
      const takeQueuedCalls: Array<{ terminal: string; id: string }> = []
      let nextChosenFiles: Array<{
        id: string
        name: string
        mimeType?: string
        size: number
        isImage: boolean
        dataBase64: string
      }> | null = null
      let nextTakenItem: HerdrTakenQueuedItem | null = {
        id: 'agy-queued-0-abc123',
        text: 'Recalled native TUI prompt',
        createdAt: Date.now(),
        attachments: [
          {
            name: 'recalled.png',
            mimeType: 'image/png',
            isImage: true,
            size: 68,
            dataBase64: pngBase64,
          },
        ],
      }

      window.__herdrNativeQueueUiTest = {
        sendQueuedNowCalls,
        takeQueuedCalls,
        setQueueState(address, state) {
          const cur = tb.getSnapshot()
          const nextQueues = { ...(cur.queues ?? {}) }
          if (!state || state.items.length === 0) {
            delete nextQueues[address]
          } else {
            nextQueues[address] = structuredClone(state)
          }
          tb.emitSnapshot({
            ...cur,
            queues: Object.keys(nextQueues).length > 0 ? nextQueues : undefined,
          })
        },
        setNextTakenItem(item) {
          nextTakenItem = item ? structuredClone(item) : null
        },
        setNextChosenFiles(files) {
          nextChosenFiles = files
        },
      }

      tb.patchHerdr({
        enqueueMessage: async (input: {
          text: string
        }): Promise<HerdrQueuedItemSummary> => ({
          id: 'hq-1',
          text: input.text,
          createdAt: Date.now(),
          attachments: [],
        }),
        steerMessage: async () => ({
          dispatched: true,
          steered: true,
          engine: 'agy',
          uploadedPaths: [],
        }),
        sendQueuedNow: async (input: { terminal: string; id?: string }) => {
          sendQueuedNowCalls.push(structuredClone(input))
          window.__herdrNativeQueueUiTest?.setQueueState(input.terminal, null)
          return {
            dispatched: true,
            steered: true,
            uploadedPaths: [],
          }
        },
        takeQueuedMessage: async (input: { terminal: string; id: string }) => {
          takeQueuedCalls.push(structuredClone(input))
          window.__herdrNativeQueueUiTest?.setQueueState(input.terminal, null)
          return nextTakenItem ? structuredClone(nextTakenItem) : null
        },
        removeQueuedMessage: async () => true,
      })

      tb.patchBridge({
        chooseFiles: async () => nextChosenFiles ?? [],
      })
    },
    { pngBase64: TINY_PNG_BASE64 },
  )
}

test('HerdrQueueDock native TUI items: clean Send now without duplicate optimistic bubble, disabled tooltips on CLI draft/truncation, and Edit prepends text + attachments ahead of Composer draft', async () => {
  const handle = await installNativeQueueUiFixture()
  try {
    await page.setViewportSize({ width: 1200, height: 780 })
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: /Agy Native Queue/ }).click()

    const composer = page.getByRole('textbox', {
      name: 'Message Agy Native Queue',
      exact: true,
    })
    await composer.waitFor()

    const dock = page.locator('[data-herdr-queue-dock="true"]')
    await dock.waitFor()
    await dock.getByText('Queued · 1', { exact: true }).waitFor()

    const nativeRow = dock.locator(
      '[data-herdr-queue-item="agy-queued-0-abc123"][data-queue-native="true"]',
    )
    await nativeRow.waitFor()

    // 1. Native-only queue hides per-row Remove and header Clear, and shows "Send now" (never "Steer").
    expect(
      await nativeRow.locator('[data-queue-action="remove"]').count(),
    ).toBe(0)
    expect(await dock.locator('[data-queue-action="clear"]').count()).toBe(0)
    const sendNowBtn = nativeRow.locator('[data-queue-action="send-now"]')
    expect(await sendNowBtn.textContent()).toBe('Send now')

    // 2. Clicking "Send now" on a native item dispatches sendQueuedNow WITHOUT adding a phantom optimistic bubble.
    await sendNowBtn.click()
    await page.waitForFunction(
      () =>
        (window.__herdrNativeQueueUiTest?.sendQueuedNowCalls.length ?? 0) === 1,
    )
    expect(await page.locator('[data-optimistic="true"]').count()).toBe(0)
    expect(
      await page.evaluate(
        () => window.__herdrNativeQueueUiTest?.sendQueuedNowCalls[0],
      ),
    ).toEqual({
      terminal: 't-agy',
      id: 'agy-queued-0-abc123',
    })

    // 3. Disabled states: unfinished CLI draft disables Send now; truncated/unmatched image disables Edit & Alt+ArrowUp.
    await page.evaluate(() => {
      window.__herdrNativeQueueUiTest?.setQueueState('t-agy', {
        paused: false,
        items: [
          {
            id: 'agy-queued-0-locked',
            text: 'Truncated item…',
            createdAt: Date.now(),
            attachments: [],
            native: true,
            editable: false,
            canSendNow: false,
          },
        ],
      })
    })
    const lockedRow = dock.locator(
      '[data-herdr-queue-item="agy-queued-0-locked"]',
    )
    await lockedRow.waitFor()
    const lockedSend = lockedRow.locator('[data-queue-action="send-now"]')
    const lockedEdit = lockedRow.locator('[data-queue-action="edit"]')
    expect(await lockedSend.isDisabled()).toBe(true)
    expect(await lockedEdit.isDisabled()).toBe(true)
    expect(await lockedSend.getAttribute('title')).toBe(
      'Clear the terminal draft before sending immediately',
    )
    expect(await lockedEdit.getAttribute('title')).toBe(
      'Waiting message cannot be edited whole from the terminal',
    )

    // Alt+ArrowUp when composer is empty must NOT fire takeQueuedMessage for an uneditable native item.
    await composer.focus()
    await composer.press('Alt+ArrowUp')
    expect(
      await page.evaluate(
        () => window.__herdrNativeQueueUiTest?.takeQueuedCalls.length ?? 0,
      ),
    ).toBe(0)

    // 4. Edit on an editable native item prepends both recalled text AND recalled attachment AHEAD of current draft + attachment!
    await page.evaluate((b64) => {
      window.__herdrNativeQueueUiTest?.setNextChosenFiles([
        {
          id: 'existing-att',
          name: 'existing-draft.png',
          mimeType: 'image/png',
          size: 68,
          isImage: true,
          dataBase64: b64,
        },
      ])
      window.__herdrNativeQueueUiTest?.setQueueState('t-agy', {
        paused: false,
        items: [
          {
            id: 'agy-queued-0-abc123',
            text: 'Recalled native TUI prompt',
            createdAt: Date.now(),
            attachments: [{ name: 'recalled.png', isImage: true, size: 68 }],
            native: true,
            editable: true,
            canSendNow: true,
          },
        ],
      })
    }, TINY_PNG_BASE64)

    await page.getByRole('button', { name: 'Attach image or file' }).click()
    await page.getByText('existing-draft.png', { exact: true }).waitFor()
    await composer.fill('My unfinished composer draft')

    await dock
      .locator(
        '[data-herdr-queue-item="agy-queued-0-abc123"] [data-queue-action="edit"]',
      )
      .click()

    await page.waitForFunction(
      () =>
        (window.__herdrNativeQueueUiTest?.takeQueuedCalls.length ?? 0) === 1,
    )
    await page.waitForFunction((expected) => {
      const el = document.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message Agy Native Queue"]',
      )
      return el?.value === expected
    }, 'Recalled native TUI prompt\nMy unfinished composer draft')
    expect(await composer.inputValue()).toBe(
      'Recalled native TUI prompt\nMy unfinished composer draft',
    )

    // Verify attachment order: `recalled.png` appears ahead of `existing-draft.png` in the composer!
    const bodyOrder = await page.evaluate(() => {
      const text = document.body.innerText
      return {
        recalledIdx: text.indexOf('recalled.png'),
        existingIdx: text.indexOf('existing-draft.png'),
      }
    })
    expect(bodyOrder.recalledIdx).toBeGreaterThanOrEqual(0)
    expect(bodyOrder.existingIdx).toBeGreaterThan(bodyOrder.recalledIdx)
  } finally {
    await handle.dispose()
  }
})
