import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchHerdrCoreRequest } from '../src/main/herdr/dispatch-core.ts'
import {
  extractAgyBox,
  parseAgyQueuedOn,
} from '../src/main/herdr/native-queue-agy.ts'
import {
  replayClaudeQueue,
  restoreClaudeImagePaths,
  takeClaudeNativeQueue,
} from '../src/main/herdr/native-queue-claude.ts'
import {
  type HerdrQueueClient,
  HerdrQueueService,
} from '../src/main/herdr/queue-service.ts'
import type {
  HerdrAttachCallbacks,
  HerdrAttachHandle,
  HerdrAttachOptions,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTerminalQueueState,
} from '../src/shared/herdr.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

const AGY_RULE = '────────────────────────────────────────────────────────────'

function buildAgyScreen(opts: {
  above: string[]
  queued: string[]
  draft?: string
}): string {
  return [
    ...opts.above,
    ...opts.queued,
    AGY_RULE,
    opts.draft ? `> ${opts.draft}` : '> ',
    AGY_RULE,
    'Press up to edit queued messages',
  ].join('\n')
}

function buildClaudeScreen(draft = ''): string {
  return [
    '● Working…',
    '────────────────────────────────────────',
    draft ? `❯ ${draft}` : '❯ ',
    '────────────────────────────────────────',
  ].join('\n')
}

function makeTerminal(
  address: string,
  engine: 'agy' | 'claude',
  state: 'working' | 'idle' | 'blocked' = 'working',
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    engine,
    title: `${engine} session`,
    argv: [engine],
    cwd: '/repo',
    pid: 5100,
    turn: 2,
    status: {
      state,
      app: engine === 'claude' ? 'claude-code' : 'agy',
    },
    status_ms: 1_700_000_005_000,
    foreground: {
      pid: 5100,
      name: engine,
      argv: [engine],
      cwd: '/repo',
    },
    first_message: { sent: true, started: true, turn: 1 },
    identity: `id-${address}`,
  })
}

