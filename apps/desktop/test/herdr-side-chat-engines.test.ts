import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SideChatLedger,
  verifyCleanupOwnership,
} from '../src/main/herdr/side-chat-cleanup.ts'
import {
  buildAgyEnv,
  buildAgyFollowUpArgv,
  buildAgySummaryArgv,
  buildAgySummaryFromTranscript,
  buildClaudeEnv,
  buildClaudeForkArgv,
  buildClaudeResumeArgv,
  buildCodexEnv,
  buildCodexForkArgv,
  buildCodexResumeArgv,
  buildFollowUpSideQuestionPrompt,
  buildPiEnv,
  buildPiForkArgv,
  buildPiResumeArgv,
  buildSideQuestionPrompt,
  buildSummarySideQuestionPrompt,
  clampSideAnswer,
  extractClaudeSessionCwd,
  extractLastAgyFinalAnswer,
  normalizeSingleLineQuestion,
  parseAgyPrintOutput,
  parseAgySideIds,
  parseClaudeOutput,
  parseCodexOutput,
  parsePiOutput,
  resolveLocalBinary,
  resolvePiForkArg,
  SIDE_CHAT_MAX_ANSWER_CHARS,
} from '../src/main/herdr/side-chat-engines.ts'
import { filterSlashCommands } from '../src/renderer/components/slash-commands.ts'
import { HERDR_SIDE_CHAT_SLASH_COMMANDS } from '../src/renderer/herdr/herdr-side-chat.tsx'
import {
  parseBtwQuestion,
  quoteSideExchanges,
  trySubmitSideChat,
} from '../src/renderer/herdr/herdr-side-chat-store.ts'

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

