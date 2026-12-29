import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RemoteCheckpointExecFn } from '../src/main/herdr/checkpoints-remote.ts'
import { agyRewindRowMatches } from '../src/main/herdr/rewind-agy.ts'
import {
  cleanupRemoteForkedFile,
  discoverRemoteFileRewindPoints,
  forkRemoteJsonl,
  recoverRemotePointText,
} from '../src/main/herdr/rewind-remote.ts'
import type { HerdrExecOptions, HerdrExecResult } from '../src/shared/herdr.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function createRealPythonMachineExec(remoteHome: string): {
  machineExec: RemoteCheckpointExecFn
  calls: HerdrExecOptions[]
} {
  const calls: HerdrExecOptions[] = []
  const machineExec: RemoteCheckpointExecFn = (opts) => {
    calls.push(opts)
    return new Promise<HerdrExecResult>((resolvePromise, reject) => {
      const argv = opts.argv ?? []
      if (argv.length === 0) {
        reject(new Error('machineExec requires argv'))
        return
      }
      const started = Date.now()
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env ?? {}), HOME: remoteHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
      child.on('error', reject)
      child.on('close', (code, signal) => {
        const stdoutBytes = Buffer.concat(stdoutChunks)
        const stderrBytes = Buffer.concat(stderrChunks)
        resolvePromise({
          stdout: stdoutBytes.toString('utf8'),
          stderr: stderrBytes.toString('utf8'),
          stdoutBytes,
          stderrBytes,
          stdoutBase64: stdoutBytes.toString('base64'),
          stderrBase64: stderrBytes.toString('base64'),
          code,
          signal: signal ? 9 : null,
          truncated: false,
          timed_out: false,
          ms: Date.now() - started,
        })
      })
      if (opts.input !== undefined) child.stdin.write(opts.input)
      child.stdin.end()
    })
  }
  return { machineExec, calls }
}

function writeClaudeFile(
  remoteHome: string,
  sid: string,
  options?: { crlf?: boolean; withBigBase64?: boolean },
): { abs: string; rel: string; bigBlob: string } {
  const dir = join(remoteHome, '.claude', 'projects', '-srv-repo')
  mkdirSync(dir, { recursive: true })
  const abs = join(dir, `${sid}.jsonl`)
  const rel = `.claude/projects/-srv-repo/${sid}.jsonl`
  const bigBlob = options?.withBigBase64 ? 'A'.repeat(280 * 1024) : ''
  const sep = options?.crlf ? '\r\n' : '\n'
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      sessionId: sid,
      timestamp: '2026-12-20T10:00:00.000Z',
      message: {
        role: 'user',
        content: options?.withBigBase64
          ? [
              { type: 'text', text: 'First prompt 🚀 中文' },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: bigBlob,
                },
              },
            ]
          : 'First prompt 🚀 中文',
      },
      toolUseResult: { sessionId: '99999999-9999-4999-8999-999999999999' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'u-1',
      sessionId: sid,
      timestamp: '2026-12-20T10:00:10.000Z',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [{ type: 'text', text: 'First answer' }],
      },
    }),
    JSON.stringify({
      type: 'file-history-snapshot',
      messageId: 'u-2',
      snapshot: { messageId: 'u-2', trackedFileBackups: {} },
    }),
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue' }),
    JSON.stringify({
      type: 'user',
      uuid: 'u-2',
      parentUuid: 'a-1',
      sessionId: sid,
      timestamp: '2026-12-20T10:01:00.000Z',
      message: { role: 'user', content: 'Second prompt' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-2',
      parentUuid: 'u-2',
      sessionId: sid,
      timestamp: '2026-12-20T10:01:10.000Z',
      message: {
        id: 'msg_2',
        role: 'assistant',
        content: [{ type: 'text', text: 'Second answer' }],
      },
    }),
  ]
  writeFileSync(abs, `${lines.join(sep)}${sep}`, 'utf8')
  return { abs, rel, bigBlob }
}

