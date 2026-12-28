import { describe, expect, test } from 'bun:test'
import {
  buildReconciledHerdrSnapshot,
  createEmptyHerdrOverlays,
} from '../src/main/herdr/client-snapshot.ts'
import {
  detectRunningAgentEngine,
  isBareShellScreen,
  isShellForegroundTerminal,
  parseScreenDisconnected,
} from '../src/main/herdr/pane-disconnected.ts'
import type {
  HerdrDisconnectedInfo,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import { buildHerdrSidebarTree } from '../src/shared/herdr-projectors/sidebar-tree.ts'
import { classifyTerminalKind } from '../src/shared/herdr-projectors/terminal-classify.ts'
import {
  applyHerdrSnapshotDelta,
  diffHerdrSnapshot,
} from '../src/shared/herdr-snapshot-delta.ts'

const CODEX_UUID = '019d9444-1111-7222-8333-444455556666'
const CLAUDE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const PI_UUID = '11111111-2222-4333-8444-555555555555'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'shell',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-main', 'vela.gui': '1' },
    argv: ['/bin/zsh', '-l'],
    cwd: '/repo/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 500,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 3,
    reported: true,
    status: { state: 'done', app: 'codex' },
    status_ms: 1_700_000_020_000,
    records: {},
    foreground: {
      pid: 500,
      name: 'zsh',
      argv: ['-zsh'],
      cwd: '/repo/vela',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeSnapshot(
  terminals: HerdrTerminal[],
  extra: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr-a4.sock',
    version: '0.1.24',
    coreName: 'test',
    features: ['automatic_input'],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...extra,
  }
}

describe('pane-disconnected pure detector', () => {
  test('detects multi-line, single-line, and narrow-pane wrapped Codex reconnect & continue banners', () => {
    const codexScreen = [
      '■ Disconnected from this task due to upstream WebSocket closure',
      `To reconnect, run: codex resume ${CODEX_UUID}`,
      'user@host ~/repo % ',
    ].join('\n')
    expect(parseScreenDisconnected(codexScreen)).toEqual({
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Disconnected from this task due to upstream WebSocket closure',
      fromBanner: true,
    })

    // Canonical single-line Codex disconnect banner (regression for PR #1293 blocker #1)
    const singleLineCodex = [
      `Disconnected from this task. Any running work continues. To reconnect, run: codex resume ${CODEX_UUID}`,
      'dev@mac ~/repo % ',
    ].join('\n')
    expect(parseScreenDisconnected(singleLineCodex)).toEqual({
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Disconnected from this task. Any running work continues.',
      fromBanner: true,
    })
    expect(
      parseScreenDisconnected(singleLineCodex, { bannerOnly: true }),
    ).toEqual({
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Disconnected from this task. Any running work continues.',
      fromBanner: true,
    })

    const wrappedCodex = [
      'To continue this session, run:',
      'codex resume 019d9444-1111-7222-8333-',
      '444455556666',
      '❯ ',
    ].join('\n')
    expect(parseScreenDisconnected(wrappedCodex)).toEqual({
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Session exited',
      fromBanner: true,
    })
  })

  test('detects Claude Code multi-line, single-line, --resume, and -r banners across POSIX and PowerShell prompts', () => {
    const claudeLong = [
      'Session disconnected unexpectedly.',
      `Resume this session with: claude --resume ${CLAUDE_UUID}`,
      '➜  vela git:(main) ',
    ].join('\n')
    expect(parseScreenDisconnected(claudeLong)).toEqual({
      agent: 'claude',
      sessionId: CLAUDE_UUID,
      command: `claude --resume ${CLAUDE_UUID}`,
      reason: 'Session disconnected unexpectedly.',
      fromBanner: true,
    })

    // Canonical single-line Claude banner (regression for PR #1293 blocker #1)
    const singleLineClaude = [
      `Session disconnected. Resume this session with: claude --resume ${CLAUDE_UUID}`,
      'dev@mac ~/repo % ',
    ].join('\n')
    expect(parseScreenDisconnected(singleLineClaude)).toEqual({
      agent: 'claude',
      sessionId: CLAUDE_UUID,
      command: `claude --resume ${CLAUDE_UUID}`,
      reason: 'Session disconnected.',
      fromBanner: true,
    })

    const claudeShortWin = [
      `Resume this session with: claude -r ${CLAUDE_UUID}`,
      'PS C:\\Users\\dev\\vela>',
    ].join('\n')
    expect(parseScreenDisconnected(claudeShortWin)).toEqual({
      agent: 'claude',
      sessionId: CLAUDE_UUID,
      command: `claude --resume ${CLAUDE_UUID}`,
      reason: 'Session exited',
      fromBanner: true,
    })
  })

  test('detects pi/omp --session/--resume including safe UUID extraction from .jsonl paths', () => {
    const piUuidScreen = [
      `To continue, run: pi --resume ${PI_UUID}`,
      'user@box:~/repo$ ',
    ].join('\n')
    expect(parseScreenDisconnected(piUuidScreen)).toEqual({
      agent: 'pi',
      sessionId: PI_UUID,
      command: `pi --session ${PI_UUID}`,
      reason: 'Session exited',
      fromBanner: true,
    })

    const ompPathScreen = [
      'Connection lost.',
      `omp --session /Users/dev/.pi/sessions/2026-12-28_${PI_UUID}.jsonl`,
      'dev@host ~/repo % ',
    ].join('\n')
    expect(parseScreenDisconnected(ompPathScreen)).toEqual({
      agent: 'omp',
      sessionId: PI_UUID,
      command: `omp --session ${PI_UUID}`,
      reason: 'Connection lost.',
      fromBanner: true,
    })
  })

  test('detects generic crash/unexpected exit only when priorAgent provenance is known', () => {
    const crashScreen = ['Killed: 9', 'dev@host ~/repo % '].join('\n')
    expect(parseScreenDisconnected(crashScreen)).toBeNull()
    expect(
      parseScreenDisconnected(crashScreen, {
        priorAgent: 'codex',
        priorSessionId: CODEX_UUID,
        bannerOnly: true,
      }),
    ).toBeNull()
    expect(
      parseScreenDisconnected(crashScreen, {
        priorAgent: 'codex',
        priorSessionId: CODEX_UUID,
      }),
    ).toEqual({
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Killed: 9',
      fromBanner: false,
    })

    const suddenWorkingExit = ['dev@host ~/repo % '].join('\n')
    expect(
      parseScreenDisconnected(suddenWorkingExit, {
        priorAgent: 'claude',
        priorSessionId: CLAUDE_UUID,
        unexpectedExit: true,
      }),
    ).toEqual({
      agent: 'claude',
      sessionId: CLAUDE_UUID,
      command: `claude --resume ${CLAUDE_UUID}`,
      reason: 'Agent exited to shell unexpectedly',
      fromBanner: false,
    })
  })

  test('rejects injection payloads, code/diff output, scrollback, active composers, modals, blocking prompts, and sleep notices', () => {
    expect(
      parseScreenDisconnected(
        'To reconnect, run: codex resume abc;rm -rf /\nuser@host % ',
      ),
    ).toBeNull()
    expect(
      parseScreenDisconnected(
        'Resume this session with: claude --resume $(whoami)\nuser@host % ',
      ),
    ).toBeNull()
    expect(
      parseScreenDisconnected(
        'To reconnect, run: codex resume --last\nuser@host % ',
      ),
    ).toBeNull()

    const diffOutput = [
      '@@ -10,2 +10,3 @@',
      `+Disconnected from this task. To reconnect, run: codex resume ${CODEX_UUID}`,
      'user@host % ',
    ].join('\n')
    expect(parseScreenDisconnected(diffOutput)).toBeNull()

    const codeAssignment = [
      `const msg = "Disconnected from this task. To reconnect, run: codex resume ${CODEX_UUID}"`,
      'user@host % ',
    ].join('\n')
    expect(parseScreenDisconnected(codeAssignment)).toBeNull()

    const earlierEchoScrollback = [
      `To reconnect, run: codex resume ${CODEX_UUID}`,
      'user@host % git status',
      'On branch main',
      'nothing to commit, working tree clean',
      'user@host % ',
    ].join('\n')
    expect(parseScreenDisconnected(earlierEchoScrollback)).toBeNull()

    const activeClaude = [
      `To reconnect, run: codex resume ${CODEX_UUID}`,
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '? for shortcuts · Shift+Tab to cycle',
    ].join('\n')
    expect(isBareShellScreen(activeClaude)).toBe(false)
    expect(parseScreenDisconnected(activeClaude)).toBeNull()

    const sleepScreen = [
      `[Vela] Asleep: codex ${CODEX_UUID}`,
      'user@host % ',
    ].join('\n')
    expect(isBareShellScreen(sleepScreen)).toBe(false)
    expect(parseScreenDisconnected(sleepScreen)).toBeNull()

    const blockingPrompt = [
      `To reconnect, run: codex resume ${CODEX_UUID}`,
      'Continue? [y/N] ',
    ].join('\n')
    expect(isBareShellScreen(blockingPrompt)).toBe(false)
    expect(parseScreenDisconnected(blockingPrompt)).toBeNull()

    const rateLimitScreen = [
      "You've hit your limit · resets 5pm (Asia/Shanghai)",
      'What do you want to do?',
      '❯ 1. Stop and wait for limit to reset',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(parseScreenDisconnected(rateLimitScreen)).toBeNull()
  })

  test('isShellForegroundTerminal requires fg.pid === terminal.pid so agent subshells never false-positive', () => {
    const agentSubshell = makeTerminal('t-sub', {
      pid: 500,
      argv: ['codex'],
      foreground: {
        pid: 999,
        name: 'zsh',
        argv: ['zsh', '-c', 'ls'],
        cwd: '/repo',
      },
    })
    expect(isShellForegroundTerminal(agentSubshell)).toBe(false)
    expect(detectRunningAgentEngine(agentSubshell)).toBe('codex')

    const hostShell = makeTerminal('t-host', {
      pid: 500,
      argv: ['/bin/zsh', '-l'],
      foreground: { pid: 500, name: 'zsh', argv: ['-zsh'], cwd: '/repo' },
    })
    expect(isShellForegroundTerminal(hostShell)).toBe(true)
    expect(detectRunningAgentEngine(hostShell)).toBeNull()
  })

  test('snapshot overlay, sidebar classifier, and HerdrSnapshotDelta round-trip preserve disconnected agent state', () => {
    const droppedCodex = makeTerminal('t-1', {
      engine: 'shell',
      status: { state: 'done', app: 'codex' },
      foreground: { pid: 500, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })
    const plainShell = makeTerminal('t-shell', {
      engine: 'shell',
      labels: { 'herdr.space': 'sp-main' },
      reported: false,
      status: null,
      pid: 700,
      foreground: { pid: 700, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })
    const published: Record<string, HerdrDisconnectedInfo> = {
      't-1': {
        agent: 'codex',
        sessionId: CODEX_UUID,
        command: `codex resume ${CODEX_UUID}`,
        reason: 'Disconnected from task',
        detectedAtMs: 1_700_000_999_000,
      },
    }

    const overlays = createEmptyHerdrOverlays()
    overlays.disconnected = published
    const builtSnap = buildReconciledHerdrSnapshot(null, {
      connection: 'connected',
      socketPath: '/tmp/herdr-a4.sock',
      version: '0.1.24',
      coreName: 'test',
      features: ['automatic_input'],
      terminals: [droppedCodex, plainShell],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      ...overlays,
    })

    const overlaid = builtSnap.terminals.find((t) => t.address === 't-1')!
    expect(overlaid.engine).toBe('codex')
    expect(overlaid.status).toBeNull()
    expect(overlaid.labels['vela.session']).toBe(`codex:id:${CODEX_UUID}`)
    expect(
      classifyTerminalKind(droppedCodex, undefined, published['t-1']),
    ).toBe('agent')

    const tree = buildHerdrSidebarTree(builtSnap)
    const row = tree.machines[0]?.spaces[0]?.items.find(
      (i) => i.terminal.address === 't-1',
    )
    expect(row).toBeDefined()
    expect(row?.kind).toBe('agent')
    expect(row?.engineTag).toBe('codex')
    expect(row?.tone).toBe('waiting')
    expect(row?.statusMark).toBeNull()

    const baseNoDisc = makeSnapshot([droppedCodex])
    const withDisc = makeSnapshot([droppedCodex], { disconnected: published })
    const deltaAdd = diffHerdrSnapshot(baseNoDisc, withDisc)
    expect(deltaAdd).not.toBeNull()
    expect(applyHerdrSnapshotDelta(baseNoDisc, deltaAdd!).disconnected).toEqual(
      published,
    )
    const deltaClear = diffHerdrSnapshot(withDisc, baseNoDisc)
    expect(deltaClear).not.toBeNull()
    expect(
      applyHerdrSnapshotDelta(withDisc, deltaClear!).disconnected,
    ).toBeUndefined()
  })
})