describe('Herdr side-chat prompts & engine argv builders', () => {
  test('prompts enforce read-only side question rules', () => {
    const p1 = buildSideQuestionPrompt('  What port is used?  ')
    expect(p1).toContain('read-only')
    expect(p1).toContain('do NOT edit')
    expect(p1).toContain('What port is used?')

    const p2 = buildSummarySideQuestionPrompt(
      'User: hi\nAssistant: ok',
      'Port?',
    )
    expect(p2).toContain('<main-conversation>')
    expect(p2).toContain('User: hi')
    expect(p2).toContain('</main-conversation>')
    expect(p2).toContain('Port?')

    const p3 = buildFollowUpSideQuestionPrompt('And TLS?')
    expect(p3).toContain('Follow-up side question')
    expect(p3).toContain('And TLS?')
  })

  test('Claude argv, env, cwd extraction, and JSON output parser', () => {
    const parentId = '11111111-1111-4111-8111-111111111111'
    const copyId = '22222222-2222-4222-8222-222222222222'
    expect(buildClaudeForkArgv(parentId, copyId)).toEqual([
      'claude',
      '-p',
      '--resume',
      parentId,
      '--fork-session',
      '--session-id',
      copyId,
      '--output-format',
      'json',
      '--tools',
      'Read,Grep,Glob',
      '--disable-slash-commands',
      '--strict-mcp-config',
    ])
    expect(buildClaudeResumeArgv(copyId)).toEqual([
      'claude',
      '-p',
      '--resume',
      copyId,
      '--output-format',
      'json',
      '--tools',
      'Read,Grep,Glob',
      '--disable-slash-commands',
      '--strict-mcp-config',
    ])
    expect(buildClaudeEnv()).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })
    expect(buildClaudeEnv('/custom/claude')).toEqual({
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CONFIG_DIR: '/custom/claude',
    })

    expect(
      extractClaudeSessionCwd(
        'not json\n{"cwd":"relative"}\n{"cwd":"/repo/app"}\n{"cwd":"/other"}',
      ),
    ).toBe('/repo/app')
    expect(extractClaudeSessionCwd('{"type":"summary"}')).toBeNull()

    expect(
      parseClaudeOutput(
        JSON.stringify({ is_error: false, result: 'Port 8080' }),
      ),
    ).toEqual({ ok: true, answer: 'Port 8080' })
    expect(
      parseClaudeOutput(
        `warning line\n${JSON.stringify({ is_error: false, result: 'Recovered' })}`,
      ),
    ).toEqual({ ok: true, answer: 'Recovered' })
    expect(
      parseClaudeOutput(JSON.stringify({ is_error: true, result: 'Denied' })),
    ).toEqual({ ok: false, message: 'Denied' })
    expect(parseClaudeOutput(JSON.stringify({ is_error: false })).ok).toBe(
      false,
    )
  })

  test('Codex argv places flags before fork/resume and parses JSONL thread_id & answer', () => {
    const parentId = '11111111-1111-4111-8111-111111111111'
    const forkId = '33333333-3333-4333-8333-333333333333'
    const forkArgv = buildCodexForkArgv(parentId)
    expect(forkArgv).toEqual([
      'codex',
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      'fork',
      parentId,
      '-',
    ])
    expect(forkArgv.indexOf('--json')).toBeLessThan(forkArgv.indexOf('fork'))
    expect(forkArgv.indexOf('-s')).toBeLessThan(forkArgv.indexOf('fork'))

    const resumeArgv = buildCodexResumeArgv(forkId)
    expect(resumeArgv).toEqual([
      'codex',
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      'resume',
      forkId,
      '-',
    ])
    expect(buildCodexEnv('/alt/codex')).toEqual({ CODEX_HOME: '/alt/codex' })

    const okJsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: forkId }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'First draft' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Final answer' },
      }),
    ].join('\n')
    expect(parseCodexOutput(okJsonl, parentId)).toEqual({
      ok: true,
      answer: 'Final answer',
      threadId: forkId,
    })

    // Rejects parentSessionId collision as new threadId
    expect(
      parseCodexOutput(
        [
          JSON.stringify({ type: 'thread.started', thread_id: parentId }),
          JSON.stringify({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Still answered' },
          }),
        ].join('\n'),
        parentId,
      ),
    ).toEqual({ ok: true, answer: 'Still answered', threadId: null })

    // Preserves discovered threadId on turn.failed so cleanup still runs
    expect(
      parseCodexOutput(
        [
          JSON.stringify({ type: 'thread.started', thread_id: forkId }),
          JSON.stringify({
            type: 'turn.failed',
            error: { message: 'Quota hit' },
          }),
        ].join('\n'),
        parentId,
      ),
    ).toEqual({ ok: false, message: 'Quota hit', threadId: forkId })
  })

  test('pi argv omits trailing "-" and enforces --no-mcp --offline and remote "~/" path', () => {
    expect(
      resolvePiForkArg('/abs/home/.pi/agent/sessions/a.jsonl', false),
    ).toBe('/abs/home/.pi/agent/sessions/a.jsonl')
    expect(resolvePiForkArg('.pi/agent/sessions/proj/a.jsonl', true)).toBe(
      '~/.pi/agent/sessions/proj/a.jsonl',
    )
    expect(resolvePiForkArg('~/.pi/agent/sessions/proj/a.jsonl', true)).toBe(
      '~/.pi/agent/sessions/proj/a.jsonl',
    )

    const forkArgv = buildPiForkArgv(
      '~/.pi/agent/sessions/proj/s.jsonl',
      '/tmp/vela-side-abc',
    )
    expect(forkArgv).toEqual([
      'pi',
      '-p',
      '--fork',
      '~/.pi/agent/sessions/proj/s.jsonl',
      '--session-dir',
      '/tmp/vela-side-abc',
      '--mode',
      'json',
      '--tools',
      'read,grep,find,ls',
      '--no-mcp',
      '--offline',
    ])
    expect(forkArgv.at(-1)).not.toBe('-')
    expect(forkArgv).not.toContain('-')

    const resumeArgv = buildPiResumeArgv(
      '/tmp/vela-side-abc/copy.jsonl',
      '/tmp/vela-side-abc',
    )
    expect(resumeArgv).toEqual([
      'pi',
      '-p',
      '--session',
      '/tmp/vela-side-abc/copy.jsonl',
      '--session-dir',
      '/tmp/vela-side-abc',
      '--mode',
      'json',
      '--tools',
      'read,grep,find,ls',
      '--no-mcp',
      '--offline',
    ])
    expect(resumeArgv).not.toContain('-')
    expect(buildPiEnv('/custom/pi')).toEqual({
      PI_CODING_AGENT_DIR: '/custom/pi',
    })

    const piJsonl = [
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [
            { type: 'text', text: 'Checking...' },
            { type: 'toolCall', id: 'tc1', name: 'read' },
          ],
        },
      }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [
            { type: 'text', text: 'Port is ' },
            { type: 'text', text: '5432.' },
          ],
        },
      }),
    ].join('\n')
    expect(parsePiOutput(piJsonl)).toEqual({
      ok: true,
      answer: 'Port is 5432.',
    })

    const piErr = JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'Auth expired',
        content: [],
      },
    })
    expect(parsePiOutput(piErr)).toEqual({ ok: false, message: 'Auth expired' })
  })

  test('agy pbtxt, print argv/output, final answer extraction, and summary builder', () => {
    const id1 = '44444444-4444-4444-8444-444444444444'
    const id2 = '55555555-5555-4555-8555-555555555555'
    const pbtxt = [
      `title:"Main chat"`,
      `side_question_cascade_ids:"${id1}"`,
      `side_question_cascade_ids: "${id2.toUpperCase()}"`,
      `side_question_cascade_ids:"${id1}"`,
      `side_question_cascade_ids:"not-a-uuid"`,
    ].join('\n')
    expect(parseAgySideIds(pbtxt)).toEqual([id1, id2])
    expect(normalizeSingleLineQuestion('Line 1\n\tLine 2   Line 3')).toBe(
      'Line 1 Line 2 Line 3',
    )

    expect(buildAgySummaryArgv('prompt body', 90)).toEqual([
      'agy',
      '--output-format',
      'json',
      '--disable-slash-commands',
      '--print-timeout',
      '90s',
      '-p',
      'prompt body',
    ])
    expect(buildAgyFollowUpArgv(id1, 'follow body', 60)).toEqual([
      'agy',
      '--output-format',
      'json',
      '--disable-slash-commands',
      '--print-timeout',
      '60s',
      '--conversation',
      id1,
      '-p',
      'follow body',
    ])
    expect(buildAgyEnv('/custom/agy')).toEqual({
      ANTIGRAVITY_APP_DATA_DIR: '/custom/agy',
    })

    expect(
      parseAgyPrintOutput(
        JSON.stringify({
          status: 'SUCCESS',
          conversation_id: id1,
          response: 'Uses Redis 7.',
        }),
      ),
    ).toEqual({ ok: true, response: 'Uses Redis 7.', conversationId: id1 })
    expect(
      parseAgyPrintOutput(
        JSON.stringify({
          status: 'FAILED',
          conversation_id: id2,
          error: 'Timed out',
        }),
      ),
    ).toEqual({ ok: false, message: 'Timed out', conversationId: id2 })

    // extractLastAgyFinalAnswer ignores tool_calls and non-DONE status, and stops at USER_INPUT
    const transcript = [
      JSON.stringify({
        type: 'USER_INPUT',
        status: 'DONE',
        step_index: 0,
        content: '<USER_REQUEST>Turn 1</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        content: 'Reading file...',
        tool_calls: [{ id: 't1', name: 'read_file', args: {} }],
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 2,
        content: 'Answer 1',
        tool_calls: [],
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        status: 'DONE',
        step_index: 3,
        content: '<USER_REQUEST>Turn 2</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        step_index: 4,
        content: 'Partial...',
        tool_calls: [],
      }),
    ].join('\n')
    expect(extractLastAgyFinalAnswer(transcript, id1)).toBeNull()

    const completed = `${transcript}\n${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      step_index: 4,
      content: 'Answer 2 final',
      tool_calls: [],
    })}`
    expect(extractLastAgyFinalAnswer(completed, id1)).toBe('Answer 2 final')

    const summary = buildAgySummaryFromTranscript(completed, id1, [
      { question: 'Prior Q', answer: 'Prior A' },
    ])
    expect(summary).toContain('User: Turn 1')
    expect(summary).toContain('Assistant: Answer 2 final')
    expect(summary).toContain('Prior side Q: Prior Q')
    expect(summary).toContain('Prior side A: Prior A')

    const longAns = 'a'.repeat(SIDE_CHAT_MAX_ANSWER_CHARS + 50)
    const clamped = clampSideAnswer(longAns)
    expect(clamped.endsWith('… [truncated]')).toBe(true)
    expect(clamped.length).toBeLessThan(longAns.length)
  })

  test('resolveLocalBinary searches PATH, cached loginPath, and fallback install dirs', () => {
    const found = resolveLocalBinary('claude', {
      homeDir: '/fixture/home',
      env: { PATH: '/usr/bin' },
      loginPath: '/custom/login/bin',
      isExecutable: (p) => p === '/custom/login/bin/claude',
    })
    expect(found).toBe('/custom/login/bin/claude')

    const fallback = resolveLocalBinary('pi', {
      homeDir: '/fixture/home',
      env: { PATH: '' },
      loginPath: '',
      isExecutable: (p) => p === '/fixture/home/.local/bin/pi',
    })
    expect(fallback).toBe('/fixture/home/.local/bin/pi')
  })
})

