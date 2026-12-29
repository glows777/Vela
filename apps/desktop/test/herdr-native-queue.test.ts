import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agyBoxHolds,
  countAgyTakenIn,
  extractAgyBox,
  HerdrNativeQueueError,
  PLAIN_MARK,
  parseAgyQueuedOn,
  takeAgyNativeQueue,
} from '../src/main/herdr/native-queue-agy.ts'
import {
  enrichClaudeWaitingQueue,
  isHumanClaudeQueueContent,
  readBoundClaudeSessionQueue,
  replayClaudeQueue,
  restoreClaudeImagePaths,
  takeClaudeNativeQueue,
} from '../src/main/herdr/native-queue-claude.ts'
import {
  AskedRingBuffer,
  PromptGate,
  restoreUploadedAttachmentsFromMessages,
} from '../src/main/herdr/native-queue-state.ts'
import { CLAUDE_STEER_CSI } from '../src/main/herdr/queue-dispatch.ts'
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

const AGY_RULE = '────────────────────────────────────────────────────────────'
const BINARY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8, 0xfe, 0x00,
])

function buildAgyScreen(opts: {
  above?: string[]
  queued?: string[]
  draftLines?: string[]
  bottomPanel?: string[]
  footer?: string
}): string {
  const lines: string[] = [...(opts.above ?? ['> Initial task', 'Working...'])]
  for (const row of opts.queued ?? []) {
    lines.push(row)
  }
  lines.push(AGY_RULE)
  const draft = opts.draftLines ?? ['']
  lines.push(`> ${draft[0] ?? ''}`.trimEnd())
  for (const extra of draft.slice(1)) {
    lines.push(`  ${extra}`)
  }
  lines.push(AGY_RULE)
  if (opts.bottomPanel && opts.bottomPanel.length > 0) {
    lines.push(...opts.bottomPanel)
    lines.push(AGY_RULE)
  }
  lines.push(
    opts.footer ??
      ((opts.queued?.length ?? 0) > 0
        ? 'Press up to edit queued messages'
        : '? for shortcuts'),
  )
  return lines.join('\n')
}

function buildClaudeScreen(draft = ''): string {
  return [
    '● Running bash sleep 25…',
    '────────────────────────────────────────',
    draft ? `❯ ${draft}` : '❯ ',
    '────────────────────────────────────────',
    '  ⏵⏵ bypass permissions on',
  ].join('\n')
}

function makeTerminal(
  address: string,
  engine: 'agy' | 'claude',
  state: 'working' | 'idle' | 'blocked' = 'working',
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine,
    name: null,
    title: `${engine} session`,
    labels: {},
    argv: [engine],
    cwd: '/repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 4200,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: {
      state,
      app: engine === 'claude' ? 'claude-code' : 'agy',
    },
    status_ms: 1_700_000_005_000,
    records: {},
    foreground: {
      pid: 4200,
      name: engine,
      argv: [engine],
      cwd: '/repo',
    },
    first_message: { sent: true, started: true, turn: 1 },
    template: null,
    identity: `id-${address}`,
  }
}

