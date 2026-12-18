import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { SessionRecord, VelaRuntime } from '@glows777/vela'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import { HerdrSideChatService } from '../src/main/herdr/side-chat.ts'
import { SideChatLedger } from '../src/main/herdr/side-chat-cleanup.ts'
import type {
  CommandRunResult,
  HerdrSideChatClient,
  LocalSpawnInput,
} from '../src/main/herdr/side-chat-io.ts'
import type { ResolvedActiveBinding } from '../src/main/herdr/transcript-watch.ts'
import { deleteLocalVelaSideSession } from '../src/main/runtime-listing.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrFileReadOptions,
  HerdrFileReadResult,
  HerdrSendOptions,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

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
    title: 'Test terminal',
    labels: {},
    argv: ['claude'],
    cwd: '/repo/app',
    state: 'live',
    created_ms: Date.now() - 10_000,
    finished_ms: null,
    pid: 1234,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude' },
    status_ms: Date.now(),
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeExecResult(
  overrides: Partial<HerdrExecResult> = {},
): HerdrExecResult {
  const stdout = overrides.stdout ?? ''
  const stderr = overrides.stderr ?? ''
  return {
    stdout,
    stderr,
    stdoutBytes: Buffer.from(stdout),
    stderrBytes: Buffer.from(stderr),
    stdoutBase64: Buffer.from(stdout).toString('base64'),
    stderrBase64: Buffer.from(stderr).toString('base64'),
    code: overrides.code ?? 0,
    signal: overrides.signal ?? null,
    truncated: overrides.truncated ?? false,
    timed_out: overrides.timed_out ?? false,
    ms: overrides.ms ?? 10,
  }
}