describe('Herdr side-chat ownership proof & ledger', () => {
  test('rejects parent ID collision, symlinks, out-of-root paths, pre-existing files, and bad remote dirs', () => {
    const home = makeTempDir('vela-side-home-')
    const tmp = makeTempDir('vela-side-tmp-')
    const parentId = '11111111-1111-4111-8111-111111111111'
    const copyId = '22222222-2222-4222-8222-222222222222'
    const claudeProj = path.join(home, '.claude', 'projects', '-repo-app')
    mkdirSync(claudeProj, { recursive: true })
    const copyFile = path.join(claudeProj, `${copyId}.jsonl`)
    const siblingDir = path.join(claudeProj, copyId)
    writeFileSync(copyFile, '{}')
    mkdirSync(siblingDir)

    const now = Date.now()
    // Valid local Claude cleanup: sibling dir MUST come before .jsonl file
    const validClaude = verifyCleanupOwnership(
      {
        kind: 'claude',
        id: copyId,
        parentSessionId: parentId,
        machine: null,
        projectDir: claudeProj,
        sinceMs: now,
      },
      { homeDir: home, tmpDir: tmp },
    )
    expect(validClaude).toEqual({ ok: true, targets: [siblingDir, copyFile] })

    // Parent ID collision rejected
    expect(
      verifyCleanupOwnership(
        {
          kind: 'claude',
          id: parentId,
          parentSessionId: parentId,
          machine: null,
          projectDir: claudeProj,
          sinceMs: now,
        },
        { homeDir: home, tmpDir: tmp },
      ).ok,
    ).toBe(false)

    // Pre-existing file (sinceMs far in future) rejected
    expect(
      verifyCleanupOwnership(
        {
          kind: 'claude',
          id: copyId,
          parentSessionId: parentId,
          machine: null,
          projectDir: claudeProj,
          sinceMs: now + 60_000,
        },
        { homeDir: home, tmpDir: tmp },
      ).ok,
    ).toBe(false)

    // Out-of-root projectDir rejected
    expect(
      verifyCleanupOwnership(
        {
          kind: 'claude',
          id: copyId,
          parentSessionId: parentId,
          machine: null,
          projectDir: path.join(home, 'Documents'),
          sinceMs: now,
        },
        { homeDir: home, tmpDir: tmp },
      ).ok,
    ).toBe(false)

    // Symlink target rejected
    const symId = '33333333-3333-4333-8333-333333333333'
    const outsideFile = path.join(home, 'secret.txt')
    writeFileSync(outsideFile, 'secret')
    symlinkSync(outsideFile, path.join(claudeProj, `${symId}.jsonl`))
    expect(
      verifyCleanupOwnership(
        {
          kind: 'claude',
          id: symId,
          parentSessionId: parentId,
          machine: null,
          projectDir: claudeProj,
          sinceMs: now,
        },
        { homeDir: home, tmpDir: tmp },
      ).ok,
    ).toBe(false)

    // Remote pi scratch dir validation
    expect(
      verifyCleanupOwnership({
        kind: 'pi',
        id: 'vela-side-abc123',
        parentSessionId: parentId,
        machine: 'box',
        scratchDir: '/tmp/vela-side-abc123',
        sinceMs: now,
      }),
    ).toEqual({ ok: true, targets: ['/tmp/vela-side-abc123'] })
    expect(
      verifyCleanupOwnership({
        kind: 'pi',
        id: 'vela-side-abc123',
        parentSessionId: parentId,
        machine: 'box',
        scratchDir: '/var/tmp/vela-side-abc123',
        sinceMs: now,
      }).ok,
    ).toBe(false)
    expect(
      verifyCleanupOwnership({
        kind: 'pi',
        id: 'other-dir',
        parentSessionId: parentId,
        machine: 'box',
        scratchDir: '/tmp/other-dir',
        sinceMs: now,
      }).ok,
    ).toBe(false)

    // Remote Claude projectDir traversal rejected
    expect(
      verifyCleanupOwnership({
        kind: 'claude',
        id: copyId,
        parentSessionId: parentId,
        machine: 'box',
        projectDir: '.claude/projects/../sessions',
        sinceMs: now,
      }).ok,
    ).toBe(false)
  })

  test('SideChatLedger persists atomically and removes only on explicit remove()', () => {
    const dir = makeTempDir('vela-side-ledger-')
    const ledger1 = new SideChatLedger(dir)
    const entry = {
      kind: 'pi' as const,
      id: 'vela-side-xyz',
      parentSessionId: 'parent-1',
      machine: 'box',
      scratchDir: '/tmp/vela-side-xyz',
      sinceMs: Date.now(),
    }
    ledger1.record(entry)

    const ledger2 = new SideChatLedger(dir)
    expect(ledger2.load()).toEqual([entry])

    ledger2.remove(entry)
    const ledger3 = new SideChatLedger(dir)
    expect(ledger3.load()).toEqual([])
  })
})