describe('Native TUI Waiting Queue: Antigravity (agy 1.6.4)', () => {
  test('parses queued rows above input box, skips bottom background/subagent rows, restores truncated asked text, and suppresses sendKeys when CLI draft is non-empty', () => {
    const fullFirst =
      'Verify every edge case in native-queue-agy and ensure Esc is never sent to PTY'
    const truncatedFirst =
      'Verify every edge case in native-queue-agy and ensure...'
    const screen = buildAgyScreen({
      above: ['> Start audit', '▸ Thought for 6s'],
      queued: [
        `▸ ${truncatedFirst}`,
        '▸ Also check iOS queue bar (alt+m to send immediately)',
      ],
      draftLines: [''],
      bottomPanel: [
        '● [0:18] bun scripts/test.ts unit',
        '◉ verifier-b reviewing diff',
        '↓ 1 more',
      ],
    })

    const parsed = parseAgyQueuedOn(screen, [`${PLAIN_MARK}${fullFirst}`])
    expect(parsed.ok).toBe(true)
    expect(parsed.items).toHaveLength(2)
    expect(parsed.items[0]).toMatchObject({
      text: fullFirst,
      editable: true,
    })
    expect(parsed.items[0]?.sendKeys).toBeUndefined()
    expect(parsed.items[1]).toMatchObject({
      text: 'Also check iOS queue bar',
      editable: true,
      sendKeys: ['alt+m'],
    })

    // Non-empty draft inside agy's input box MUST suppress sendKeys so alt+m never fires unfinished draft.
    const withDraft = buildAgyScreen({
      queued: ['▸ Queued item (alt+m to send immediately)'],
      draftLines: ['unfinished local typing'],
    })
    const parsedWithDraft = parseAgyQueuedOn(withDraft, [])
    expect(parsedWithDraft.ok).toBe(true)
    expect(parsedWithDraft.items[0]?.sendKeys).toBeUndefined()
  })

  test('marks agy queue uneditable on unmatched truncation, Sending to agent... (⎿), or <hc> notes, and reports ok=false when modal covers box', () => {
    const truncatedUnknown = parseAgyQueuedOn(
      buildAgyScreen({
        queued: ['▸ Something typed in another terminal...'],
      }),
      [],
    )
    expect(truncatedUnknown.ok).toBe(true)
    expect(truncatedUnknown.items[0]?.text).toBe(
      'Something typed in another terminal…',
    )
    expect(truncatedUnknown.items[0]?.editable).toBe(false)

    const sendingInFlight = parseAgyQueuedOn(
      buildAgyScreen({
        queued: ['▸ Follow up prompt', '⎿  Sending to agent...'],
      }),
      [],
    )
    expect(sendingInFlight.ok).toBe(true)
    expect(sendingInFlight.items).toHaveLength(1)
    expect(sendingInFlight.items[0]?.editable).toBe(false)

    const withHcNote = parseAgyQueuedOn(
      buildAgyScreen({
        queued: [
          '▸ <hc from="worker">Slice done</hc>',
          '▸ Human message after hc note',
        ],
      }),
      [],
    )
    expect(withHcNote.ok).toBe(true)
    expect(withHcNote.items).toHaveLength(1)
    expect(withHcNote.items[0]?.text).toBe('Human message after hc note')
    expect(withHcNote.items[0]?.editable).toBe(false)

    // Subagent approval bar hides input box -> ok: false (unknown, preserve cached seen while working).
    const covered = [
      'Subagent requests file write',
      '┃ ctrl+k approve · alt+j manage',
      AGY_RULE,
    ].join('\n')
    expect(parseAgyQueuedOn(covered, [])).toEqual({ items: [], ok: false })
  })

  test('takeAgyNativeQueue clears CLI draft with Ctrl+U/Ctrl+K (never Esc), presses up, withdraws items, clears recalled box, and detects races', async () => {
    const sentTexts: string[] = []
    const sentKeys: string[][] = []
    let phase: 'initial_draft' | 'draft_cleared' | 'recalled' | 'clean' =
      'initial_draft'

    const screens = () => {
      switch (phase) {
        case 'initial_draft':
          return buildAgyScreen({
            above: ['> Run long build'],
            queued: ['▸ First recalled line', '▸ Second recalled line'],
            draftLines: ['stray cli draft'],
          })
        case 'draft_cleared':
          return buildAgyScreen({
            above: ['> Run long build'],
            queued: ['▸ First recalled line', '▸ Second recalled line'],
            draftLines: [''],
          })
        case 'recalled':
          return buildAgyScreen({
            above: ['> Run long build'],
            queued: [],
            draftLines: ['First recalled line', 'Second recalled line'],
            footer: '? for shortcuts',
          })
        case 'clean':
          return buildAgyScreen({
            above: ['> Run long build'],
            queued: [],
            draftLines: [''],
            footer: '? for shortcuts',
          })
      }
    }

    const restored = await takeAgyNativeQueue(
      {
        readScreen: async () => screens(),
        sendText: async (text) => {
          sentTexts.push(text)
          if (phase === 'initial_draft') phase = 'draft_cleared'
          else if (phase === 'recalled') phase = 'clean'
        },
        sendKeys: async (keys) => {
          sentKeys.push(keys)
          if (keys[0] === 'up') phase = 'recalled'
        },
        sleep: async () => {},
      },
      [],
    )

    expect(restored).toEqual(['First recalled line', 'Second recalled line'])
    expect(sentKeys).toEqual([['up']])
    expect(sentTexts.length).toBe(2)
    for (const payload of sentTexts) {
      expect(payload.includes('\x1b')).toBe(false)
      expect(payload.includes('\x15')).toBe(true)
      expect(payload.includes('\x0b')).toBe(true)
    }

    // Overflow `↑ 2 more lines` matching & countAgyTakenIn absorption race detection:
    expect(
      agyBoxHolds(
        ['↑ 2 more lines', 'line three'],
        'line one\nline two\nline three',
      ),
    ).toBe(true)
    expect(
      countAgyTakenIn(
        ['> Run long build', '> First recalled line'],
        'First recalled line',
      ),
    ).toEqual({ count: 1, last: true })

    // Race: agent absorbs queued message into chat right as `up` is pressed -> throws queue_empty!
    let racePhase: 'queued' | 'absorbed' | 'cleared' = 'queued'
    await expect(
      takeAgyNativeQueue(
        {
          readScreen: async () => {
            if (racePhase === 'queued') {
              return buildAgyScreen({
                above: ['> Initial prompt'],
                queued: ['▸ Absorbed right now'],
              })
            }
            return buildAgyScreen({
              above: ['> Initial prompt', '> Absorbed right now'],
              queued: [],
              draftLines: racePhase === 'absorbed' ? ['stray'] : [''],
              footer: '? for shortcuts',
            })
          },
          sendText: async () => {
            if (racePhase === 'absorbed') racePhase = 'cleared'
          },
          sendKeys: async () => {
            racePhase = 'absorbed'
          },
          sleep: async () => {},
        },
        [],
      ),
    ).rejects.toMatchObject({ code: 'queue_empty' })

    expect(extractAgyBox(screens()).ok).toBe(true)
  })
})

