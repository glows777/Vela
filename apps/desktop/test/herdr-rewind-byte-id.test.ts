import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { branchHerdrSession } from '../src/main/herdr/branch.ts'
import { HerdrCheckpointStore } from '../src/main/herdr/checkpoints.ts'
import {
  type HerdrRewindClient,
  HerdrRewindService,
} from '../src/main/herdr/rewind.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import {
  HERDR_SPACE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import { defaultReadyScreenForEngine } from './herdr-fake-core.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createGitRepo(): string {
  const repo = makeTempDir('vela-herdr-byte-id-repo-')
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_TERMINAL_PROMPT: '0',
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env })
  writeFileSync(join(repo, 'app.ts'), 'export const version = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repo, env })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, env })
  return repo
}

function makeTerminal(
  address: string,
  engine: string,
  cwd: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0)
  return {
    address,
    machine: null,
    engine,
    name: null,
    title: `${engine} session`,
    labels: { [HERDR_SPACE_LABEL]: 'sp-1' },
    argv: [engine],
    cwd,
    state: 'live',
    created_ms: now - 60_000,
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
    status: { state: 'done', app: engine },
    status_ms: now - 1_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function createFakeClient(initialTerminals: HerdrTerminal[]) {
  let terminals = initialTerminals.map((t) => ({ ...t }))
  let seq = 1
  let readScreenHandler: (address: string) => Promise<{
    text: string
    complete: boolean
    how: string
    why: string | null
  }> = async (address) => {
    const term = terminals.find((t) => t.address === address)
    return {
      text: defaultReadyScreenForEngine(term?.argv?.[0] ?? term?.engine, ''),
      complete: true,
      how: 'screen',
      why: null,
    }
  }
  let onKeysHandler:
    | ((address: string, keys: string[]) => Promise<void> | void)
    | null = null

  const snapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/herdr-test.sock',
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
            id: 'sp-1',
            name: 'workspace',
            folder: initialTerminals[0]?.cwd ?? '/tmp',
            tabs: [
              {
                id: 'tab-1',
                name: 'main',
                terminals: terminals.map((t) => t.address),
              },
            ],
          },
        ],
      },
    },
    terminals,
  })

  const client: HerdrRewindClient & {
    setReadScreen: (fn: typeof readScreenHandler) => void
    setOnKeys: (fn: typeof onKeysHandler) => void
  } = {
    getSnapshot: snapshot,
    run: async (input) => {
      const addr = `t-spawned-${seq++}`
      const engine = input.argv[0] ?? 'claude'
      const spawned = makeTerminal(addr, engine, input.cwd ?? '/tmp', {
        argv: [...input.argv],
        labels: { ...(input.labels ?? {}) },
      })
      terminals = [...terminals, spawned]
      return spawned
    },
    get: async (addr) => {
      const found = terminals.find((t) => t.address === addr)
      if (!found) throw new Error(`missing terminal ${addr}`)
      return found
    },
    label: async (addr, labels) => {
      terminals = terminals.map((t) =>
        t.address === addr ? { ...t, labels: { ...t.labels, ...labels } } : t,
      )
      return terminals.find((t) => t.address === addr)!
    },
    kill: async (addr) => {
      terminals = terminals.map((t) =>
        t.address === addr ? { ...t, state: 'finished' } : t,
      )
      return terminals.find((t) => t.address === addr)!
    },
    rm: async (addr) => {
      terminals = terminals.filter((t) => t.address !== addr)
    },
    interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
    put: async (_terminal, name) => ({
      path: `/tmp/uploads/${name}`,
      bytes: 1,
    }),
    send: async () => ({ turn: 3, started: true, status: 'working' }),
    keys: async (terminal, keys) => {
      await onKeysHandler?.(terminal, keys)
      return { turn: 3, status: 'idle' }
    },
    attach: async (opts) => {
      const found =
        terminals.find((t) => t.address === opts.terminal) ?? terminals[0]!
      return {
        terminal: found,
        automaticInput: true,
        resizeNotifications: false,
        write: () => {},
        resize: () => {},
        close: async () => {},
      }
    },
    readScreen: (addr) => readScreenHandler(addr),
    setReadScreen: (fn) => {
      readScreenHandler = fn
    },
    setOnKeys: (fn) => {
      onKeysHandler = fn
    },
  }

  return { client }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Herdr byte-mode rewind & branch ID alignment', () => {
  test('aligns real HerdrTranscriptService byte-mode IDs (with multibyte UTF-8 & CRLF) across rewind, file-history, resend, and branch', async () => {
    const repo = createGitRepo()
    const homeDir = makeTempDir('vela-herdr-e2e-id-home-')
    const shadowDir = makeTempDir('vela-herdr-e2e-id-shadow-')
    const agySid = '11111111-aaaa-4111-8111-111111111111'
    const claudeSid = '22222222-bbbb-4222-8222-222222222222'
    const codexSid = '33333333-cccc-4333-8333-333333333333'
    const piSid = '44444444-dddd-4444-8444-444444444444'

    // Agy transcript with multibyte UTF-8 + CRLF line endings before turn 2.
    const agyDir = join(
      homeDir,
      '.gemini',
      'antigravity-cli',
      'brain',
      agySid,
      '.system_generated',
      'logs',
    )
    mkdirSync(agyDir, { recursive: true })
    const agyPath = join(agyDir, 'transcript.jsonl')
    writeFileSync(
      agyPath,
      `${[
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          content: '<USER_REQUEST>Agy 第一轮 🚀</USER_REQUEST>',
          created_at: '2026-12-20T10:00:00.000Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          content: '收到，准备处理中文与表情 ✨',
          created_at: '2026-12-20T10:00:10.000Z',
        }),
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 3,
          status: 'DONE',
          content: '<USER_REQUEST>Agy turn 2 edit app.ts</USER_REQUEST>',
          created_at: '2026-12-20T10:01:00.000Z',
        }),
      ].join('\r\n')}\r\n`,
      'utf8',
    )

    // Codex transcript with multibyte UTF-8 before turn 2.
    const codexDir = join(homeDir, '.codex', 'sessions', '2026', '12', '20')
    mkdirSync(codexDir, { recursive: true })
    const codexPath = join(
      codexDir,
      `rollout-2026-12-20T10-00-00-${codexSid}.jsonl`,
    )
    writeFileSync(
      codexPath,
      `${[
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-20T10:00:00.000Z',
          payload: { id: codexSid, cwd: repo },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-20T10:00:01.000Z',
          payload: { type: 'task_started' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T10:00:02.000Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Codex 第一轮 🎯' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T10:00:10.000Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Codex 回复 1' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-20T10:01:00.000Z',
          payload: { type: 'task_started' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T10:01:01.000Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Codex turn 2' }],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // Pi transcript.
    const piDir = join(homeDir, '.pi', 'agent', 'sessions', '--tmp-repo--')
    mkdirSync(piDir, { recursive: true })
    const piPath = join(piDir, `2026-12-20T10-00-00-000Z_${piSid}.jsonl`)
    writeFileSync(
      piPath,
      `${[
        JSON.stringify({
          type: 'session',
          version: 3,
          id: piSid,
          timestamp: '2026-12-20T10:00:00.000Z',
          cwd: repo,
        }),
        JSON.stringify({
          type: 'message',
          id: 'p-u1',
          parentId: null,
          timestamp: '2026-12-20T10:00:01.000Z',
          message: { role: 'user', content: 'Pi 第一轮' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p-a1',
          parentId: 'p-u1',
          timestamp: '2026-12-20T10:00:10.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Pi 回复 1' }],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p-u2',
          parentId: 'p-a1',
          timestamp: '2026-12-20T10:01:00.000Z',
          message: { role: 'user', content: 'Pi turn 2' },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // Claude transcript with multibyte UTF-8 + CRLF, assistant without msg.id, and file-history-snapshot at turn 2.
    const claudeDir = join(homeDir, '.claude', 'projects', '-tmp-repo')
    mkdirSync(claudeDir, { recursive: true })
    const claudePath = join(claudeDir, `${claudeSid}.jsonl`)
    const fhDir = join(homeDir, '.claude', 'file-history', claudeSid)
    mkdirSync(fhDir, { recursive: true })
    writeFileSync(
      join(fhDir, 'app-v1.bak'),
      'export const version = 1\n',
      'utf8',
    )
    writeFileSync(
      claudePath,
      `${[
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          sessionId: claudeSid,
          timestamp: '2026-12-20T10:00:00.000Z',
          message: { role: 'user', content: 'Claude 第一轮 🔥' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-1',
          sessionId: claudeSid,
          timestamp: '2026-12-20T10:00:10.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Claude 回复 1 (no api id)' }],
          },
        }),
        JSON.stringify({
          type: 'file-history-snapshot',
          messageId: 'u-2',
          snapshot: {
            messageId: 'u-2',
            trackedFileBackups: {
              'app.ts': { backupFileName: 'app-v1.bak' },
            },
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-2',
          sessionId: claudeSid,
          timestamp: '2026-12-20T10:01:00.000Z',
          message: { role: 'user', content: 'Claude turn 2' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-2',
          sessionId: claudeSid,
          timestamp: '2026-12-20T10:01:10.000Z',
          message: {
            id: 'msg_2',
            role: 'assistant',
            content: [{ type: 'text', text: 'Claude reply 2' }],
          },
        }),
      ].join('\r\n')}\r\n`,
      'utf8',
    )

    writeFileSync(join(repo, 'app.ts'), 'export const version = 99\n', 'utf8')

    const fake = createFakeClient([
      makeTerminal('t-agy', 'agy', repo),
      makeTerminal('t-claude', 'claude', repo),
      makeTerminal('t-codex', 'codex', repo),
      makeTerminal('t-pi', 'pi', repo),
      makeTerminal('box:t-remote', 'claude', repo, { machine: 'box' }),
    ])

    const transcriptService = new HerdrTranscriptService({
      client: {
        getSnapshot: fake.client.getSnapshot,
        subscribe: () => () => {},
        fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        machineExec: async () => ({
          code: 1,
          stdout: '',
          stderr: '',
          timed_out: false,
          truncated: false,
        }),
      },
      homeDir,
    })

    try {
      await transcriptService.bindTranscript('t-agy', agySid, agyPath)
      await transcriptService.bindTranscript('t-claude', claudeSid, claudePath)
      await transcriptService.bindTranscript('t-codex', codexSid, codexPath)
      await transcriptService.bindTranscript('t-pi', piSid, piPath)
      await transcriptService.bindTranscript(
        'box:t-remote',
        claudeSid,
        `.claude/projects/-tmp-repo/${claudeSid}.jsonl`,
      )

      const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })
      const rewindService = new HerdrRewindService({
        client: fake.client,
        checkpoints,
        transcriptService,
        homeDir,
        sleep: async () => {},
        agyTiming: {
          sendEnterDelayMs: 0,
          openPollMs: 1,
          openTimeoutMs: 10,
          selectSettleMs: 0,
          confirmSettleMs: 0,
        },
        resendInitialSettleMs: 0,
      })

      expect(
        (await transcriptService.resolveActiveBinding('t-agy'))?.idMode,
      ).toBe('byte')
      expect(
        (await transcriptService.resolveActiveBinding('t-claude'))?.idMode,
      ).toBe('byte')
      expect(
        (await transcriptService.resolveActiveBinding('t-codex'))?.idMode,
      ).toBe('byte')
      expect(
        (await transcriptService.resolveActiveBinding('t-pi'))?.idMode,
      ).toBe('byte')
      expect(
        (await transcriptService.resolveActiveBinding('box:t-remote'))?.idMode,
      ).toBe('line')

      const transcripts = {
        agy: await transcriptService.getTranscript('t-agy'),
        claude: await transcriptService.getTranscript('t-claude'),
        codex: await transcriptService.getTranscript('t-codex'),
        pi: await transcriptService.getTranscript('t-pi'),
      }
      for (const [addr, state] of [
        ['t-agy', transcripts.agy],
        ['t-claude', transcripts.claude],
        ['t-codex', transcripts.codex],
        ['t-pi', transcripts.pi],
      ] as const) {
        const userIds = state.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.id)
        const info = await rewindService.listRewindPoints(addr)
        expect(info.supported).toBe(true)
        expect(info.points.map((p) => p.id)).toEqual(userIds)
      }

      const claudeUser2Id = transcripts.claude.messages.filter(
        (m) => m.role === 'user',
      )[1]!.id
      const claudeAsst1Id = transcripts.claude.messages.find(
        (m) => m.role === 'assistant',
      )!.id
      const codexUser2Id = transcripts.codex.messages.filter(
        (m) => m.role === 'user',
      )[1]!.id
      const codexAsst1Id = transcripts.codex.messages.find(
        (m) => m.role === 'assistant',
      )!.id
      const piUser2Id = transcripts.pi.messages.filter(
        (m) => m.role === 'user',
      )[1]!.id
      const piAsst1Id = transcripts.pi.messages.find(
        (m) => m.role === 'assistant',
      )!.id
      const agyUser2Id = transcripts.agy.messages.filter(
        (m) => m.role === 'user',
      )[1]!.id

      expect(claudeUser2Id).not.toBe(`claude:${claudeSid}:L4`)
      expect(claudeAsst1Id).not.toBe(`claude:${claudeSid}:L2`)
      expect(codexUser2Id).not.toBe(`codex:${codexSid}:L6`)
      expect(codexAsst1Id).not.toBe(`codex:${codexSid}:L4`)
      expect(agyUser2Id).not.toBe(`agy:${agySid}:L3`)

      // Claude file-history preview + restore proves true 1-based lineNumber + uuidByLine with multibyte UTF-8 + CRLF.
      const claudePreview = await rewindService.previewRewind(
        't-claude',
        claudeUser2Id,
      )
      expect(claudePreview.available).toBe(true)
      expect(claudePreview.source).toBe('claude-file-history')
      expect(claudePreview.filesChanged).toBe(1)

      const claudeCode = await rewindService.executeRewind({
        terminal: 't-claude',
        messageId: claudeUser2Id,
        mode: 'code',
      })
      expect(claudeCode.ok).toBe(true)
      expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
        'export const version = 1\n',
      )

      // Branch (`before` user + `after` user + `after` assistant) works across claude, codex, pi.
      for (const [terminal, userId, asstId, expectedPrefill] of [
        ['t-claude', claudeUser2Id, claudeAsst1Id, 'Claude turn 2'],
        ['t-codex', codexUser2Id, codexAsst1Id, 'Codex turn 2'],
        ['t-pi', piUser2Id, piAsst1Id, 'Pi turn 2'],
      ] as const) {
        const beforeUser = await branchHerdrSession(
          { client: fake.client, transcriptService, homeDir },
          { terminal, messageId: userId, mode: 'before' },
        )
        expect(beforeUser.ok).toBe(true)
        if (beforeUser.ok) expect(beforeUser.text).toBe(expectedPrefill)

        const afterUser = await branchHerdrSession(
          { client: fake.client, transcriptService, homeDir },
          { terminal, messageId: userId, mode: 'after' },
        )
        expect(afterUser.ok).toBe(true)

        const afterAsst = await branchHerdrSession(
          { client: fake.client, transcriptService, homeDir },
          { terminal, messageId: asstId, mode: 'after' },
        )
        expect(afterAsst.ok).toBe(true)
      }

      // Rewind & Resend work across agy, claude, codex, pi.
      let pickerOpen = false
      let pickerCursor = 2
      const agyRows = ['Agy 第一轮 🚀', 'Agy turn 2 edit app.ts', '(current)']
      fake.client.setOnKeys((_addr, keys) => {
        if (keys.length === 1 && keys[0] === 'enter') {
          pickerOpen = !pickerOpen
          if (pickerOpen) pickerCursor = 2
        } else if (keys.every((k) => k === 'up') && pickerOpen) {
          pickerCursor = Math.max(0, pickerCursor - keys.length)
        }
      })
      fake.client.setReadScreen(async (address) => {
        const term = fake.client
          .getSnapshot()
          .terminals.find((t) => t.address === address)
        return {
          text:
            address === 't-agy' && pickerOpen
              ? `Rewind Conversation\n${agyRows.map((r, i) => (i === pickerCursor ? `❯ ${r}` : `  ${r}`)).join('\n')}`
              : defaultReadyScreenForEngine(
                  term?.argv?.[0] ?? term?.engine,
                  'agy > ',
                ),
          complete: true,
          how: 'screen',
          why: null,
        }
      })

      expect(
        (
          await rewindService.rewindForResend({
            terminal: 't-agy',
            messageId: agyUser2Id,
            text: 'Retried agy prompt',
          })
        ).ok,
      ).toBe(true)
      expect(
        (
          await rewindService.rewindForResend({
            terminal: 't-claude',
            messageId: claudeUser2Id,
            text: 'Retried claude prompt',
          })
        ).ok,
      ).toBe(true)
      expect(
        (
          await rewindService.executeRewind({
            terminal: 't-codex',
            messageId: codexUser2Id,
            mode: 'conversation',
          })
        ).ok,
      ).toBe(true)
      expect(
        (
          await rewindService.executeRewind({
            terminal: 't-pi',
            messageId: piUser2Id,
            mode: 'conversation',
          })
        ).ok,
      ).toBe(true)
    } finally {
      transcriptService.dispose()
    }
  })
})