function makeClient(opts: {
  terminals?: HerdrTerminal[]
  onSend?: (
    terminal: string,
    text: string,
    sendOpts?: HerdrSendOptions,
  ) => Promise<{ turn: number; started: boolean | null; status: string | null }>
  onFileRead?: (input: HerdrFileReadOptions) => Promise<HerdrFileReadResult>
  onMachineExec?: (input: HerdrExecOptions) => Promise<HerdrExecResult>
}): HerdrSideChatClient {
  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/test.sock',
    version: '0.1.23',
    coreName: 'default',
    features: [],
    terminals: opts.terminals ?? [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
  return {
    getSnapshot: () => snapshot,
    send:
      opts.onSend ??
      (async () => ({ turn: 1, started: true, status: 'working' })),
    fileRead:
      opts.onFileRead ??
      (async () => ({ text: '', first: 1, last: 0, lines: 0 })),
    machineExec: opts.onMachineExec ?? (async () => makeExecResult()),
  }
}

describe('HerdrSideChatService', () => {
  test('returns side_question_unsupported and side_question_no_conversation appropriately', async () => {
    const bindings = new Map<string, ResolvedActiveBinding>()
    const home = makeTempDir('vela-sc-home-')
    bindings.set('t-vela-pending', {
      terminal: makeTerminal('t-vela-pending', { engine: 'vela' }),
      binding: {
        kind: 'pending',
        engine: 'vela',
        reason: 'awaiting_transcript',
      },
      homeDir: home,
    })
    bindings.set('t-shell', {
      terminal: makeTerminal('t-shell', { engine: 'shell' }),
      binding: { kind: 'unbound', engine: 'shell', reason: 'shell_terminal' },
      homeDir: home,
    })
    bindings.set('t-pending', {
      terminal: makeTerminal('t-pending', { engine: 'claude' }),
      binding: {
        kind: 'pending',
        engine: 'claude',
        reason: 'awaiting_transcript',
      },
      homeDir: home,
    })

    const service = new HerdrSideChatService({
      client: makeClient({}),
      resolveActiveBinding: async (addr) => bindings.get(addr) ?? null,
      homeDir: home,
    })

    expect(
      await service.ask({
        terminal: 't-vela-pending',
        question: 'Hi?',
        requestId: 'r1',
      }),
    ).toMatchObject({ ok: false, code: 'side_question_no_conversation' })
    expect(
      await service.ask({
        terminal: 't-shell',
        question: 'Hi?',
        requestId: 'r2',
      }),
    ).toMatchObject({ ok: false, code: 'side_question_unsupported' })
    expect(
      await service.ask({
        terminal: 't-pending',
        question: 'Hi?',
        requestId: 'r3',
      }),
    ).toMatchObject({ ok: false, code: 'side_question_no_conversation' })
    expect(
      await service.ask({
        terminal: 't-missing',
        question: 'Hi?',
        requestId: 'r4',
      }),
    ).toMatchObject({ ok: false, code: 'side_question_no_conversation' })

    service.dispose()
  })

  test('enforces concurrency cap (4), AbortController cancel, ledger write-before-launch, and close cleanup', async () => {
    const home = makeTempDir('vela-sc-claude-home-')
    const userData = makeTempDir('vela-sc-userdata-')
    const projDir = path.join(home, '.claude', 'projects', '-repo-app')
    mkdirSync(projDir, { recursive: true })
    const parentId = '11111111-1111-4111-8111-111111111111'
    const parentPath = path.join(projDir, `${parentId}.jsonl`)
    writeFileSync(parentPath, '{"cwd":"/repo/real-cwd"}\n')
    const term = makeTerminal('t1', { engine: 'claude', cwd: '/repo/fallback' })

    const pendingRuns: Array<{
      input: LocalSpawnInput
      resolve: (res: CommandRunResult) => void
    }> = []

    const service = new HerdrSideChatService({
      client: makeClient({ terminals: [term] }),
      resolveActiveBinding: async () => ({
        terminal: term,
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: parentId,
          path: parentPath,
          source: 'pid',
        },
        homeDir: home,
      }),
      userDataDir: userData,
      homeDir: home,
      maxAsking: 4,
      runLocal: (input) =>
        new Promise((resolve) => {
          const onAbort = () =>
            resolve({
              stdout: '',
              stderr: '',
              code: null,
              timedOut: false,
              aborted: true,
            })
          input.signal.addEventListener('abort', onAbort, { once: true })
          pendingRuns.push({ input, resolve })
        }),
    })

    // Fire 4 concurrent asks
    const p1 = service.ask({
      terminal: 't1',
      question: 'Q1',
      requestId: 'req-1',
    })
    const p2 = service.ask({
      terminal: 't1',
      question: 'Q2',
      requestId: 'req-2',
    })
    const p3 = service.ask({
      terminal: 't1',
      question: 'Q3',
      requestId: 'req-3',
    })
    const p4 = service.ask({
      terminal: 't1',
      question: 'Q4',
      requestId: 'req-4',
    })

    // 5th concurrent request is rejected immediately with side_question_busy
    expect(
      await service.ask({ terminal: 't1', question: 'Q5', requestId: 'req-5' }),
    ).toMatchObject({ ok: false, code: 'side_question_busy' })

    // Wait for all 4 spawns to register
    await Bun.sleep(10)
    expect(pendingRuns.length).toBe(4)

    // Verify ledger was written BEFORE commands completed
    const ledgerPath = path.join(userData, 'herdr-side-questions.json')
    const midLedger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      entries: Array<{ kind: string; id: string }>
    }
    expect(midLedger.entries.length).toBe(4)
    expect(pendingRuns[0]!.input.cwd).toBe('/repo/real-cwd')
    expect(pendingRuns[0]!.input.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')

    // Cancel req-2 via AbortController
    service.cancel('req-2')
    expect(await p2).toMatchObject({
      ok: false,
      code: 'side_question_cancelled',
    })

    // Complete req-1, req-3, req-4, creating real Claude copy files on disk for req-1
    const copyId1 =
      pendingRuns[0]!.input.argv[
        pendingRuns[0]!.input.argv.indexOf('--session-id') + 1
      ]!
    const copyJsonl1 = path.join(projDir, `${copyId1}.jsonl`)
    const copySibling1 = path.join(projDir, copyId1)
    writeFileSync(copyJsonl1, '{"result":"ok"}\n')
    mkdirSync(copySibling1)

    pendingRuns[0]!.resolve({
      stdout: JSON.stringify({ is_error: false, result: 'Answer 1' }),
      stderr: '',
      code: 0,
      timedOut: false,
      aborted: false,
    })
    pendingRuns[2]!.resolve({
      stdout: JSON.stringify({ is_error: false, result: 'Answer 3' }),
      stderr: '',
      code: 0,
      timedOut: false,
      aborted: false,
    })
    pendingRuns[3]!.resolve({
      stdout: JSON.stringify({ is_error: false, result: 'Answer 4' }),
      stderr: '',
      code: 0,
      timedOut: false,
      aborted: false,
    })

    const r1 = await p1
    expect(r1).toMatchObject({ ok: true, answer: 'Answer 1', via: 'fork' })
    expect(await p3).toMatchObject({ ok: true, answer: 'Answer 3' })
    expect(await p4).toMatchObject({ ok: true, answer: 'Answer 4' })

    // Closing req-1 thread deletes sibling dir & jsonl file and removes ledger entry
    expect(existsSync(copyJsonl1)).toBe(true)
    expect(existsSync(copySibling1)).toBe(true)
    if (r1.ok && r1.thread) {
      await service.close(r1.thread)
      expect(existsSync(copyJsonl1)).toBe(false)
      expect(existsSync(copySibling1)).toBe(false)
      // Subsequent follow-up on closed thread returns side_question_gone
      expect(
        await service.ask({
          terminal: 't1',
          question: 'More?',
          requestId: 'req-after-close',
          thread: r1.thread,
        }),
      ).toMatchObject({ ok: false, code: 'side_question_gone' })
    }

    service.dispose()
  })

  test('enforces LRU cap (8), idle timeout cleanup, and sweepStale crash recovery', async () => {
    const home = makeTempDir('vela-sc-lru-home-')
    const tmp = makeTempDir('vela-sc-lru-tmp-')
    const userData = makeTempDir('vela-sc-lru-ud-')
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const parentPath = path.join(home, '.pi', 'agent', 'sessions', 's.jsonl')
    mkdirSync(path.dirname(parentPath), { recursive: true })
    writeFileSync(parentPath, '{}\n')
    const term = makeTerminal('t-pi', { engine: 'pi', argv: ['pi'] })

    // Pre-seed a crashed stale pi scratch dir in ledger
    const staleScratch = path.join(tmp, 'vela-side-crashed1')
    mkdirSync(staleScratch)
    new SideChatLedger(userData).record({
      kind: 'pi',
      id: 'vela-side-crashed1',
      parentSessionId: parentId,
      machine: null,
      scratchDir: staleScratch,
      sinceMs: Date.now(),
    })

    const createdScratchDirs: string[] = []
    const service = new HerdrSideChatService({
      client: makeClient({ terminals: [term] }),
      resolveActiveBinding: async () => ({
        terminal: term,
        binding: {
          kind: 'file',
          engine: 'pi',
          sessionId: parentId,
          path: parentPath,
          source: 'label',
        },
        homeDir: home,
      }),
      userDataDir: userData,
      homeDir: home,
      tmpDir: tmp,
      maxKept: 8,
      idleMs: 80,
      runLocal: async (input) => {
        const scratchDir = input.argv[input.argv.indexOf('--session-dir') + 1]!
        createdScratchDirs.push(scratchDir)
        writeFileSync(path.join(scratchDir, 'fork.jsonl'), '{}\n')
        return {
          stdout: JSON.stringify({
            type: 'message_end',
            message: {
              role: 'assistant',
              stopReason: 'stop',
              content: [{ type: 'text', text: 'pi ok' }],
            },
          }),
          stderr: '',
          code: 0,
          timedOut: false,
          aborted: false,
        }
      },
    })

    // sweepStale removes crashed orphan
    await service.sweepStale()
    expect(existsSync(staleScratch)).toBe(false)

    // Create 9 threads -> 1st thread gets LRU-evicted and its scratchDir deleted!
    const threads: string[] = []
    for (let i = 0; i < 9; i++) {
      const res = await service.ask({
        terminal: 't-pi',
        question: `Q${i}`,
        requestId: `lru-${i}`,
      })
      expect(res.ok).toBe(true)
      if (res.ok && res.thread) threads.push(res.thread)
    }
    await Bun.sleep(20)
    expect(existsSync(createdScratchDirs[0]!)).toBe(false)
    expect(
      await service.ask({
        terminal: 't-pi',
        question: 'Follow on evicted',
        requestId: 'evicted-follow',
        thread: threads[0]!,
      }),
    ).toMatchObject({ ok: false, code: 'side_question_gone' })

    // Wait for idleMs (80ms) -> remaining threads auto-expire & clean up
    await Bun.sleep(130)
    expect(existsSync(createdScratchDirs[8]!)).toBe(false)
    expect(
      await service.ask({
        terminal: 't-pi',
        question: 'After idle',
        requestId: 'idle-follow',
        thread: threads[8]!,
      }),
    ).toMatchObject({ ok: false, code: 'side_question_gone' })

    service.dispose()
  })

  test('runs remote pi & codex over machineExec (with "~/" remote pi path and late cancel cleanup)', async () => {
    const execCalls: HerdrExecOptions[] = []
    const parentId = '11111111-1111-4111-8111-111111111111'
    const remotePiTerm = makeTerminal('buildbox/t9', {
      engine: 'pi',
      cwd: '/srv/api',
      argv: ['pi'],
    })

    const service = new HerdrSideChatService({
      client: makeClient({
        terminals: [remotePiTerm],
        onMachineExec: async (opts) => {
          execCalls.push(opts)
          if (opts.argv?.[0] === 'mktemp') {
            return makeExecResult({ stdout: '/tmp/vela-side-rem01\n' })
          }
          if (opts.argv?.[0] === 'pi') {
            return makeExecResult({
              stdout: JSON.stringify({
                type: 'message_end',
                message: {
                  role: 'assistant',
                  stopReason: 'stop',
                  content: [{ type: 'text', text: 'Remote pi answer' }],
                },
              }),
            })
          }
          if (opts.argv?.[0] === 'ls') {
            return makeExecResult({ stdout: '2026_copy.jsonl\n' })
          }
          return makeExecResult()
        },
      }),
      resolveActiveBinding: async () => ({
        terminal: remotePiTerm,
        binding: {
          kind: 'file',
          engine: 'pi',
          sessionId: parentId,
          path: '.pi/agent/sessions/--srv-api--/2026_parent.jsonl',
          source: 'label',
        },
        homeDir: '/home/dev',
      }),
    })

    const r1 = await service.ask({
      terminal: 'buildbox/t9',
      question: 'Check remote config',
      requestId: 'rem-1',
    })
    expect(r1).toMatchObject({
      ok: true,
      answer: 'Remote pi answer',
      via: 'fork',
    })
    const piCall = execCalls.find((c) => c.argv?.[0] === 'pi')!
    expect(piCall.on).toBe('buildbox')
    expect(piCall.cwd).toBe('/srv/api')
    expect(piCall.argv).toContain(
      '~/.pi/agent/sessions/--srv-api--/2026_parent.jsonl',
    )
    expect(piCall.argv).toContain('--no-mcp')
    expect(piCall.argv).toContain('--offline')
    expect(piCall.argv).not.toContain('-')

    if (r1.ok && r1.thread) {
      const r2 = await service.ask({
        terminal: 'buildbox/t9',
        question: 'Follow up remote',
        requestId: 'rem-2',
        thread: r1.thread,
      })
      expect(r2).toMatchObject({ ok: true, answer: 'Remote pi answer' })
      const resumeCall = execCalls.filter((c) => c.argv?.[0] === 'pi')[1]!
      expect(resumeCall.argv).toContain('/tmp/vela-side-rem01/2026_copy.jsonl')

      await service.close(r1.thread)
      const rmCall = execCalls.find((c) => c.argv?.[0] === 'rm')!
      expect(rmCall.on).toBe('buildbox')
      expect(rmCall.cwd).toBeUndefined()
      expect(rmCall.argv).toEqual(['rm', '-rf', '--', '/tmp/vela-side-rem01'])
    }

    service.dispose()

    // Remote codex late-cancel: cancelling before machineExec settles still deletes the forked thread when it settles
    const codexParent = '22222222-2222-4222-8222-222222222222'
    const codexFork = '99999999-9999-4999-8999-999999999999'
    const codexExecs: HerdrExecOptions[] = []
    let settleRemoteCodex!: (res: HerdrExecResult) => void
    const remoteCodexTerm = makeTerminal('buildbox/t10', {
      engine: 'codex',
      cwd: '/srv/api',
      argv: ['codex'],
    })
    const codexService = new HerdrSideChatService({
      client: makeClient({
        terminals: [remoteCodexTerm],
        onMachineExec: async (opts) => {
          codexExecs.push(opts)
          if (opts.argv?.[1] === 'exec') {
            return new Promise<HerdrExecResult>((resolve) => {
              settleRemoteCodex = resolve
            })
          }
          return makeExecResult()
        },
      }),
      resolveActiveBinding: async () => ({
        terminal: remoteCodexTerm,
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: codexParent,
          path: '.codex/sessions/2026/12/17/rollout-1.jsonl',
          source: 'pid',
        },
        homeDir: '/home/dev',
      }),
    })

    const pendingCodex = codexService.ask({
      terminal: 'buildbox/t10',
      question: 'Check codex',
      requestId: 'codex-late-cancel',
    })
    await Bun.sleep(10)
    codexService.cancel('codex-late-cancel')
    expect(await pendingCodex).toMatchObject({
      ok: false,
      code: 'side_question_cancelled',
    })
    // Now remote machineExec finishes late with a new thread_id -> automatic `codex delete --force`
    settleRemoteCodex(
      makeExecResult({
        stdout: `${JSON.stringify({ type: 'thread.started', thread_id: codexFork })}\n${JSON.stringify(
          {
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Late answer' },
          },
        )}\n`,
      }),
    )
    await Bun.sleep(20)
    expect(
      codexExecs.some(
        (c) =>
          c.on === 'buildbox' &&
          c.argv?.join(' ') === `codex delete --force ${codexFork}`,
      ),
    ).toBe(true)
    codexService.dispose()
  })

  test('agy runs native /btw when idle, parallel summary fallback when working/blocked, and upgrades dismissed follow-up to summary', async () => {
    const home = makeTempDir('vela-sc-agy-home-')
    const agyRoot = path.join(home, '.gemini', 'antigravity-cli')
    const parentId = '11111111-1111-4111-8111-111111111111'
    const nativeSideId = '66666666-6666-4666-8666-666666666666'
    const summaryCopyId = '77777777-7777-4777-8777-777777777777'
    const annDir = path.join(agyRoot, 'annotations')
    const parentLogDir = path.join(
      agyRoot,
      'brain',
      parentId,
      '.system_generated',
      'logs',
    )
    mkdirSync(annDir, { recursive: true })
    mkdirSync(parentLogDir, { recursive: true })
    const parentLog = path.join(parentLogDir, 'transcript_full.jsonl')
    writeFileSync(
      parentLog,
      `${JSON.stringify({
        type: 'USER_INPUT',
        status: 'DONE',
        step_index: 0,
        content: '<USER_REQUEST>Check auth</USER_REQUEST>',
      })}\n${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        content: 'Auth uses JWT.',
        tool_calls: [],
      })}\n`,
    )
    const annFile = path.join(annDir, `${parentId}.pbtxt`)
    writeFileSync(annFile, 'title:"Main"\n')

    const sendCalls: Array<{
      terminal: string
      text: string
      opts?: HerdrSendOptions
    }> = []
    const localCalls: LocalSpawnInput[] = []
    const idleTerm = makeTerminal('t-agy', {
      engine: 'agy',
      argv: ['agy'],
      status: { state: 'idle', app: 'agy' },
    })
    const busyTerm = makeTerminal('t-agy-busy', {
      engine: 'agy',
      argv: ['agy'],
      status: { state: 'working', app: 'agy' },
    })

    const service = new HerdrSideChatService({
      client: makeClient({
        terminals: [idleTerm, busyTerm],
        onSend: async (terminal, text, sendOpts) => {
          sendCalls.push({ terminal, text, opts: sendOpts })
          // Simulate agy writing new sideId to .pbtxt and transcript_full.jsonl
          writeFileSync(
            annFile,
            `title:"Main"\nside_question_cascade_ids:"${nativeSideId}"\n`,
          )
          const sideLogDir = path.join(
            agyRoot,
            'brain',
            nativeSideId,
            '.system_generated',
            'logs',
          )
          mkdirSync(sideLogDir, { recursive: true })
          writeFileSync(
            path.join(sideLogDir, 'transcript_full.jsonl'),
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              step_index: 0,
              content: 'Native agy answer',
              tool_calls: [],
            })}\n`,
          )
          return { turn: 2, started: true, status: 'idle' }
        },
      }),
      resolveActiveBinding: async (addr) => {
        const terminal = addr === 't-agy' ? idleTerm : busyTerm
        return {
          terminal,
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: parentId,
            path: parentLog,
            fullPath: parentLog,
            source: 'lock',
          },
          homeDir: home,
          agyDataDir: agyRoot,
        }
      },
      homeDir: home,
      agyOpenMs: 2_000,
      agyPollMs: 15,
      runLocal: async (input) => {
        localCalls.push(input)
        if (input.argv[1] === 'conversations' && input.argv[2] === 'clean') {
          return {
            stdout: '',
            stderr: '',
            code: 0,
            timedOut: false,
            aborted: false,
          }
        }
        // Fail native follow-up to test transparent fallback to summary
        if (input.argv.includes('--conversation')) {
          return {
            stdout: JSON.stringify({
              status: 'FAILED',
              error: 'Conversation dismissed',
            }),
            stderr: '',
            code: 1,
            timedOut: false,
            aborted: false,
          }
        }
        // Summary agy -p succeeds and creates brain dir
        mkdirSync(path.join(agyRoot, 'brain', summaryCopyId), {
          recursive: true,
        })
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            conversation_id: summaryCopyId,
            response: 'Summary agy answer',
          }),
          stderr: '',
          code: 0,
          timedOut: false,
          aborted: false,
        }
      },
    })

    // 1. Busy agy skips PTY send completely and runs parallel summary fallback
    const busyRes = await service.ask({
      terminal: 't-agy-busy',
      question: 'What auth?',
      requestId: 'agy-busy-1',
    })
    expect(busyRes).toMatchObject({
      ok: true,
      answer: 'Summary agy answer',
      via: 'summary',
    })
    expect(sendCalls.length).toBe(0)
    expect(localCalls[0]!.argv).toContain('-p')
    expect(localCalls[0]!.argv.at(-1)).toContain('Auth uses JWT.')

    // Closing summary thread runs `agy conversations clean -y <id>` and removes brain dir
    if (busyRes.ok && busyRes.thread) {
      await service.close(busyRes.thread)
      expect(
        localCalls.some(
          (c) =>
            c.argv[0] === 'agy' &&
            c.argv[1] === 'conversations' &&
            c.argv[2] === 'clean' &&
            c.argv[4] === summaryCopyId,
        ),
      ).toBe(true)
      expect(existsSync(path.join(agyRoot, 'brain', summaryCopyId))).toBe(false)
    }

    // 2. Idle agy runs native /btw (never force: true)
    const nativeRes = await service.ask({
      terminal: 't-agy',
      question: 'Line 1\nLine 2',
      requestId: 'agy-native-1',
    })
    expect(nativeRes).toMatchObject({
      ok: true,
      answer: 'Native agy answer',
      via: 'native',
    })
    expect(sendCalls).toEqual([
      {
        terminal: 't-agy',
        text: '/btw Line 1 Line 2',
        opts: { if: 'idle', timeout: 5 },
      },
    ])

    // 3. Dismissed native follow-up transparently falls back to summary seeded with prior Q/A
    if (nativeRes.ok && nativeRes.thread) {
      const followRes = await service.ask({
        terminal: 't-agy',
        question: 'And refresh tokens?',
        requestId: 'agy-native-follow',
        thread: nativeRes.thread,
      })
      expect(followRes).toMatchObject({
        ok: true,
        answer: 'Summary agy answer',
        via: 'summary',
        thread: nativeRes.thread,
      })
      const summaryPromptArg = localCalls.at(-1)!.argv.at(-1)!
      expect(summaryPromptArg).toContain('Prior side A: Native agy answer')
    }

    // 4. Native agy fails cleanly when sideId disappears from .pbtxt before answering
    const dismissedSideId = '88888888-8888-4888-8888-888888888888'
    let pollCount = 0
    const dismissedService = new HerdrSideChatService({
      client: makeClient({
        terminals: [idleTerm],
        onSend: async () => {
          writeFileSync(
            annFile,
            `title:"Main"\nside_question_cascade_ids:"${dismissedSideId}"\n`,
          )
          // Remove sideId shortly after opening to simulate user dismissing TUI card
          setTimeout(() => {
            pollCount += 1
            writeFileSync(annFile, 'title:"Main"\n')
          }, 25)
          return { turn: 3, started: true, status: 'idle' }
        },
      }),
      resolveActiveBinding: async () => ({
        terminal: idleTerm,
        binding: {
          kind: 'file',
          engine: 'agy',
          sessionId: parentId,
          path: parentLog,
          fullPath: parentLog,
          source: 'lock',
        },
        homeDir: home,
        agyDataDir: agyRoot,
      }),
      homeDir: home,
      agyOpenMs: 2_000,
      agyPollMs: 10,
    })
    const dismissedRes = await dismissedService.ask({
      terminal: 't-agy',
      question: 'Will be dismissed',
      requestId: 'agy-dismissed',
    })
    expect(pollCount).toBeGreaterThanOrEqual(1)
    expect(dismissedRes).toMatchObject({
      ok: false,
      code: 'side_question_failed',
    })
    dismissedService.dispose()

    service.dispose()
  })

  test('IPC dispatch validates askSideChat, cancelSideChat, and closeSideChat', async () => {
    const calls: string[] = []
    const client = makeClient({}) as unknown as HerdrClient
    const seen = new SeenTracker<HerdrTerminal>(async (addr) =>
      makeTerminal(addr),
    )
    const registry = new HerdrAttachRegistry()
    const sender = { id: 1, isDestroyed: () => false, sendEvent: () => {} }
    const extras = {
      sideChatService: {
        ask: async (input: { question: string }) => {
          calls.push(`ask:${input.question}`)
          return {
            ok: true as const,
            answer: 'ok',
            via: 'fork' as const,
            thread: 'side-1',
          }
        },
        cancel: (requestId: string) => {
          calls.push(`cancel:${requestId}`)
        },
        close: async (thread: string) => {
          calls.push(`close:${thread}`)
        },
      },
    }

    // Rejects blank question & invalid control characters
    await expect(
      dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        {
          method: 'askSideChat',
          input: { terminal: 't1', question: '   ', requestId: 'r1' },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow()

    await expect(
      dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        {
          method: 'askSideChat',
          input: { terminal: 't1\n', question: 'hi', requestId: 'r1' },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow()

    const res = await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      {
        method: 'askSideChat',
        input: { terminal: 't1', question: '  hello  ', requestId: 'r1' },
      },
      undefined,
      extras,
    )
    expect(res).toEqual({
      ok: true,
      answer: 'ok',
      via: 'fork',
      thread: 'side-1',
    })

    await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      { method: 'cancelSideChat', input: { requestId: 'r1' } },
      undefined,
      extras,
    )
    await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      { method: 'closeSideChat', input: { thread: 'side-1' } },
      undefined,
      extras,
    )
    expect(calls).toEqual(['ask:hello', 'cancel:r1', 'close:side-1'])
  })

  test('local Claude head-read extracts cwd from transcripts larger than 512 KiB', async () => {
    const home = makeTempDir('vela-sc-large-claude-')
    const projDir = path.join(home, '.claude', 'projects', '-repo-big')
    mkdirSync(projDir, { recursive: true })
    const parentId = '11111111-1111-4111-8111-111111111111'
    const parentPath = path.join(projDir, `${parentId}.jsonl`)
    // Write a > 600 KiB JSONL file with cwd on line 1
    writeFileSync(
      parentPath,
      `{"cwd":"/repo/large-transcript-cwd"}\n${'{"type":"assistant","text":"padding"}\n'.repeat(18_000)}`,
    )
    const term = makeTerminal('t-big', {
      engine: 'claude',
      cwd: '/repo/wrong-fallback',
    })
    let seenCwd: string | undefined
    const service = new HerdrSideChatService({
      client: makeClient({ terminals: [term] }),
      resolveActiveBinding: async () => ({
        terminal: term,
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: parentId,
          path: parentPath,
          source: 'pid',
        },
        homeDir: home,
      }),
      homeDir: home,
      runLocal: async (input) => {
        seenCwd = input.cwd
        return {
          stdout: JSON.stringify({ is_error: false, result: 'Found cwd' }),
          stderr: '',
          code: 0,
          timedOut: false,
          aborted: false,
        }
      },
    })

    const res = await service.ask({
      terminal: 't-big',
      question: 'Check cwd?',
      requestId: 'big-1',
    })
    expect(res).toMatchObject({ ok: true, answer: 'Found cwd', via: 'fork' })
    expect(seenCwd).toBe('/repo/large-transcript-cwd')
    service.dispose()
  })

  test('sweepStale separates local vs remote startup/connect sweep and never deletes active in-flight cleanups', async () => {
    const home = makeTempDir('vela-sc-sweep-home-')
    const tmp = makeTempDir('vela-sc-sweep-tmp-')
    const userData = makeTempDir('vela-sc-sweep-ud-')
    const parentId = '11111111-1111-4111-8111-111111111111'

    // Seed one crashed local pi scratch dir + one crashed remote pi scratch dir
    const staleLocal = path.join(tmp, 'vela-side-localstale')
    mkdirSync(staleLocal)
    const ledger = new SideChatLedger(userData)
    ledger.record({
      kind: 'pi',
      id: 'vela-side-localstale',
      parentSessionId: parentId,
      machine: null,
      scratchDir: staleLocal,
      sinceMs: Date.now(),
    })
    ledger.record({
      kind: 'pi',
      id: 'vela-side-remotestale',
      parentSessionId: parentId,
      machine: 'buildbox',
      scratchDir: '/tmp/vela-side-remotestale',
      sinceMs: Date.now(),
    })

    let connected = false
    const remoteExecs: HerdrExecOptions[] = []
    let finishLiveRemotePi!: (res: HerdrExecResult) => void
    const liveRemoteTerm = makeTerminal('buildbox/t-live', {
      engine: 'pi',
      cwd: '/srv/api',
      argv: ['pi'],
    })

    const service = new HerdrSideChatService({
      client: makeClient({
        terminals: [liveRemoteTerm],
        onMachineExec: async (opts) => {
          remoteExecs.push(opts)
          if (!connected) throw new Error('herdr-core is not connected')
          if (opts.argv?.[0] === 'mktemp') {
            return makeExecResult({ stdout: '/tmp/vela-side-inflight1\n' })
          }
          if (opts.argv?.[0] === 'pi') {
            return new Promise<HerdrExecResult>((resolve) => {
              finishLiveRemotePi = resolve
            })
          }
          if (opts.argv?.[0] === 'ls') {
            return makeExecResult({ stdout: 'copy.jsonl\n' })
          }
          return makeExecResult()
        },
      }),
      resolveActiveBinding: async () => ({
        terminal: liveRemoteTerm,
        binding: {
          kind: 'file',
          engine: 'pi',
          sessionId: parentId,
          path: '.pi/agent/sessions/p.jsonl',
          source: 'label',
        },
        homeDir: home,
      }),
      userDataDir: userData,
      homeDir: home,
      tmpDir: tmp,
    })

    // 1. Local startup sweep cleans local orphan while remote orphan stays safely in ledger
    await service.sweepStale('local')
    expect(existsSync(staleLocal)).toBe(false)
    expect(new SideChatLedger(userData).load().map((e) => e.id)).toEqual([
      'vela-side-remotestale',
    ])

    // 2. Offline remote sweep fails safely and preserves remote ledger entry
    await service.sweepStale('remote')
    expect(new SideChatLedger(userData).load().map((e) => e.id)).toEqual([
      'vela-side-remotestale',
    ])

    // 3. Once connected, start a live in-flight remote pi ask AND run sweepStale('remote') concurrently:
    // stale remote entry MUST be swept, while active in-flight scratch dir MUST NOT be touched!
    connected = true
    const inFlightAsk = service.ask({
      terminal: 'buildbox/t-live',
      question: 'Live remote',
      requestId: 'live-rem-1',
    })
    await Bun.sleep(15)
    await service.sweepStale('remote')
    expect(
      remoteExecs.some(
        (c) => c.argv?.join(' ') === 'rm -rf -- /tmp/vela-side-remotestale',
      ),
    ).toBe(true)
    expect(
      remoteExecs.some(
        (c) => c.argv?.join(' ') === 'rm -rf -- /tmp/vela-side-inflight1',
      ),
    ).toBe(false)

    // 4. Cancelling the live remote ask keeps its ledger entry until machineExec settles late!
    service.cancel('live-rem-1')
    expect(await inFlightAsk).toMatchObject({
      ok: false,
      code: 'side_question_cancelled',
    })
    expect(new SideChatLedger(userData).load().map((e) => e.id)).toEqual([
      'vela-side-inflight1',
    ])

    finishLiveRemotePi(makeExecResult({ stdout: '', code: 143 }))
    await Bun.sleep(20)
    expect(
      remoteExecs.some(
        (c) => c.argv?.join(' ') === 'rm -rf -- /tmp/vela-side-inflight1',
      ),
    ).toBe(true)
    expect(new SideChatLedger(userData).load()).toEqual([])

    service.dispose()
  })

  test('runs local and remote Vela side chat (--fork / --session), handles late remote settle cancel, and cleans up via callback or remote CLI', async () => {
    const home = makeTempDir('vela-sc-vela-home-')
    const userData = makeTempDir('vela-sc-vela-ud-')
    const parentLocal = '20261218-140000-aaaa'
    const copyLocal = '20261218-140005-bbbb'
    const parentRemote = '20261218-150000-cccc'
    const copyRemote = '20261218-150005-dddd'
    const copyRemoteLate = '20261218-150010-eeee'

    const localCalls: LocalSpawnInput[] = []
    const localDeleted: Array<{ id: string; parentSessionId: string }> = []
    const remoteExecs: HerdrExecOptions[] = []
    let finishLateRemote!: (res: HerdrExecResult) => void
    let remoteCallIdx = 0

    const bindings = new Map<string, ResolvedActiveBinding>([
      [
        't-vela-local',
        {
          terminal: makeTerminal('t-vela-local', {
            engine: 'vela',
            argv: ['vela'],
            cwd: '/repo/vela',
          }),
          binding: {
            kind: 'vela-rpc',
            engine: 'vela',
            sessionId: parentLocal,
            source: 'label',
          },
          homeDir: home,
        },
      ],
      [
        'buildbox/t-vela-rem',
        {
          terminal: makeTerminal('buildbox/t-vela-rem', {
            engine: 'vela',
            argv: ['vela'],
            cwd: '/srv/vela',
          }),
          binding: {
            kind: 'vela-rpc',
            engine: 'vela',
            sessionId: parentRemote,
            source: 'label',
          },
          homeDir: home,
        },
      ],
    ])

    const service = new HerdrSideChatService({
      client: makeClient({
        onMachineExec: async (opts) => {
          remoteExecs.push(opts)
          if (opts.argv?.[1] === 'sessions' && opts.argv?.[2] === 'delete') {
            return makeExecResult({
              stdout: JSON.stringify({ ok: true, deleted: true }),
            })
          }
          remoteCallIdx++
          if (remoteCallIdx === 1) {
            return makeExecResult({
              stdout: [
                JSON.stringify({ type: 'session', id: copyRemote }),
                JSON.stringify({
                  type: 'message_committed',
                  message: { role: 'assistant', content: 'Remote answer.' },
                }),
                JSON.stringify({ type: 'run_finished', status: 'completed' }),
              ].join('\n'),
            })
          }
          return new Promise<HerdrExecResult>((resolve) => {
            finishLateRemote = resolve
          })
        },
      }),
      resolveActiveBinding: async (addr) => bindings.get(addr) ?? null,
      velaAgentDir: '/tmp/vela-local-agent',
      deleteLocalVelaSideSession: async (id, parentId) => {
        localDeleted.push({ id, parentSessionId: parentId })
        return true
      },
      userDataDir: userData,
      homeDir: home,
      runLocal: async (input) => {
        localCalls.push(input)
        const isFork = input.argv.includes('--fork')
        return {
          stdout: [
            JSON.stringify({ type: 'session', id: copyLocal }),
            JSON.stringify({
              type: 'message_committed',
              message: {
                role: 'assistant',
                content: isFork ? 'Local fork answer.' : 'Local follow-up.',
              },
            }),
            JSON.stringify({ type: 'run_finished', status: 'completed' }),
          ].join('\n'),
          stderr: '',
          code: 0,
          timedOut: false,
          aborted: false,
        }
      },
    })

    // 1. Local Vela first turn + follow-up + close cleanup via host callback
    const localFirst = await service.ask({
      terminal: 't-vela-local',
      question: 'What port is used?',
      requestId: 'vl-1',
    })
    expect(localFirst.ok).toBe(true)
    if (!localFirst.ok) throw new Error('expected ok')
    expect(localFirst.answer).toBe('Local fork answer.')
    expect(localFirst.via).toBe('fork')
    expect(localFirst.thread).toBeTruthy()
    expect(localCalls[0]!.argv).toEqual([
      'vela',
      '--fork',
      parentLocal,
      '-p',
      '--mode',
      'json',
      '--no-extensions',
      '--no-approve',
      '-t',
      'read,grep,find,ls',
    ])
    expect(localCalls[0]!.env).toEqual({ VELA_DIR: '/tmp/vela-local-agent' })
    expect(localCalls[0]!.stdin).toContain('What port is used?')

    const localFollow = await service.ask({
      terminal: 't-vela-local',
      question: 'And which host?',
      requestId: 'vl-2',
      thread: localFirst.thread!,
    })
    expect(localFollow).toEqual({
      ok: true,
      answer: 'Local follow-up.',
      via: 'fork',
      thread: localFirst.thread!,
    })
    expect(localCalls[1]!.argv).toContain('--session')
    expect(localCalls[1]!.argv).toContain(copyLocal)

    await service.close(localFirst.thread!)
    expect(localDeleted).toEqual([
      { id: copyLocal, parentSessionId: parentLocal },
    ])
    expect(new SideChatLedger(userData).load()).toEqual([])

    // 2. Remote Vela first turn + close cleans up via `vela sessions delete --parent --json`
    const remoteFirst = await service.ask({
      terminal: 'buildbox/t-vela-rem',
      question: 'Check remote config',
      requestId: 'vr-1',
    })
    expect(remoteFirst.ok).toBe(true)
    if (!remoteFirst.ok) throw new Error('expected ok')
    expect(remoteFirst.answer).toBe('Remote answer.')
    expect(remoteExecs[0]!.on).toBe('buildbox')
    expect(remoteExecs[0]!.env).toBeUndefined()

    await service.close(remoteFirst.thread!)
    expect(
      remoteExecs.some(
        (c) =>
          c.on === 'buildbox' &&
          c.argv?.join(' ') ===
            `vela sessions delete ${copyRemote} --parent ${parentRemote} --json`,
      ),
    ).toBe(true)

    // 3. Remote Vela cancelled mid-flight cleans up immediately on late remote settle
    const lateAsk = service.ask({
      terminal: 'buildbox/t-vela-rem',
      question: 'Slow remote check',
      requestId: 'vr-2',
    })
    await Bun.sleep(10)
    service.cancel('vr-2')
    expect(await lateAsk).toMatchObject({
      ok: false,
      code: 'side_question_cancelled',
    })
    finishLateRemote(
      makeExecResult({
        stdout: JSON.stringify({ type: 'session', id: copyRemoteLate }),
      }),
    )
    await Bun.sleep(20)
    expect(
      remoteExecs.some(
        (c) =>
          c.on === 'buildbox' &&
          c.argv?.join(' ') ===
            `vela sessions delete ${copyRemoteLate} --parent ${parentRemote} --json`,
      ),
    ).toBe(true)
    expect(new SideChatLedger(userData).load()).toEqual([])

    service.dispose()
  })

  test('Vela side chat validates IDs, surfaces stderr on non-zero exit, and runs stateless --no-session when busy with multi-turn follow-up', async () => {
    const home = makeTempDir('vela-sc-vela-busy-home-')
    const userData = makeTempDir('vela-sc-vela-busy-ud-')
    const parentId = '20261218-160000-aaaa'
    const calls: LocalSpawnInput[] = []
    let summaryText = 'User: What DB?\n\nAssistant: Uses Postgres 16.'
    let nextResult: {
      stdout: string
      stderr: string
      code: number
    } = { stdout: '', stderr: '', code: 0 }

    const termMap = new Map<string, ResolvedActiveBinding>([
      [
        't-vela-bad-id',
        {
          terminal: makeTerminal('t-vela-bad-id', {
            engine: 'vela',
            argv: ['vela'],
            cwd: '/repo/vela',
          }),
          binding: {
            kind: 'vela-rpc',
            engine: 'vela',
            sessionId: '--help',
            source: 'label',
          },
          homeDir: home,
        },
      ],
      [
        't-vela-idle',
        {
          terminal: makeTerminal('t-vela-idle', {
            engine: 'vela',
            argv: ['vela'],
            cwd: '/repo/vela',
            status: { state: 'idle', app: 'vela' },
          }),
          binding: {
            kind: 'vela-rpc',
            engine: 'vela',
            sessionId: parentId,
            source: 'label',
          },
          homeDir: home,
        },
      ],
      [
        't-vela-working',
        {
          terminal: makeTerminal('t-vela-working', {
            engine: 'vela',
            argv: ['vela'],
            cwd: '/repo/vela',
            status: { state: 'working', app: 'vela' },
          }),
          binding: {
            kind: 'vela-rpc',
            engine: 'vela',
            sessionId: parentId,
            source: 'label',
          },
          homeDir: home,
        },
      ],
    ])

    let forkCallCount = 0
    const service = new HerdrSideChatService({
      client: makeClient({}),
      resolveActiveBinding: async (addr) => termMap.get(addr) ?? null,
      readTranscriptSummary: async () => summaryText,
      userDataDir: userData,
      homeDir: home,
      runLocal: async (input) => {
        calls.push(input)
        if (
          input.argv.includes('--fork') &&
          nextResult.stderr.includes('is running')
        ) {
          forkCallCount++
          const res = nextResult
          // Subsequent `--no-session` fallback returns a valid answer
          nextResult = {
            stdout: [
              JSON.stringify({
                type: 'message_committed',
                message: {
                  role: 'assistant',
                  content: 'Busy fallback answer.',
                },
              }),
              JSON.stringify({ type: 'run_finished', status: 'completed' }),
            ].join('\n'),
            stderr: '',
            code: 0,
          }
          return { ...res, timedOut: false, aborted: false }
        }
        return { ...nextResult, timedOut: false, aborted: false }
      },
    })

    // 1. Flag-like parentSessionId is rejected before spawning any command
    const badRes = await service.ask({
      terminal: 't-vela-bad-id',
      question: 'Check?',
      requestId: 'vb-bad',
    })
    expect(badRes).toMatchObject({ ok: false, code: 'side_question_invalid' })
    expect(calls.length).toBe(0)

    // 2. Non-zero exit without structured run_finished surfaces first meaningful stderr line
    nextResult = {
      stdout: '',
      stderr: '\nNo model available. Run `vela setup`.\nStack trace...',
      code: 1,
    }
    const errModel = await service.ask({
      terminal: 't-vela-idle',
      question: 'Check?',
      requestId: 'vb-err-1',
    })
    expect(errModel).toEqual({
      ok: false,
      code: 'side_question_failed',
      message: 'No model available. Run `vela setup`.',
    })

    nextResult = {
      stdout: '',
      stderr: 'vela: command not found',
      code: 127,
    }
    const err127 = await service.ask({
      terminal: 't-vela-idle',
      question: 'Check?',
      requestId: 'vb-err-2',
    })
    expect(err127).toEqual({
      ok: false,
      code: 'side_question_failed',
      message: 'vela: command not found',
    })

    // Structured run_finished error still takes precedence over generic stderr
    nextResult = {
      stdout: JSON.stringify({
        type: 'run_finished',
        status: 'failed',
        error: 'Rate limited',
      }),
      stderr: 'some warning on stderr',
      code: 1,
    }
    const errStructured = await service.ask({
      terminal: 't-vela-idle',
      question: 'Check?',
      requestId: 'vb-err-3',
    })
    expect(errStructured).toEqual({
      ok: false,
      code: 'side_question_failed',
      message: 'Rate limited',
    })

    // 3. Working Vela terminal skips --fork and runs stateless --no-session (`via: 'summary'`), zero cleanup ledger
    calls.length = 0
    nextResult = {
      stdout: [
        JSON.stringify({ type: 'session', id: 'ephemeral-in-mem' }),
        JSON.stringify({
          type: 'message_committed',
          message: { role: 'assistant', content: 'Uses Postgres 16.' },
        }),
        JSON.stringify({ type: 'run_finished', status: 'completed' }),
      ].join('\n'),
      stderr: '',
      code: 0,
    }
    const busyFirst = await service.ask({
      terminal: 't-vela-working',
      question: 'Which DB?',
      requestId: 'vb-work-1',
    })
    expect(busyFirst.ok).toBe(true)
    if (!busyFirst.ok) throw new Error('expected ok')
    expect(busyFirst.via).toBe('summary')
    expect(busyFirst.answer).toBe('Uses Postgres 16.')
    expect(busyFirst.thread).toBeTruthy()
    expect(calls[0]!.argv).toEqual([
      'vela',
      '--no-session',
      '-p',
      '--mode',
      'json',
      '--no-extensions',
      '--no-approve',
      '-t',
      'read,grep,find,ls',
    ])
    expect(calls[0]!.stdin).toContain('Uses Postgres 16.')
    expect(new SideChatLedger(userData).load()).toEqual([])

    // 4. Multi-turn follow-up on `via: 'summary'` thread sends refreshed summary + prior Q/A via --no-session
    nextResult = {
      stdout: [
        JSON.stringify({
          type: 'message_committed',
          message: { role: 'assistant', content: 'Port 5432.' },
        }),
        JSON.stringify({ type: 'run_finished', status: 'completed' }),
      ].join('\n'),
      stderr: '',
      code: 0,
    }
    const busyFollow = await service.ask({
      terminal: 't-vela-working',
      question: 'Which port?',
      requestId: 'vb-work-2',
      thread: busyFirst.thread!,
    })
    expect(busyFollow).toEqual({
      ok: true,
      answer: 'Port 5432.',
      via: 'summary',
      thread: busyFirst.thread!,
    })
    expect(calls[1]!.argv).toContain('--no-session')
    expect(calls[1]!.stdin).toContain('Prior side Q: Which DB?')
    expect(calls[1]!.stdin).toContain('Prior side A: Uses Postgres 16.')
    expect(calls[1]!.stdin).toContain('Which port?')

    // Closing a summary thread leaves zero cleanup calls
    const beforeClose = calls.length
    await service.close(busyFirst.thread!)
    expect(calls.length).toBe(beforeClose)

    // 5. Idle terminal whose `--fork` hits running-session race automatically falls back to `--no-session`
    calls.length = 0
    summaryText = ''
    nextResult = {
      stdout: '',
      stderr: `[fork] Session ${parentId} is running; wait for it to finish or stop it before forking`,
      code: 1,
    }
    const raceRes = await service.ask({
      terminal: 't-vela-idle',
      question: 'Quick question?',
      requestId: 'vb-race-1',
    })
    expect(forkCallCount).toBe(1)
    expect(raceRes).toMatchObject({
      ok: true,
      answer: 'Busy fallback answer.',
      via: 'summary',
    })
    expect(calls[0]!.argv).toContain('--fork')
    expect(calls[1]!.argv).toContain('--no-session')
    expect(calls[1]!.stdin).toContain('Quick question?')
    expect(new SideChatLedger(userData).load()).toEqual([])

    service.dispose()
  })

  test('deleteLocalVelaSideSession verifies full standalone ownership, never passes force, and handles missing sessions idempotently', async () => {
    const deleteCalls: Array<{ id: string; options?: { force?: boolean } }> = []
    const baseSession = (
      id: string,
      overrides: Partial<SessionRecord> = {},
    ): SessionRecord => ({
      id,
      worktreeId: null,
      projectId: null,
      kind: 'chat',
      driver: 'vela',
      externalSessionId: null,
      name: null,
      archived: false,
      model: null,
      thinkingLevel: null,
      location: { environment: 'local', cwd: '/repo' },
      leafMessageId: null,
      discoveredTools: [],
      parentSessionId: 'parent-1',
      state: 'idle',
      waitingReason: null,
      followupStreak: 0,
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
      ...overrides,
    })
    const sessions = new Map<string, SessionRecord>([
      ['child-ok', baseSession('child-ok')],
      [
        'child-wrong-parent',
        baseSession('child-wrong-parent', { parentSessionId: 'parent-other' }),
      ],
      ['child-project', baseSession('child-project', { projectId: 'proj-1' })],
      ['child-codex', baseSession('child-codex', { driver: 'codex' })],
      ['child-topic', baseSession('child-topic', { kind: 'topic' })],
      ['child-hub', baseSession('child-hub', { kind: 'hub' })],
      [
        'child-docker',
        baseSession('child-docker', {
          location: {
            environment: 'docker',
            cwd: '/workspace',
            containerName: 'vela-box',
          } as SessionRecord['location'],
        }),
      ],
      ['child-bound', baseSession('child-bound')],
    ])
    const mockRt = {
      sessions: {
        get: async (id: string) => sessions.get(id),
        delete: async (id: string, options?: { force?: boolean }) => {
          deleteCalls.push({ id, options })
          return sessions.delete(id)
        },
      },
      bindings: {
        list: async () => [{ sessionId: 'child-bound', channel: 'lark' }],
      },
    } as unknown as VelaRuntime

    // Refuses invalid IDs, parent collision, parent mismatch, project, non-vela, topic/hub, docker, and bound sessions
    for (const [id, parent] of [
      ['--help', 'parent-1'],
      ['child-ok', '--parent'],
      ['sess.1', 'parent-1'],
      ['parent-1', 'parent-1'],
      ['child-wrong-parent', 'parent-1'],
      ['child-project', 'parent-1'],
      ['child-codex', 'parent-1'],
      ['child-topic', 'parent-1'],
      ['child-hub', 'parent-1'],
      ['child-docker', 'parent-1'],
      ['child-bound', 'parent-1'],
    ] as const) {
      expect(await deleteLocalVelaSideSession(mockRt, id, parent)).toBe(false)
    }
    expect(deleteCalls).toEqual([])

    // Already missing session succeeds idempotently
    expect(
      await deleteLocalVelaSideSession(mockRt, 'already-gone', 'parent-1'),
    ).toBe(true)

    // Matching standalone Vela fork deletes without `{ force: true }`
    expect(
      await deleteLocalVelaSideSession(mockRt, 'child-ok', 'parent-1'),
    ).toBe(true)
    expect(deleteCalls).toEqual([{ id: 'child-ok', options: undefined }])
  })
})