describe('Herdr side-chat renderer helpers & slash command filtering', () => {
  test('parseBtwQuestion and trySubmitSideChat handle /btw, /side, empty args, attachments, and non-matches', () => {
    expect(parseBtwQuestion('/btw what port?')).toEqual({
      command: '/btw',
      question: 'what port?',
    })
    expect(parseBtwQuestion('  /SIDE  line1\nline2  ')).toEqual({
      command: '/side',
      question: 'line1\nline2',
    })
    expect(parseBtwQuestion('/btw')).toEqual({ command: '/btw', question: '' })
    expect(parseBtwQuestion('/compact')).toBeNull()
    expect(parseBtwQuestion('/btwx hello')).toBeNull()

    const asked: string[] = []
    expect(
      trySubmitSideChat('/compact', undefined, (q) => asked.push(q)),
    ).toEqual({ handled: false })
    expect(trySubmitSideChat('/btw', undefined, (q) => asked.push(q))).toEqual({
      handled: true,
      accepted: false,
      notice:
        'Type a question after /btw (e.g. /btw what port is configured?).',
    })
    expect(
      trySubmitSideChat(
        '/btw inspect file',
        [
          {
            name: 'a.png',
            mimeType: 'image/png',
            size: 12,
            isImage: true,
            dataBase64: 'AA==',
          },
        ],
        (q) => asked.push(q),
      ),
    ).toEqual({
      handled: true,
      accepted: false,
      notice: 'Side questions do not support file attachments.',
    })
    expect(
      trySubmitSideChat('/side Check port?', undefined, (q) => asked.push(q)),
    ).toEqual({ handled: true, accepted: true })
    expect(asked).toEqual(['Check port?'])
  })

  test('quoteSideExchanges formats answered exchanges as markdown blockquotes', () => {
    const quoted = quoteSideExchanges([
      {
        id: '1',
        requestId: 'r1',
        question: 'Which port?',
        answer: 'Port `8080`.',
        status: 'answered',
      },
      {
        id: '2',
        requestId: 'r2',
        question: 'Failed one',
        answer: '',
        error: 'oops',
        status: 'failed',
      },
    ])
    expect(quoted).toBe('> **Side question:** Which port?\n>\n> Port `8080`.')
  })

  test('HERDR_SIDE_CHAT_SLASH_COMMANDS only matches /btw and /side prefixes, never hijacking agent commands', () => {
    expect(
      filterSlashCommands(HERDR_SIDE_CHAT_SLASH_COMMANDS, '').map(
        (c) => c.name,
      ),
    ).toEqual(['btw', 'side'])
    expect(
      filterSlashCommands(HERDR_SIDE_CHAT_SLASH_COMMANDS, 'bt').map(
        (c) => c.name,
      ),
    ).toEqual(['btw'])
    expect(
      filterSlashCommands(HERDR_SIDE_CHAT_SLASH_COMMANDS, 'si').map(
        (c) => c.name,
      ),
    ).toEqual(['side'])
    for (const agentCmd of [
      'compact',
      'model',
      'clear',
      'ide',
      'ask',
      'main',
      'status',
      'help',
      'init',
    ]) {
      expect(
        filterSlashCommands(HERDR_SIDE_CHAT_SLASH_COMMANDS, agentCmd),
      ).toEqual([])
    }
  })
})