describe('Native TUI Waiting Queue: Claude Code (claude 2.1.358)', () => {
  test('replays queue-operation records, separates non-human <hc>/<task-notification> notes, and restores [Image #N] paths', () => {
    expect(isHumanClaudeQueueContent('Check auth flow')).toBe(true)
    expect(isHumanClaudeQueueContent('<hc from="sub">done</hc>')).toBe(false)
    expect(
      isHumanClaudeQueueContent(
        '<task-notification><summary>Done</summary></task-notification>',
      ),
    ).toBe(false)
    expect(
      isHumanClaudeQueueContent('[Request interrupted by user for tool use]'),
    ).toBe(false)

    const toJsonl = (rows: unknown[]) =>
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`

    const jsonl = toJsonl([
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't1',
        content: 'Dequeue me first',
      },
      {
        type: 'queue-operation',
        operation: 'dequeue',
        timestamp: 't2',
      },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't3',
        content: '<hc from="helper">Background report</hc>',
      },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't4',
        content: 'Inspect screenshot\n[Image #1]',
      },
    ])

    const replayed = replayClaudeQueue(jsonl, { requireTrailingNewline: true })
    expect(replayed.waiting).toHaveLength(1)
    expect(replayed.waiting[0]?.text).toBe('Inspect screenshot\n[Image #1]')

    const asked = ['Inspect screenshot\n/tmp/herdr-core/files/t1/ui.png']
    const enriched = enrichClaudeWaitingQueue(replayed.waiting, asked)
    expect(enriched[0]?.editable).toBe(true)
    expect(enriched[0]?.text).toBe(
      'Inspect screenshot\n/tmp/herdr-core/files/t1/ui.png',
    )

    // Unknown terminal-pasted image cannot be restored -> editable: false
    const unmatched = enrichClaudeWaitingQueue(replayed.waiting, [])
    expect(unmatched[0]?.editable).toBe(false)
    expect(restoreClaudeImagePaths(['[Image #1]'], []).ok).toBe(false)
  })

  test('takeClaudeNativeQueue withdraws popAll items, clears CLI box without Esc, separates non-human notes, and blocks unknown terminal images', async () => {
    const toJsonl = (rows: unknown[]) =>
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
    const preRows = [
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't1',
        content: '<hc from="helper">Keep me running</hc>',
      },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: 't2',
        content: 'Fix race condition\n[Image #1]',
      },
    ]
    const prePop = toJsonl(preRows)
    const postPop = toJsonl([
      ...preRows,
      {
        type: 'queue-operation',
        operation: 'popAll',
        timestamp: 't3',
        content: '<hc from="helper">Keep me running</hc>',
      },
      {
        type: 'queue-operation',
        operation: 'popAll',
        timestamp: 't4',
        content: 'Fix race condition\n[Image #1]',
      },
    ])

    let popped = false
    let draft = 'half typed'
    const sentTexts: string[] = []
    const sentKeys: string[][] = []

    const asked = ['Fix race condition\n/tmp/herdr-core/files/t9/bug.png']
    const result = await takeClaudeNativeQueue(
      {
        readQueue: async () => replayClaudeQueue(popped ? postPop : prePop),
        readScreen: async () => buildClaudeScreen(draft),
        sendText: async (text) => {
          sentTexts.push(text)
          draft = ''
        },
        sendKeys: async (keys) => {
          sentKeys.push(keys)
          if (keys[0] === 'up') {
            popped = true
            draft = 'Fix race condition [Image #1]'
          }
        },
        sleep: async () => {},
      },
      asked,
    )

    expect(sentKeys).toEqual([['up']])
    expect(sentTexts.every((t) => !t.includes('\x1b'))).toBe(true)
    expect(result.words).toEqual([
      'Fix race condition\n/tmp/herdr-core/files/t9/bug.png',
    ])
    expect(result.notes).toEqual(['<hc from="helper">Keep me running</hc>'])

    // Unknown terminal-pasted image rejects with queue_image before pressing up.
    await expect(
      takeClaudeNativeQueue(
        {
          readQueue: async () => replayClaudeQueue(prePop),
          readScreen: async () => buildClaudeScreen(''),
          sendText: async () => {},
          sendKeys: async () => {
            throw new Error('must not press up when image would be lost')
          },
          sleep: async () => {},
        },
        [],
      ),
    ).rejects.toBeInstanceOf(HerdrNativeQueueError)
  })
})

describe('PromptGate, Attachment Byte Restoration & Unified HerdrQueueService', () => {
  test('PromptGate serializes send and take on the same terminal while allowing other terminals concurrently', async () => {
    const gate = new PromptGate()
    const releaseSendA = await gate.acquireSend('pane-a')
    expect(gate.tryTake('pane-a')).toBeNull()

    // Independent pane acquires take immediately while pane-a is sending.
    const releaseTakeB = gate.tryTake('pane-b')
    expect(releaseTakeB).not.toBeNull()
    releaseTakeB?.()

    let takeAAcquired = false
    const takeAPromise = gate
      .acquireTake('pane-a', {
        waitMs: 500,
        stepMs: 10,
      })
      .then((done) => {
        takeAAcquired = true
        return done
      })

    await Bun.sleep(25)
    expect(takeAAcquired).toBe(false)
    releaseSendA()

    const releaseTakeA = await takeAPromise
    expect(takeAAcquired).toBe(true)
    releaseTakeA()
    expect(gate.activePaneCount).toBe(0)

    const ring = new AskedRingBuffer()
    for (let i = 0; i < 20; i++) {
      ring.record('pane-a', `msg-${i}`, 1_000 + i)
    }
    expect(ring.list('pane-a', 1_050)).toHaveLength(16)
    expect(ring.list('pane-a', 1_050)[0]).toBe('msg-4')
    expect(ring.list('pane-a', 1_050 + 3 * 3600_000)).toEqual([])
  })

  test('HerdrQueueService merges [...nativeItems, ...appItems], steers native items, and restores Claude text + binary attachments + re-sends <hc> notes on takeQueuedMessageAsync', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-native-q-'))
    try {
      const homeDir = join(root, 'home')
      const stateHome = join(root, 'state')
      const claudeProjDir = join(homeDir, '.claude', 'projects', 'demo')
      const filesDir = join(stateHome, 'herdr-core', 'files', 't-claude')
      mkdirSync(claudeProjDir, { recursive: true })
      mkdirSync(filesDir, { recursive: true })

      const sessionPath = join(claudeProjDir, 'sess-1.jsonl')
      const imgPath = join(filesDir, 'diagram.png')
      writeFileSync(imgPath, BINARY_PNG)

      const writeJsonl = (records: unknown[]) => {
        writeFileSync(
          sessionPath,
          `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
        )
      }

      writeJsonl([
        {
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: '100',
          content: '<hc from="peer">Subtask update</hc>',
        },
        {
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: '101',
          content: 'Review architecture\n[Image #1]',
        },
      ])

      const agyTerm = makeTerminal('t-agy', 'agy', 'working')
      const claudeTerm = makeTerminal('t-claude', 'claude', 'working')
      let agyDraft = ''
      let claudeDraft = ''
      let agyQueued = ['▸ Native agy follow-up (alt+m to send immediately)']
      const keysCalls: Array<{ address: string; keys: string[] }> = []
      const sendCalls: Array<{ address: string; text: string }> = []
      const rawWrites: Array<{ address: string; data: string }> = []
      let latestQueues: Record<string, HerdrTerminalQueueState> = {}

      const snapshot = (): HerdrSnapshot => ({
        connection: 'connected',
        socketPath: join(stateHome, 'herdr-core', 'default.sock'),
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
        get: async (addr) =>
          [agyTerm, claudeTerm].find((t) => t.address === addr)!,
        send: async (address, text) => {
          sendCalls.push({ address, text })
          return { turn: 2, started: false, status: 'working' }
        },
        keys: async (address, keys) => {
          keysCalls.push({ address, keys })
          if (address === 't-claude' && keys[0] === 'up') {
            writeJsonl([
              {
                type: 'queue-operation',
                operation: 'enqueue',
                timestamp: '100',
                content: '<hc from="peer">Subtask update</hc>',
              },
              {
                type: 'queue-operation',
                operation: 'enqueue',
                timestamp: '101',
                content: 'Review architecture\n[Image #1]',
              },
              {
                type: 'queue-operation',
                operation: 'popAll',
                timestamp: '102',
                content: '<hc from="peer">Subtask update</hc>',
              },
              {
                type: 'queue-operation',
                operation: 'popAll',
                timestamp: '103',
                content: 'Review architecture\n[Image #1]',
              },
            ])
            claudeDraft = 'Review architecture [Image #1]'
          }
          return { turn: 2, status: 'working' }
        },
        put: async (_address, name) => ({ path: `/tmp/${name}`, bytes: 12 }),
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
            rawWrites.push({ address: opts.terminal, data })
            if (opts.terminal === 't-claude' && data.includes('\x15')) {
              claudeDraft = ''
            }
          },
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        setQueues: (queues) => {
          latestQueues = queues
        },
        readScreen: async (address) => ({
          text:
            address === 't-agy'
              ? buildAgyScreen({
                  queued: agyQueued,
                  draftLines: [agyDraft],
                })
              : buildClaudeScreen(claudeDraft),
          complete: true,
          how: 'screen',
          why: null,
        }),
      }

      const bindingResult = await readBoundClaudeSessionQueue({
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-1',
          path: sessionPath,
          source: 'pid',
        },
        machine: null,
        homeDir,
      })
      expect(bindingResult?.waiting).toHaveLength(1)

      let clock = 10_000
      const service = new HerdrQueueService({
        client,
        homeDir,
        env: { XDG_STATE_HOME: stateHome },
        now: () => clock,
        sleep: async () => {},
        nativePollIntervalMs: 500,
        bindings: {
          getCachedBinding: (address) =>
            address === 't-claude'
              ? {
                  kind: 'file',
                  engine: 'claude',
                  sessionId: 'sess-1',
                  path: sessionPath,
                  source: 'pid',
                }
              : null,
        },
      })

      try {
        service.recordPrompted('t-claude', `Review architecture\n${imgPath}`)
        service.enqueueMessage({
          terminal: 't-agy',
          text: 'App-layer follow-up',
        })

        service.observeSnapshot(snapshot())
        await Bun.sleep(40)

        // Merged order: native items sit ahead of app-layer items!
        const agyItems = latestQueues['t-agy']?.items ?? []
        expect(agyItems).toHaveLength(2)
        expect(agyItems[0]).toMatchObject({
          text: 'Native agy follow-up',
          native: true,
          editable: true,
          canSendNow: true,
        })
        expect(agyItems[1]).toMatchObject({
          text: 'App-layer follow-up',
        })

        // Agy Send now dispatches ['alt+m'] when CLI draft is empty, and rejects with cli_draft when non-empty.
        const sentAgy = await service.sendQueuedNow({
          terminal: 't-agy',
          id: agyItems[0]!.id,
        })
        expect(sentAgy.dispatched).toBe(true)
        expect(keysCalls).toContainEqual({
          address: 't-agy',
          keys: ['alt+m'],
        })

        agyDraft = 'typing in terminal'
        await expect(
          service.sendQueuedNow({
            terminal: 't-agy',
            id: agyItems[0]!.id,
          }),
        ).rejects.toMatchObject({ code: 'cli_draft' })
        agyDraft = ''
        agyQueued = []

        // Claude native item surfaces image attachment metadata + Send now writes CLAUDE_STEER_CSI.
        const claudeItems = latestQueues['t-claude']?.items ?? []
        expect(claudeItems).toHaveLength(1)
        expect(claudeItems[0]).toMatchObject({
          text: 'Review architecture',
          native: true,
          editable: true,
          canSendNow: true,
          attachments: [{ name: 'diagram.png', isImage: true }],
        })

        const steeredClaude = await service.sendQueuedNow({
          terminal: 't-claude',
          id: claudeItems[0]!.id,
        })
        expect(steeredClaude.steered).toBe(true)
        expect(rawWrites).toContainEqual({
          address: 't-claude',
          data: CLAUDE_STEER_CSI,
        })

        // Claude Edit (`takeQueuedMessageAsync`) withdraws item, restores binary PNG losslessly, and re-sends <hc> note!
        clock += 1_000
        const taken = await service.takeQueuedMessageAsync({
          terminal: 't-claude',
          id: claudeItems[0]!.id,
        })
        expect(taken).not.toBeNull()
        expect(taken?.text).toBe('Review architecture')
        expect(taken?.attachments).toHaveLength(1)
        expect(taken?.attachments[0]?.name).toBe('diagram.png')
        expect(
          Buffer.from(taken!.attachments[0]!.dataBase64, 'base64').equals(
            BINARY_PNG,
          ),
        ).toBe(true)
        expect(sendCalls).toContainEqual({
          address: 't-claude',
          text: '<hc from="peer">Subtask update</hc>',
        })

        // Direct attachment helper preserves non-herdr file paths inline.
        const fallback = await restoreUploadedAttachmentsFromMessages({
          messages: ['Keep plain text\n/outside/path/note.png'],
          client,
          terminal: claudeTerm,
          socketPath: snapshot().socketPath,
          homeDir,
          env: { XDG_STATE_HOME: stateHome },
        })
        expect(fallback.attachments).toEqual([])
        expect(fallback.text).toContain('/outside/path/note.png')
      } finally {
        service.dispose()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