describe('Round 1 review regressions: truncation ambiguity, partial popAll, note retry, and wire-text/target alignment', () => {
  test('resolveAgyQueuedText excludes absorbed prompts above box and refuses ambiguous multi-candidate truncations', () => {
    const oldPrompt =
      'Please review the following OLD architecture proposal in detail before merging'
    const newPrompt =
      'Please review the following NEW architecture proposal in detail before merging'

    // 1. Old prompt is already absorbed above box (`> ...`), so only newPrompt remains eligible.
    const absorbedScreen = buildAgyScreen({
      above: [`> ${oldPrompt}`, 'Working...'],
      queued: ['▸ Please review the following...'],
    })
    const resolved = parseAgyQueuedOn(absorbedScreen, [oldPrompt, newPrompt])
    expect(resolved.ok).toBe(true)
    expect(resolved.items[0]).toMatchObject({
      text: newPrompt,
      editable: true,
    })

    // 2. Neither prompt is absorbed above box (ambiguous prefix match) -> refuses to guess old text!
    const ambiguousScreen = buildAgyScreen({
      above: ['> Unrelated first turn', 'Working...'],
      queued: ['▸ Please review the following...'],
    })
    const ambiguous = parseAgyQueuedOn(ambiguousScreen, [oldPrompt, newPrompt])
    expect(ambiguous.ok).toBe(true)
    expect(ambiguous.items[0]).toMatchObject({
      text: 'Please review the following…',
      editable: false,
    })
  })

  test('takeClaudeNativeQueue waits until activeTotal === 0 across partial multi-line popAll flushes', async () => {
    const toJsonl = (rows: unknown[]) =>
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
    const enqueued = [
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't1',
        content: '<hc from="worker">Done slice</hc>',
      },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't2',
        content: 'First human queued prompt',
      },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't3',
        content: 'Second human queued prompt',
      },
    ]
    const partialFlush = toJsonl([
      ...enqueued,
      {
        type: 'queue-operation',
        operation: 'popAll',
        timestamp: 't4',
        content: '<hc from="worker">Done slice</hc>',
      },
      {
        type: 'queue-operation',
        operation: 'popAll',
        timestamp: 't5',
        content: 'First human queued prompt',
      },
    ])
    const fullFlush = toJsonl([
      ...enqueued,
      {
        type: 'queue-operation',
        operation: 'popAll',
        timestamp: 't4',
        content: '<hc from="worker">Done slice</hc>',
      },
      {
        type: 'queue-operation',
        operation: 'popAll',
        timestamp: 't5',
        content: 'First human queued prompt',
      },
      {
        type: 'queue-operation',
        operation: 'popAll',
        timestamp: 't6',
        content: 'Second human queued prompt',
      },
    ])

    let pressedUp = false
    let postUpReads = 0
    let draft = ''

    const taken = await takeClaudeNativeQueue(
      {
        readQueue: async () => {
          if (!pressedUp) return replayClaudeQueue(toJsonl(enqueued))
          postUpReads += 1
          return replayClaudeQueue(postUpReads === 1 ? partialFlush : fullFlush)
        },
        readScreen: async () => buildClaudeScreen(draft),
        sendText: async () => {
          draft = ''
        },
        sendKeys: async (keys) => {
          if (keys[0] === 'up') {
            pressedUp = true
            draft = 'First human queued prompt\nSecond human queued prompt'
          }
        },
        sleep: async () => {},
      },
      [],
    )

    expect(postUpReads).toBeGreaterThanOrEqual(2)
    expect(taken.notes).toEqual(['<hc from="worker">Done slice</hc>'])
    expect(taken.words).toEqual([
      'First human queued prompt',
      'Second human queued prompt',
    ])
  })

  test('failed <hc> note redelivery surfaces warning, retains note for automatic retry, and aligns send wire-text + mixed header Send now', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-native-q-r2-'))
    try {
      const homeDir = join(root, 'home')
      const claudeDir = join(homeDir, '.claude', 'projects', 'demo')
      mkdirSync(claudeDir, { recursive: true })
      const sessionPath = join(claudeDir, 'sess-r2.jsonl')

      const writeJsonl = (rows: unknown[]) =>
        writeFileSync(
          sessionPath,
          `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
        )

      const initialRows = [
        {
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: '10',
          content:
            '<task-notification><summary>Build green</summary></task-notification>',
        },
        {
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: '11',
          content: 'Edit me while blocked races',
        },
      ]
      writeJsonl(initialRows)

      const agyTerm = makeTerminal('t-agy', 'agy', 'working')
      const claudeTerm = makeTerminal('t-claude', 'claude', 'working')
      let claudeDraft = ''
      let blockOnNoteRedelivery = false
      const sendCalls: Array<{ address: string; text: string }> = []
      const keysCalls: Array<{ address: string; keys: string[] }> = []
      let latestQueues: Record<string, HerdrTerminalQueueState> = {}

      const snapshot = (): HerdrSnapshot => ({
        connection: 'connected',
        socketPath: join(root, 'hc.sock'),
        version: '0.1.23',
        coreName: 'default',
        features: ['automatic_input'],
        herdrAppAvailable: false,
        sessionTitles: {},
        machines: [],
        templates: [],
        docs: {},
        terminals: [agyTerm, claudeTerm],
        queues: latestQueues,
      })

      const client: HerdrQueueClient = {
        getSnapshot: snapshot,
        get: async (addr) => {
          if (addr === 't-claude' && blockOnNoteRedelivery) {
            return {
              ...claudeTerm,
              status: { state: 'blocked', app: 'claude-code' },
            }
          }
          return [agyTerm, claudeTerm].find((t) => t.address === addr)!
        },
        send: async (address, text) => {
          sendCalls.push({ address, text })
          return { turn: 2, started: true, status: 'working' }
        },
        keys: async (address, keys) => {
          keysCalls.push({ address, keys })
          if (address === 't-claude' && keys[0] === 'up') {
            writeJsonl([
              ...initialRows,
              {
                type: 'queue-operation',
                operation: 'popAll',
                timestamp: '12',
                content:
                  '<task-notification><summary>Build green</summary></task-notification>',
              },
              {
                type: 'queue-operation',
                operation: 'popAll',
                timestamp: '13',
                content: 'Edit me while blocked races',
              },
            ])
            claudeDraft = 'Edit me while blocked races'
            blockOnNoteRedelivery = true
          }
          return { turn: 2, status: 'working' }
        },
        put: async (_a, name) => ({ path: `/tmp/${name}`, bytes: 4 }),
        attach: async (
          opts: HerdrAttachOptions,
          _cb: HerdrAttachCallbacks,
        ): Promise<HerdrAttachHandle> => ({
          terminal: [agyTerm, claudeTerm].find(
            (t) => t.address === opts.terminal,
          )!,
          automaticInput: true,
          resizeNotifications: false,
          write: (data) => {
            if (opts.terminal === 't-claude' && data.includes('\x15')) {
              claudeDraft = ''
            }
          },
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        setQueues: (q) => {
          latestQueues = q
        },
        readScreen: async (address) => ({
          text:
            address === 't-agy'
              ? buildAgyScreen({
                  above: ['> Start'],
                  queued: ['▸ Leading native item (alt+m to send immediately)'],
                })
              : buildClaudeScreen(claudeDraft),
          complete: true,
          how: 'screen',
          why: null,
        }),
      }

      let clock = 10_000
      const service = new HerdrQueueService({
        client,
        homeDir,
        now: () => clock,
        sleep: async () => {},
        nativePollIntervalMs: 500,
        bindings: {
          getCachedBinding: (address) =>
            address === 't-claude'
              ? {
                  kind: 'file',
                  engine: 'claude',
                  sessionId: 'sess-r2',
                  path: sessionPath,
                  source: 'pid',
                }
              : null,
        },
      })

      try {
        service.observeSnapshot(snapshot())
        await Bun.sleep(30)

        // 1. Failed note redelivery attaches warning and retries once terminal unblocks!
        const taken = await service.takeQueuedMessageAsync({
          terminal: 't-claude',
          id: 'claude-queued-test',
        })
        expect(taken?.text).toBe('Edit me while blocked races')
        expect(taken?.warning).toBeTruthy()
        expect(sendCalls).toHaveLength(0)

        blockOnNoteRedelivery = false
        claudeTerm.status = { state: 'working', app: 'claude-code' }
        clock += 1_000
        service.observeSnapshot(snapshot())
        await Bun.sleep(30)
        expect(sendCalls).toContainEqual({
          address: 't-claude',
          text: '<task-notification><summary>Build green</summary></task-notification>',
        })

        // 2. `dispatchHerdrCoreRequest` (`send`) records expanded closeMention wire text in AskedRingBuffer!
        clock += 1_000
        await dispatchHerdrCoreRequest(
          client as never,
          {
            markSeen: async () => {},
            markUnread: async () => {},
            setPinned: async () => agyTerm,
          } as never,
          {} as never,
          { id: 1 } as never,
          {
            method: 'send',
            terminal: 't-claude',
            text: 'Check @README.md\n/tmp/herdr-core/files/t-claude/shot.png',
          },
          undefined,
          {
            queueService: service,
          },
        )
        writeJsonl([
          {
            type: 'queue-operation',
            operation: 'enqueue',
            timestamp: '20',
            content: 'Check @README.md \n[Image #1]',
          },
        ])
        clock += 6_000
        service.observeSnapshot(snapshot())
        await Bun.sleep(30)
        const claudeItems = latestQueues['t-claude']?.items ?? []
        expect(
          restoreClaudeImagePaths(['[Image #1]'], ['/tmp/shot.png']).ok,
        ).toBe(true)
        expect(claudeItems[0]?.editable).toBe(true)

        // 3. Mixed `[native-1, hq-1]` with `id: undefined`: dispatches `native-1` while working, and `hq-1` when idle!
        service.enqueueMessage({ terminal: 't-agy', text: 'Paused app item' })
        service.pauseOnInterrupt('t-agy')
        expect(
          latestQueues['t-agy']?.items.map((i) => i.native === true),
        ).toEqual([true, false])

        const whileWorking = await service.sendQueuedNow({ terminal: 't-agy' })
        expect(whileWorking.steered).toBe(true)
        expect(keysCalls).toContainEqual({ address: 't-agy', keys: ['alt+m'] })

        agyTerm.status = { state: 'idle', app: 'agy' }
        const whileIdle = await service.sendQueuedNow({ terminal: 't-agy' })
        expect(whileIdle.dispatched).toBe(true)
        expect(whileIdle.item?.text).toBe('Paused app item')
      } finally {
        service.dispose()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P3-4: findAgyBoxEdges skips non-icon footer/background panels instead of misreading them as the input box', () => {
    const screenWithPlainFooterPanel = [
      '▸ follow up check (alt+m to send immediately)',
      '────────────────────────────────────────',
      '> draft text inside real box',
      '────────────────────────────────────────',
      'Background task: compiling assets',
      'Elapsed 00:14 · press tab to inspect',
      '────────────────────────────────────────',
      'Press up to edit queued messages',
    ].join('\n')

    const parsed = parseAgyQueuedOn(screenWithPlainFooterPanel, [
      'follow up check',
    ])
    expect(parsed.ok).toBe(true)
    expect(parsed.items).toHaveLength(1)
    expect(parsed.items[0]?.text).toBe('follow up check')

    const extracted = extractAgyBox(screenWithPlainFooterPanel)
    expect(extracted.ok).toBe(true)
    expect(extracted.box).toEqual(['draft text inside real box'])
  })
})