function writeCodexFile(remoteHome: string, sid: string) {
  const dir = join(remoteHome, '.codex', 'sessions', '2026', '12', '20')
  mkdirSync(dir, { recursive: true })
  const name = `rollout-2026-12-20T10-00-00-${sid}.jsonl`
  const abs = join(dir, name)
  const rel = `.codex/sessions/2026/12/20/${name}`
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-20T10:00:00.000Z',
      payload: { id: sid, session_id: sid, cwd: '/srv/repo' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-20T10:00:01.000Z',
      payload: { type: 'task_started' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-20T10:00:02.000Z',
      payload: { type: 'user_message', message: 'Codex turn 1' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-20T10:00:05.000Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex reply 1' }],
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-20T10:01:00.000Z',
      payload: { type: 'task_started' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-20T10:01:01.000Z',
      payload: { type: 'user_message', message: 'Codex turn 2' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-20T10:01:05.000Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex reply 2' }],
      },
    }),
  ]
  writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')
  return { abs, rel }
}

function writePiFile(remoteHome: string, sid: string) {
  const dir = join(remoteHome, '.pi', 'agent', 'sessions', '--srv-repo--')
  mkdirSync(dir, { recursive: true })
  const name = `2026-12-20T10-00-00-000Z_${sid}.jsonl`
  const abs = join(dir, name)
  const rel = `.pi/agent/sessions/--srv-repo--/${name}`
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sid,
      timestamp: '2026-12-20T10:00:00.000Z',
      cwd: '/srv/repo',
    }),
    JSON.stringify({
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: '2026-12-20T10:00:01.000Z',
      message: { role: 'user', content: 'Pi turn 1' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'e2',
      parentId: 'e1',
      timestamp: '2026-12-20T10:00:05.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Pi reply 1' }],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'e-abandoned',
      parentId: 'e1',
      timestamp: '2026-12-20T10:00:06.000Z',
      message: { role: 'user', content: 'Abandoned sibling' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'e3',
      parentId: 'e2',
      timestamp: '2026-12-20T10:01:00.000Z',
      message: { role: 'user', content: 'Pi turn 2' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'e4',
      parentId: 'e3',
      timestamp: '2026-12-20T10:01:05.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Pi reply 2' }],
      },
    }),
  ]
  writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')
  return { abs, rel }
}

