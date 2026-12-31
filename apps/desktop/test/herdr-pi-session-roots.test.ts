import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveSessionBinding } from '../src/main/herdr/binding.ts'
import {
  allowedRootPath,
  assertUnderAllowedRoot,
  encodeClaudeCwd,
  encodePiCwd,
} from '../src/main/herdr/parsers/normalize.ts'
import {
  createClientIO,
  withTerminalTranscriptIO,
} from '../src/main/herdr/transcript-store/io.ts'
import { buildPendingTranscriptState } from '../src/renderer/herdr/herdr-transcript.tsx'
import { unwrapHerdrShellArgv } from '../src/shared/herdr-helpers.ts'
import {
  createTempDirTracker,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

const tempDirs = createTempDirTracker()
afterEach(() => tempDirs.cleanup())
const makeTempDir = (prefix: string) =>
  tempDirs.makeTempDir(prefix, { realpath: true })

function makeMockClient() {
  return {
    fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
    machineExec: async () => {
      throw new Error('local test should not invoke machineExec')
    },
  }
}

describe('P2-5: pi custom session dirs, 3-arg sh -c unwrapping, --no-session, and 5-engine sibling roots', () => {
  test('unwrapHerdrShellArgv unwraps 3-arg sh/bash/zsh -c single commands while leaving compound shell scripts intact', () => {
    expect(
      unwrapHerdrShellArgv([
        '/bin/sh',
        '-c',
        'pi --session-dir "/tmp/my pi" --session-id abc-123',
      ]),
    ).toEqual(['pi', '--session-dir', '/tmp/my pi', '--session-id', 'abc-123'])

    expect(
      unwrapHerdrShellArgv([
        'bash',
        '-lc',
        'exec claude --no-session-persistence',
      ]),
    ).toEqual(['claude', '--no-session-persistence'])

    expect(
      unwrapHerdrShellArgv(['zsh', '-c', 'PI_CODING_AGENT_DIR=/custom pi']),
    ).toEqual(['pi'])

    // Compound commands with shell operators and plain non-agent commands must NOT be unwrapped.
    const compound = ['sh', '-c', 'cd /tmp && pi --no-session']
    expect(unwrapHerdrShellArgv(compound)).toEqual(compound)
    const plainShellCmd = ['sh', '-c', 'echo hi']
    expect(unwrapHerdrShellArgv(plainShellCmd)).toEqual(plainShellCmd)
    expect(
      unwrapHerdrShellArgv(['sh', '-c', 'node /opt/bin/pi --no-session']),
    ).toEqual(['node', '/opt/bin/pi', '--no-session'])
  })

  test('pi --no-session short-circuits to session_not_saved instead of awaiting_transcript even for live GUI launches and sh -c wrappers', async () => {
    const home = makeTempDir('vela-pi-nosess-')
    const io = createClientIO(makeMockClient(), home)

    const directTerminal = makeBaseTerminal({
      address: 't-pi-nosess',
      engine: 'pi',
      cwd: home,
      state: 'live',
      argv: ['pi', '--no-session'],
      foreground: {
        pid: 4242,
        name: 'pi',
        argv: ['pi', '--no-session'],
        cwd: home,
      },
      labels: { 'vela.gui': '1' },
    })
    const directBinding = await resolveSessionBinding({
      terminal: directTerminal,
      io,
    })
    expect(directBinding).toEqual({
      kind: 'unbound',
      engine: 'pi',
      reason: 'session_not_saved',
    })
    expect(buildPendingTranscriptState(directTerminal)).toBeNull()

    const wrappedTerminal = makeBaseTerminal({
      address: 't-pi-nosess-sh',
      engine: null,
      status: null,
      cwd: home,
      state: 'live',
      argv: ['/bin/sh', '-c', 'pi --no-session'],
      foreground: null,
      labels: { 'vela.gui': '1' },
    })
    const wrappedBinding = await resolveSessionBinding({
      terminal: wrappedTerminal,
      io,
    })
    expect(wrappedBinding).toEqual({
      kind: 'unbound',
      engine: 'pi',
      reason: 'session_not_saved',
    })
    expect(buildPendingTranscriptState(wrappedTerminal)).toBeNull()
  })

  test('resolves pi session files under --session-dir and --agent-dir in allowedRootPath and resolveSessionBinding', async () => {
    const home = makeTempDir('vela-pi-custom-dir-')
    const workdir = join(home, 'workspace')
    const customSessionDir = join(home, 'custom-pi-sessions')
    const customAgentDir = join(home, 'custom-pi-agent')
    mkdirSync(workdir, { recursive: true })

    const encodedCwd = encodePiCwd(workdir)
    const sid1 = '11111111-2222-3333-4444-555555555555'
    const sessionFile1 = join(
      customSessionDir,
      encodedCwd,
      `2026-12-31T10-00-00-000Z_${sid1}.jsonl`,
    )
    mkdirSync(join(customSessionDir, encodedCwd), { recursive: true })
    writeFileSync(
      sessionFile1,
      `${JSON.stringify({ type: 'session', id: sid1, cwd: workdir })}\n`,
      'utf8',
    )

    const sid2 = '66666666-7777-8888-9999-aaaaaaaaaaaa'
    const sessionFile2 = join(
      customAgentDir,
      'sessions',
      encodedCwd,
      `2026-12-31T10-00-00-000Z_${sid2}.jsonl`,
    )
    mkdirSync(join(customAgentDir, 'sessions', encodedCwd), { recursive: true })
    writeFileSync(
      sessionFile2,
      `${JSON.stringify({ type: 'session', id: sid2, cwd: workdir })}\n`,
      'utf8',
    )

    const io = createClientIO(makeMockClient(), home)

    const termWithSessionDir = makeBaseTerminal({
      address: 't-pi-sdir',
      engine: 'pi',
      cwd: workdir,
      state: 'live',
      argv: ['pi', '--session-dir', customSessionDir, '--session-id', sid1],
      foreground: {
        pid: 5001,
        name: 'pi',
        argv: ['pi', '--session-dir', customSessionDir, '--session-id', sid1],
        cwd: workdir,
      },
      labels: {},
    })
    const bound1 = await resolveSessionBinding({
      terminal: termWithSessionDir,
      io,
    })
    expect(bound1.kind).toBe('file')
    if (bound1.kind === 'file') {
      expect(bound1.engine).toBe('pi')
      expect(bound1.sessionId).toBe(sid1)
      expect(bound1.path).toBe(sessionFile1)
    }

    const termWithAgentDir = makeBaseTerminal({
      address: 't-pi-adir',
      engine: null,
      status: null,
      cwd: workdir,
      state: 'live',
      argv: [
        'sh',
        '-c',
        `pi --agent-dir "${customAgentDir}" --session ${sid2}`,
      ],
      foreground: null,
      labels: {},
    })
    const bound2 = await resolveSessionBinding({
      terminal: termWithAgentDir,
      io,
    })
    expect(bound2.kind).toBe('file')
    if (bound2.kind === 'file') {
      expect(bound2.engine).toBe('pi')
      expect(bound2.sessionId).toBe(sid2)
      expect(bound2.path).toBe(sessionFile2)
    }
  })

  test('sibling audit: claude --no-session-persistence short-circuits to session_not_saved, and CODEX_HOME + CLAUDE_CONFIG_DIR work in allowedRootPath & binding', async () => {
    const home = makeTempDir('vela-sibling-roots-')
    const workdir = join(home, 'repo')
    const customCodexHome = join(home, 'my-codex')
    const customClaudeDir = join(home, 'my-claude')
    mkdirSync(workdir, { recursive: true })

    // 1. claude --no-session-persistence -> session_not_saved
    const baseIo = createClientIO(makeMockClient(), home)
    const claudeNoPersist = makeBaseTerminal({
      address: 't-claude-nopersist',
      cwd: workdir,
      state: 'live',
      argv: ['claude', '--no-session-persistence'],
      foreground: {
        pid: 6001,
        name: 'claude',
        argv: ['claude', '--no-session-persistence'],
        cwd: workdir,
      },
      labels: { 'vela.gui': '1' },
    })
    const noPersistBinding = await resolveSessionBinding({
      terminal: claudeNoPersist,
      io: baseIo,
    })
    expect(noPersistBinding).toEqual({
      kind: 'unbound',
      engine: 'claude',
      reason: 'session_not_saved',
    })
    expect(buildPendingTranscriptState(claudeNoPersist)).toBeNull()

    // 2. CODEX_HOME passes through createClientIO -> resolveSessionBinding
    const codexSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const codexFile = join(
      customCodexHome,
      'sessions',
      '2026',
      '12',
      '31',
      `rollout-2026-12-31T10-00-00-${codexSid}.jsonl`,
    )
    mkdirSync(join(customCodexHome, 'sessions', '2026', '12', '31'), {
      recursive: true,
    })
    writeFileSync(
      codexFile,
      `${JSON.stringify({ type: 'session_meta', payload: { id: codexSid, cwd: workdir } })}\n`,
      'utf8',
    )
    const codexIo = createClientIO(
      makeMockClient(),
      home,
      undefined,
      customCodexHome,
    )
    const codexTerminal = makeBaseTerminal({
      address: 't-codex-home',
      engine: 'codex',
      cwd: workdir,
      state: 'live',
      argv: ['codex', 'resume', codexSid],
      foreground: {
        pid: 6002,
        name: 'codex',
        argv: ['codex', 'resume', codexSid],
        cwd: workdir,
      },
      labels: {},
    })
    const codexBound = await resolveSessionBinding({
      terminal: codexTerminal,
      io: codexIo,
    })
    expect(codexBound.kind).toBe('file')
    if (codexBound.kind === 'file') {
      expect(codexBound.path).toBe(codexFile)
    }

    // 3. CLAUDE_CONFIG_DIR works in allowedRootPath & assertUnderAllowedRoot
    const claudeSid = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
    const claudeFile = join(
      customClaudeDir,
      'projects',
      encodeClaudeCwd(workdir),
      `${claudeSid}.jsonl`,
    )
    mkdirSync(join(customClaudeDir, 'projects', encodeClaudeCwd(workdir)), {
      recursive: true,
    })
    writeFileSync(
      claudeFile,
      '{"type":"user","message":{"role":"user","content":"hi"}}\n',
      'utf8',
    )
    expect(
      allowedRootPath('claude', home, undefined, undefined, {
        claudeConfigDir: customClaudeDir,
      }),
    ).toBe(join(customClaudeDir, 'projects'))
    expect(
      assertUnderAllowedRoot('claude', claudeFile, home, {
        claudeConfigDir: customClaudeDir,
        verifyLocal: true,
      }),
    ).toBe(claudeFile)
  })

  test('withTerminalTranscriptIO preserves inherited PI_CODING_AGENT_SESSION_DIR precedence over default settings.json', async () => {
    const home = makeTempDir('vela-pi-env-precedence-')
    const workdir = join(home, 'workspace')
    const envSessionDir = join(home, 'env-pi-sessions')
    const settingsSessionDir = join(home, 'settings-pi-sessions')
    const flagSessionDir = join(home, 'flag-pi-sessions')
    const otherAgentDir = join(home, 'other-pi-agent')
    mkdirSync(workdir, { recursive: true })
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ sessionDir: settingsSessionDir }),
      'utf8',
    )

    const encodedCwd = encodePiCwd(workdir)
    const sid = '77777777-8888-9999-aaaa-bbbbbbbbbbbb'
    const envSessionFile = join(
      envSessionDir,
      encodedCwd,
      `2026-12-31T11-00-00-000Z_${sid}.jsonl`,
    )
    mkdirSync(join(envSessionDir, encodedCwd), { recursive: true })
    writeFileSync(
      envSessionFile,
      `${JSON.stringify({ type: 'session', id: sid, cwd: workdir })}\n`,
      'utf8',
    )

    const prevSessionEnv = process.env.PI_CODING_AGENT_SESSION_DIR
    const prevAgentEnv = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_SESSION_DIR = envSessionDir
    delete process.env.PI_CODING_AGENT_DIR
    try {
      const io = createClientIO(makeMockClient(), home)
      expect(io.piSessionDir).toBe(envSessionDir)

      const plainPi = makeBaseTerminal({
        address: 't-pi-env-plain',
        engine: 'pi',
        cwd: workdir,
        state: 'live',
        argv: ['pi'],
        foreground: { pid: 7001, name: 'pi', argv: ['pi'], cwd: workdir },
        labels: { 'vela.session': sid },
      })
      expect(withTerminalTranscriptIO(plainPi, io).piSessionDir).toBe(
        envSessionDir,
      )
      const bound = await resolveSessionBinding({ terminal: plainPi, io })
      expect(bound.kind).toBe('file')
      if (bound.kind === 'file') {
        expect(bound.path).toBe(envSessionFile)
      }

      // PI_CODING_AGENT_SESSION_DIR still outranks --agent-dir, while --session-dir overrides both.
      const withAgentFlag = makeBaseTerminal({
        address: 't-pi-env-agentflag',
        engine: 'pi',
        cwd: workdir,
        state: 'live',
        argv: ['pi', '--agent-dir', otherAgentDir],
        foreground: null,
        labels: {},
      })
      expect(withTerminalTranscriptIO(withAgentFlag, io).piSessionDir).toBe(
        envSessionDir,
      )

      const withSessionFlag = makeBaseTerminal({
        address: 't-pi-env-sessionflag',
        engine: 'pi',
        cwd: workdir,
        state: 'live',
        argv: ['pi', '--session-dir', flagSessionDir],
        foreground: null,
        labels: {},
      })
      expect(withTerminalTranscriptIO(withSessionFlag, io).piSessionDir).toBe(
        flagSessionDir,
      )

      // Inherited PI_CODING_AGENT_DIR also beats default ~/.pi/agent/settings.json.
      delete process.env.PI_CODING_AGENT_SESSION_DIR
      process.env.PI_CODING_AGENT_DIR = otherAgentDir
      const agentEnvIo = createClientIO(makeMockClient(), home)
      expect(withTerminalTranscriptIO(plainPi, agentEnvIo).piSessionDir).toBe(
        join(otherAgentDir, 'sessions'),
      )
    } finally {
      if (prevSessionEnv === undefined) {
        delete process.env.PI_CODING_AGENT_SESSION_DIR
      } else {
        process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionEnv
      }
      if (prevAgentEnv === undefined) {
        delete process.env.PI_CODING_AGENT_DIR
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentEnv
      }
    }
  })
})