function writeAgyFile(remoteHome: string, sid: string) {
  const dir = join(
    remoteHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    sid,
    '.system_generated',
    'logs',
  )
  mkdirSync(dir, { recursive: true })
  const abs = join(dir, 'transcript.jsonl')
  const rel = `.gemini/antigravity-cli/brain/${sid}/.system_generated/logs/transcript.jsonl`
  const lines = [
    JSON.stringify({
      type: 'USER_INPUT',
      step_index: 1,
      status: 'DONE',
      created_at: '2026-12-20T10:00:00.000Z',
      content: '<USER_REQUEST>Agy remote turn 1</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      status: 'DONE',
      created_at: '2026-12-20T10:00:10.000Z',
      content: 'Agy remote reply 1',
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      step_index: 3,
      status: 'DONE',
      created_at: '2026-12-20T10:01:00.000Z',
      content: '<USER_REQUEST>Agy remote turn 2</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 4,
      status: 'DONE',
      created_at: '2026-12-20T10:01:10.000Z',
      content: 'Agy remote reply 2',
    }),
  ]
  writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')
  return { abs, rel }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Remote transcript discovery, atomic forking, security & cleanup', () => {
  test('discovers all 4 engines (line & byte mode, UTF-8 + CRLF, oversized compaction, budget & truncation error)', async () => {
    const remoteHome = makeTempDir('vela-remote-disc-home-')
    const { machineExec } = createRealPythonMachineExec(remoteHome)

    const claudeSid = '11111111-1111-4111-8111-111111111111'
    const codexSid = '22222222-2222-4222-8222-222222222222'
    const piSid = '33333333-3333-4333-8333-333333333333'
    const agySid = '44444444-4444-4444-8444-444444444444'

    const claude = writeClaudeFile(remoteHome, claudeSid, {
      crlf: true,
      withBigBase64: true,
    })
    const codex = writeCodexFile(remoteHome, codexSid)
    const pi = writePiFile(remoteHome, piSid)
    const agy = writeAgyFile(remoteHome, agySid)

    // Claude: line mode & byte mode both preserve UTF-8 prompt, entryId, and exact byte offset after oversized >256 KiB base64 line.
    const rawClaudeBytes = readFileSync(claude.abs)
    const expectedTurn2Offset = rawClaudeBytes.indexOf(
      Buffer.from('"uuid":"u-2"'),
    )
    const expectedTurn2LineStart =
      rawClaudeBytes.lastIndexOf(0x0a, expectedTurn2Offset) + 1

    const claudeLine = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'claude',
      sessionId: claudeSid,
      filePath: claude.rel,
      idMode: 'line',
    })
    expect(claudeLine.points.map((p) => p.text)).toEqual([
      'First prompt 🚀 中文',
      'Second prompt',
    ])
    expect(claudeLine.points[0]!.id).toBe(`claude:${claudeSid}:L1`)
    expect(claudeLine.points[1]!.id).toBe(`claude:${claudeSid}:L5`)
    expect(claudeLine.points[1]!.entryId).toBe('u-2')
    expect(claudeLine.points[1]!.byteOffset).toBe(expectedTurn2LineStart)
    expect(claudeLine.points[0]!.textTruncated).toBeUndefined()
    expect(claudeLine.rawLines[0]!).toContain('[omitted large content]')

    const claudeByte = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'claude',
      sessionId: claudeSid,
      filePath: claude.rel,
      idMode: 'byte',
    })
    expect(claudeByte.points[1]!.id).toBe(
      `claude:${claudeSid}:L${expectedTurn2LineStart + 1}`,
    )

    // Codex, Pi, Agy discovery in line mode.
    const codexDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'codex',
      sessionId: codexSid,
      filePath: codex.rel,
    })
    expect(codexDisc.points.map((p) => p.text)).toEqual([
      'Codex turn 1',
      'Codex turn 2',
    ])

    const piDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'pi',
      sessionId: piSid,
      filePath: pi.rel,
    })
    expect(piDisc.points.map((p) => p.entryId)).toEqual(['e1', 'e3'])

    const agyDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'agy',
      sessionId: agySid,
      filePath: agy.rel,
    })
    expect(agyDisc.points.map((p) => p.text)).toEqual([
      'Agy remote turn 1',
      'Agy remote turn 2',
    ])

    // Response-budget compaction preserves all user turns & parent links when non-user tool outputs exceed budget.
    const bigSid = '55555555-5555-4555-8555-555555555555'
    const bigPath = join(
      remoteHome,
      '.claude',
      'projects',
      '-srv-repo',
      `${bigSid}.jsonl`,
    )
    const bigToolOutput = 'Z'.repeat(24 * 1024)
    const bigLines = [
      JSON.stringify({
        type: 'user',
        uuid: 'bu-1',
        sessionId: bigSid,
        timestamp: '2026-12-20T10:00:00.000Z',
        message: { role: 'user', content: 'Budget turn 1' },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'btr-1',
        parentUuid: 'bu-1',
        sessionId: bigSid,
        timestamp: '2026-12-20T10:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: bigToolOutput },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'ba-1',
        parentUuid: 'btr-1',
        sessionId: bigSid,
        timestamp: '2026-12-20T10:00:10.000Z',
        message: {
          id: 'bm_1',
          role: 'assistant',
          content: [{ type: 'text', text: bigToolOutput }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'ba-2',
        parentUuid: 'ba-1',
        sessionId: bigSid,
        timestamp: '2026-12-20T10:00:20.000Z',
        message: {
          id: 'bm_2',
          role: 'assistant',
          content: [{ type: 'text', text: bigToolOutput }],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'bu-2',
        parentUuid: 'ba-2',
        sessionId: bigSid,
        timestamp: '2026-12-20T10:01:00.000Z',
        message: { role: 'user', content: 'Budget turn 2' },
      }),
    ]
    writeFileSync(bigPath, `${bigLines.join('\n')}\n`, 'utf8')
    const budgetDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'claude',
      sessionId: bigSid,
      filePath: `.claude/projects/-srv-repo/${bigSid}.jsonl`,
      maxResponseBytes: 65_536,
    })
    expect(budgetDisc.points.map((p) => p.text)).toEqual([
      'Budget turn 1',
      'Budget turn 2',
    ])
    expect(budgetDisc.points[1]!.entryId).toBe('bu-2')

    // Truncated response from machineExec fails loudly.
    const truncatedExec: RemoteCheckpointExecFn = async () => ({
      stdout: '{}',
      stderr: '',
      stdoutBytes: Buffer.from('{}'),
      stderrBytes: Buffer.alloc(0),
      stdoutBase64: Buffer.from('{}').toString('base64'),
      stderrBase64: '',
      code: 0,
      signal: null,
      truncated: true,
      timed_out: false,
      ms: 1,
    })
    await expect(
      discoverRemoteFileRewindPoints({
        machineExec: truncatedExec,
        machine: 'devbox',
        engine: 'claude',
        sessionId: claudeSid,
        filePath: claude.rel,
      }),
    ).rejects.toThrow(/truncated/i)
  })

  test('atomically forks claude, codex, pi with 0o600 perms, preserves full oversized lines, enforces security, and cleans up orphans', async () => {
    const outer = makeTempDir('vela-remote-fork-sec-')
    const remoteHome = join(outer, 'home')
    mkdirSync(remoteHome, { recursive: true })
    const secret = join(outer, 'secret.jsonl')
    writeFileSync(secret, '{"secret":true}\n', 'utf8')

    const { machineExec } = createRealPythonMachineExec(remoteHome)
    const claudeSid = 'aaaa1111-1111-4111-8111-111111111111'
    const codexSid = 'bbbb2222-2222-4222-8222-222222222222'
    const piSid = 'cccc3333-3333-4333-8333-333333333333'

    const claude = writeClaudeFile(remoteHome, claudeSid, {
      withBigBase64: true,
    })
    const codex = writeCodexFile(remoteHome, codexSid)
    const pi = writePiFile(remoteHome, piSid)
    const claudeOrig = readFileSync(claude.abs, 'utf8')

    // 1. Claude fork: 0o600 perms, rewritten top-level sessionId, nested untouched, full base64 preserved, pre-prompt metadata stripped.
    const claudeDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'claude',
      sessionId: claudeSid,
      filePath: claude.rel,
    })
    const forkedClaude = await forkRemoteJsonl({
      machineExec,
      machine: 'devbox',
      engine: 'claude',
      sourcePath: claude.rel,
      cutByteOffset: claudeDisc.points[1]!.byteOffset,
      newSessionId: 'aaaa9999-9999-4999-8999-999999999999',
    })
    expect(statSync(forkedClaude.file).mode & 0o777).toBe(0o600)
    const claudeForkText = readFileSync(forkedClaude.file, 'utf8')
    expect(claudeForkText).toContain(claude.bigBlob)
    expect(claudeForkText).toContain(
      '"sessionId":"aaaa9999-9999-4999-8999-999999999999"',
    )
    expect(claudeForkText).toContain(
      '"toolUseResult":{"sessionId":"99999999-9999-4999-8999-999999999999"}',
    )
    expect(claudeForkText).not.toContain('Second prompt')
    expect(claudeForkText).not.toContain('file-history-snapshot')
    expect(readFileSync(claude.abs, 'utf8')).toBe(claudeOrig)

    // 2. Codex fork: 0o600 perms, cuts before 2nd task_started, rewrites id & session_id, YYYY/MM/DD rollout layout.
    const codexDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'codex',
      sessionId: codexSid,
      filePath: codex.rel,
    })
    const forkedCodex = await forkRemoteJsonl({
      machineExec,
      machine: 'devbox',
      engine: 'codex',
      sourcePath: codex.rel,
      cutByteOffset: codexDisc.points[1]!.byteOffset,
      newSessionId: 'bbbb9999-9999-4999-8999-999999999999',
      now: new Date(2026, 11, 21, 9, 15, 0),
    })
    expect(statSync(forkedCodex.file).mode & 0o777).toBe(0o600)
    expect(forkedCodex.file).toContain(
      '/2026/12/21/rollout-2026-12-21T09-15-00-bbbb9999-9999-4999-8999-999999999999.jsonl',
    )
    const codexLines = readFileSync(forkedCodex.file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(codexLines.length).toBe(4)
    expect(codexLines[0].payload.id).toBe(
      'bbbb9999-9999-4999-8999-999999999999',
    )
    expect(codexLines[0].payload.session_id).toBe(
      'bbbb9999-9999-4999-8999-999999999999',
    )

    // 3. Pi fork: 0o600 perms, cloned header + parentId ancestor chain excluding abandoned sibling, sessionArg === file.
    const forkedPi = await forkRemoteJsonl({
      machineExec,
      machine: 'devbox',
      engine: 'pi',
      sourcePath: pi.rel,
      targetEntryId: 'e3',
      includeTarget: false,
      newSessionId: 'cccc9999-9999-4999-8999-999999999999',
      now: new Date('2026-12-21T09:20:00.000Z'),
    })
    expect(statSync(forkedPi.file).mode & 0o777).toBe(0o600)
    expect(forkedPi.sessionArg).toBe(forkedPi.file)
    const piForkText = readFileSync(forkedPi.file, 'utf8')
    expect(piForkText).toContain('Pi turn 1')
    expect(piForkText).toContain('Pi reply 1')
    expect(piForkText).not.toContain('Abandoned sibling')
    expect(piForkText).not.toContain('Pi turn 2')

    // 4. Cleanup unlinks valid forked file and is idempotent when already gone.
    expect(
      await cleanupRemoteForkedFile({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        filePath: forkedClaude.file,
      }),
    ).toEqual({ removed: true })
    expect(existsSync(forkedClaude.file)).toBe(false)
    expect(
      await cleanupRemoteForkedFile({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        filePath: forkedClaude.file,
      }),
    ).toEqual({ removed: false })

    // 5. Security rejections: traversal, outside root, invalid newSessionId, symlinked file/dir, hardlink.
    await expect(
      discoverRemoteFileRewindPoints({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        sessionId: claudeSid,
        filePath: '.claude/projects/../../secret.jsonl',
      }),
    ).rejects.toThrow()
    await expect(
      discoverRemoteFileRewindPoints({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        sessionId: claudeSid,
        filePath: secret,
      }),
    ).rejects.toThrow()
    await expect(
      forkRemoteJsonl({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        sourcePath: claude.rel,
        cutByteOffset: 10,
        newSessionId: '../escape',
      }),
    ).rejects.toThrow()

    const claudeProjDir = join(remoteHome, '.claude', 'projects', '-srv-repo')
    symlinkSync(secret, join(claudeProjDir, 'sym.jsonl'))
    await expect(
      discoverRemoteFileRewindPoints({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        sessionId: claudeSid,
        filePath: '.claude/projects/-srv-repo/sym.jsonl',
      }),
    ).rejects.toThrow()
    await expect(
      cleanupRemoteForkedFile({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        filePath: '.claude/projects/-srv-repo/sym.jsonl',
      }),
    ).rejects.toThrow()

    symlinkSync(outer, join(remoteHome, '.claude', 'projects', 'sym-parent'))
    await expect(
      discoverRemoteFileRewindPoints({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        sessionId: claudeSid,
        filePath: '.claude/projects/sym-parent/secret.jsonl',
      }),
    ).rejects.toThrow()

    linkSync(secret, join(claudeProjDir, 'hard.jsonl'))
    await expect(
      discoverRemoteFileRewindPoints({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        sessionId: claudeSid,
        filePath: '.claude/projects/-srv-repo/hard.jsonl',
      }),
    ).rejects.toThrow()
    await expect(
      cleanupRemoteForkedFile({
        machineExec,
        machine: 'devbox',
        engine: 'claude',
        filePath: '.claude/projects/-srv-repo/hard.jsonl',
      }),
    ).rejects.toThrow()
    expect(existsSync(secret)).toBe(true)

    // 6. Invalid machine names fail loudly BEFORE invoking machineExec.
    const { machineExec: guardedExec, calls: guardedCalls } =
      createRealPythonMachineExec(remoteHome)
    for (const badMachine of ['devbox;id', '-flag', 'box\nfoo']) {
      await expect(
        discoverRemoteFileRewindPoints({
          machineExec: guardedExec,
          machine: badMachine,
          engine: 'claude',
          sessionId: claudeSid,
          filePath: claude.rel,
        }),
      ).rejects.toThrow(TypeError)
      await expect(
        forkRemoteJsonl({
          machineExec: guardedExec,
          machine: badMachine,
          engine: 'claude',
          sourcePath: claude.rel,
          cutByteOffset: 10,
        }),
      ).rejects.toThrow(TypeError)
      await expect(
        cleanupRemoteForkedFile({
          machineExec: guardedExec,
          machine: badMachine,
          engine: 'claude',
          filePath: claude.rel,
        }),
      ).rejects.toThrow(TypeError)
    }
    expect(guardedCalls.length).toBe(0)
  })

  test('Pass 2 compaction preserves Claude sidechain filtering, Codex rollback/agent_message, pi compaction, and agy long USER_INPUT prefix', async () => {
    const remoteHome = makeTempDir('vela-remote-pass2-')
    const { machineExec } = createRealPythonMachineExec(remoteHome)
    const filler = 'X'.repeat(1800)

    // 1. Claude: >64 KiB transcript triggering Pass 2 with a trailing `isSidechain: true` branch must NOT wipe main turns!
    const claudeSid = 'dddd1111-1111-4111-8111-111111111111'
    const claudeDir = join(remoteHome, '.claude', 'projects', '-srv-repo')
    mkdirSync(claudeDir, { recursive: true })
    const claudeLines: string[] = [
      JSON.stringify({
        type: 'user',
        uuid: 'main-u1',
        parentUuid: null,
        sessionId: claudeSid,
        timestamp: '2026-12-20T10:00:00.000Z',
        message: { role: 'user', content: 'Main turn 1' },
      }),
    ]
    let prev = 'main-u1'
    for (let i = 0; i < 45; i++) {
      const id = `main-a-${i}`
      claudeLines.push(
        JSON.stringify({
          type: 'assistant',
          uuid: id,
          parentUuid: prev,
          sessionId: claudeSid,
          timestamp: '2026-12-20T10:00:05.000Z',
          message: {
            id: `m-${i}`,
            role: 'assistant',
            content: [{ type: 'text', text: `${filler}-${i}` }],
          },
        }),
      )
      prev = id
    }
    claudeLines.push(
      JSON.stringify({
        type: 'user',
        uuid: 'main-u2',
        parentUuid: prev,
        sessionId: claudeSid,
        timestamp: '2026-12-20T10:01:00.000Z',
        message: { role: 'user', content: 'Main turn 2' },
      }),
      // Trailing sidechain leaf off an unrelated parent must NEVER hijack walkActiveParentChain.
      JSON.stringify({
        type: 'user',
        uuid: 'side-u1',
        parentUuid: null,
        isSidechain: true,
        sessionId: claudeSid,
        timestamp: '2026-12-20T10:02:00.000Z',
        message: { role: 'user', content: 'Sidechain prompt' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'side-a1',
        parentUuid: 'side-u1',
        isSidechain: true,
        sessionId: claudeSid,
        timestamp: '2026-12-20T10:02:05.000Z',
        message: {
          id: 'side-m1',
          role: 'assistant',
          content: [{ type: 'text', text: filler }],
        },
      }),
    )
    writeFileSync(
      join(claudeDir, `${claudeSid}.jsonl`),
      `${claudeLines.join('\n')}\n`,
      'utf8',
    )
    const claudeDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'claude',
      sessionId: claudeSid,
      filePath: `.claude/projects/-srv-repo/${claudeSid}.jsonl`,
      maxResponseBytes: 65_536,
    })
    expect(claudeDisc.points.map((p) => p.text)).toEqual([
      'Main turn 1',
      'Main turn 2',
    ])

    // 2. Codex: Pass 2 preserves `thread_rolled_back` (no resurrection) and `event_msg/agent_message` timestamps.
    const codexSid = 'eeee2222-2222-4222-8222-222222222222'
    const codexDir = join(remoteHome, '.codex', 'sessions', '2026', '12', '20')
    mkdirSync(codexDir, { recursive: true })
    const codexLines: string[] = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-20T10:00:00.000Z',
        payload: { id: codexSid, cwd: '/srv/repo' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-20T10:00:01.000Z',
        payload: { type: 'user_message', message: 'Codex kept turn 1' },
      }),
    ]
    for (let i = 0; i < 45; i++) {
      codexLines.push(
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-20T10:00:10.000Z',
          payload: { type: 'agent_message', message: `${filler}-${i}` },
        }),
      )
    }
    codexLines.push(
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-20T10:00:30.000Z',
        payload: { type: 'user_message', message: 'Codex rolled back turn' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-20T10:00:35.000Z',
        payload: { type: 'agent_message', message: 'Rolled back reply' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-20T10:00:40.000Z',
        payload: { type: 'thread_rolled_back', num_turns: 1 },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-20T10:01:00.000Z',
        payload: { type: 'user_message', message: 'Codex kept turn 2' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-20T10:01:10.000Z',
        payload: { type: 'agent_message', message: 'Final answer' },
      }),
    )
    const codexName = `rollout-2026-12-20T10-00-00-${codexSid}.jsonl`
    writeFileSync(
      join(codexDir, codexName),
      `${codexLines.join('\n')}\n`,
      'utf8',
    )
    const codexDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'codex',
      sessionId: codexSid,
      filePath: `.codex/sessions/2026/12/20/${codexName}`,
      maxResponseBytes: 65_536,
    })
    expect(codexDisc.points.map((p) => p.text)).toEqual([
      'Codex kept turn 1',
      'Codex kept turn 2',
    ])
    expect(codexDisc.points[0]!.activityAfterMs).toBe(
      Date.parse('2026-12-20T10:00:10.000Z'),
    )
    expect(codexDisc.points[1]!.activityBeforeMs).toBe(
      Date.parse('2026-12-20T10:00:10.000Z'),
    )
    expect(codexDisc.points[1]!.activityAfterMs).toBe(
      Date.parse('2026-12-20T10:01:10.000Z'),
    )

    // 3. pi: Pass 2 preserves `type: "compaction"` with `firstKeptEntryId` so pre-compaction turns do NOT resurrect!
    const piSid = 'ffff3333-3333-4333-8333-333333333333'
    const piDir = join(remoteHome, '.pi', 'agent', 'sessions', '--srv-repo--')
    mkdirSync(piDir, { recursive: true })
    const piLines: string[] = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: piSid,
        timestamp: '2026-12-20T10:00:00.000Z',
        cwd: '/srv/repo',
      }),
      JSON.stringify({
        type: 'message',
        id: 'p-u1',
        parentId: null,
        timestamp: '2026-12-20T10:00:01.000Z',
        message: { role: 'user', content: 'Compacted old turn' },
      }),
    ]
    let piPrev = 'p-u1'
    for (let i = 0; i < 45; i++) {
      const id = `p-a-${i}`
      piLines.push(
        JSON.stringify({
          type: 'message',
          id,
          parentId: piPrev,
          timestamp: '2026-12-20T10:00:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `${filler}-${i}` }],
          },
        }),
      )
      piPrev = id
    }
    piLines.push(
      JSON.stringify({
        type: 'message',
        id: 'p-u2',
        parentId: piPrev,
        timestamp: '2026-12-20T10:01:00.000Z',
        message: { role: 'user', content: 'Kept turn after compaction' },
      }),
      JSON.stringify({
        type: 'compaction',
        id: 'p-cmp',
        parentId: 'p-u2',
        firstKeptEntryId: 'p-u2',
        timestamp: '2026-12-20T10:01:05.000Z',
        summary: filler,
      }),
      JSON.stringify({
        type: 'message',
        id: 'p-a-final',
        parentId: 'p-cmp',
        timestamp: '2026-12-20T10:01:10.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Final pi reply' }],
        },
      }),
    )
    const piName = `2026-12-20T10-00-00-000Z_${piSid}.jsonl`
    writeFileSync(join(piDir, piName), `${piLines.join('\n')}\n`, 'utf8')
    const piDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'pi',
      sessionId: piSid,
      filePath: `.pi/agent/sessions/--srv-repo--/${piName}`,
      maxResponseBytes: 65_536,
    })
    expect(piDisc.points.map((p) => p.text)).toEqual([
      'Kept turn after compaction',
    ])

    // 4. agy: >16 KiB & >256 KiB USER_INPUT retains leading prefix inside <USER_REQUEST> so agyRewindRowMatches succeeds!
    const agySid = 'aaaa4444-4444-4444-8444-444444444444'
    const agyDir = join(
      remoteHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      agySid,
      '.system_generated',
      'logs',
    )
    mkdirSync(agyDir, { recursive: true })
    const prefix = 'UniquePrefixForAgyRowMatch verify long prompt handling'
    const fullAgyPrompt = `${prefix} ${'Q'.repeat(280 * 1024)}`
    const agyLines = [
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 1,
        status: 'DONE',
        created_at: '2026-12-20T10:00:00.000Z',
        content: `<USER_REQUEST>${fullAgyPrompt}</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        status: 'DONE',
        created_at: '2026-12-20T10:00:10.000Z',
        content: 'Agy long reply',
      }),
    ]
    writeFileSync(
      join(agyDir, 'transcript.jsonl'),
      `${agyLines.join('\n')}\n`,
      'utf8',
    )
    const agyRel = `.gemini/antigravity-cli/brain/${agySid}/.system_generated/logs/transcript.jsonl`
    const agyDisc = await discoverRemoteFileRewindPoints({
      machineExec,
      machine: 'devbox',
      engine: 'agy',
      sessionId: agySid,
      filePath: agyRel,
    })
    expect(agyDisc.points.length).toBe(1)
    expect(agyDisc.points[0]!.textTruncated).toBe(true)
    expect(agyDisc.points[0]!.text.startsWith(prefix)).toBe(true)
    expect(
      agyRewindRowMatches(
        'UniquePrefixForAgyRowMatch verify long…',
        agyDisc.points[0]!.text,
      ),
    ).toBe(true)
    const recoveredAgy = await recoverRemotePointText({
      machine: 'devbox',
      machineExec,
      engine: 'agy',
      sessionId: agySid,
      filePath: agyRel,
      point: agyDisc.points[0]!,
    })
    expect(recoveredAgy).toBe(fullAgyPrompt)
  })
})
