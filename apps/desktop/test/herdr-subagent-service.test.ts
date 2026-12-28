import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverUnfinishedClaudeSidecars } from '../src/main/herdr/subagent-active-liveness.ts'
import { HerdrActiveSubagentsService } from '../src/main/herdr/subagent-active-service.ts'
import { SUBAGENT_STALE_MS } from '../src/main/herdr/subagent-transcript-io.ts'
import type {
  HerdrActiveSubagentsState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'vela-subagent-svc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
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
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: address,
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.session': 'claude:id:11111111-2222-3333-4444-555555555501',
    },
    argv: ['claude'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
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
    socketPath: '/tmp/test.sock',
    version: '0.1.24',
    coreName: 'test',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...extra,
  }
}

describe('HerdrActiveSubagentsService incremental folding and lifecycle catch-up', () => {
  test('retains pending Claude & Codex background launches after >600 KiB appended parent output and settles cleanly on incremental completion', async () => {
    const home = makeTempDir('vela-inc-fold-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const sessionFile = join(projDir, 'parent-big.jsonl')
    const subDir = join(projDir, 'parent-big', 'subagents')
    mkdirSync(subDir, { recursive: true })

    const nowMs = Date.now()
    writeFileSync(
      sessionFile,
      `${[
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(nowMs - 5_000).toISOString(),
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_big_bg',
                name: 'Agent',
                input: {
                  description: 'Long background audit',
                  run_in_background: true,
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: new Date(nowMs - 4_000).toISOString(),
          toolUseResult: {
            status: 'async_launched',
            isAsync: true,
            agentId: 'big1',
          },
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_big_bg',
                content: 'Async agent launched (agentId: big1)',
              },
            ],
          },
        }),
      ].join('\n')}\n`,
    )
    writeFileSync(
      join(subDir, 'agent-big1.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_big_bg', finished: false }),
    )
    writeFileSync(join(subDir, 'agent-big1.jsonl'), '{}\n')

    const idleTerm = makeTerminal('t-big', {
      status: { state: 'idle', app: 'claude-code' },
    })
    let activeMap: Record<string, HerdrActiveSubagentsState> = {}
    let snap = makeSnapshot([idleTerm])

    const service = new HerdrActiveSubagentsService({
      client: {
        getSnapshot: () => snap,
        setActiveSubagents: (next) => {
          activeMap = next
          snap = { ...snap, activeSubagents: next }
        },
      },
      getCachedBinding: () => ({
        kind: 'file',
        engine: 'claude',
        path: sessionFile,
        sessionId: 'parent-big',
      }),
      homeDir: home,
      activeRecheckMs: 60_000,
    })

    expect(await service.checkHasActiveSubagentsFresh('t-big')).toBe(true)
    expect(activeMap['t-big']?.entries[0]?.callId).toBe('toolu_big_bg')

    // Append >650 KiB of regular assistant build output well past the old 512 KiB tail cap.
    const fillerLine = `${JSON.stringify({
      type: 'assistant',
      timestamp: new Date(nowMs - 1_000).toISOString(),
      message: {
        content: [{ type: 'text', text: 'x'.repeat(32 * 1024) }],
      },
    })}\n`
    for (let i = 0; i < 22; i++) {
      appendFileSync(sessionFile, fillerLine)
    }

    // Pending launch must STILL be active (not evicted by parent transcript growth).
    expect(await service.checkHasActiveSubagentsFresh('t-big')).toBe(true)
    expect(activeMap['t-big']?.count).toBe(1)

    // Append a single task-notification line cleanly after the trailing newline:
    // incremental fold must process this first appended line and settle immediately!
    appendFileSync(
      sessionFile,
      `${JSON.stringify({
        type: 'user',
        timestamp: new Date(nowMs).toISOString(),
        message: {
          content: [
            {
              type: 'text',
              text: '<task-notification><tool-use-id>toolu_big_bg</tool-use-id><summary>Agent finished</summary></task-notification>',
            },
          ],
        },
      })}\n`,
    )
    expect(await service.checkHasActiveSubagentsFresh('t-big')).toBe(false)
    expect(service.hasActiveSubagents('t-big')).toBe(false)
    service.dispose()

    // Codex incremental fold across >600 KiB appended rollout lines.
    const codexHome = join(home, '.codex')
    const rolloutFile = join(
      codexHome,
      'sessions',
      '2026',
      'rollout-main.jsonl',
    )
    mkdirSync(join(codexHome, 'sessions', '2026'), { recursive: true })
    writeFileSync(
      rolloutFile,
      `${[
        JSON.stringify({
          type: 'response_item',
          timestamp: new Date(nowMs - 5_000).toISOString(),
          payload: {
            type: 'function_call',
            name: 'spawn_agent',
            call_id: 'cdx-call-1',
            arguments: '{}',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: new Date(nowMs - 4_000).toISOString(),
          payload: {
            type: 'function_call_output',
            call_id: 'cdx-call-1',
            output: JSON.stringify({ agent_id: 'cdx-worker-9' }),
          },
        }),
      ].join('\n')}\n`,
    )
    const codexTerm = makeTerminal('t-codex', {
      engine: 'codex',
      status: { state: 'idle', app: 'codex' },
      foreground: {
        pid: 201,
        name: 'codex',
        argv: ['codex'],
        cwd: '/workspace',
      },
      labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    })
    let codexSnap = makeSnapshot([codexTerm])
    const codexService = new HerdrActiveSubagentsService({
      client: {
        getSnapshot: () => codexSnap,
        setActiveSubagents: (next) => {
          codexSnap = { ...codexSnap, activeSubagents: next }
        },
      },
      getCachedBinding: () => ({
        kind: 'file',
        engine: 'codex',
        path: rolloutFile,
        sessionId: 'rollout-main',
      }),
      homeDir: home,
      env: { CODEX_HOME: codexHome },
      activeRecheckMs: 60_000,
    })
    expect(await codexService.checkHasActiveSubagentsFresh('t-codex')).toBe(
      true,
    )
    const codexPad = `${JSON.stringify({
      type: 'response_item',
      timestamp: new Date(nowMs - 1_000).toISOString(),
      payload: {
        type: 'message',
        role: 'assistant',
        content: 'y'.repeat(32 * 1024),
      },
    })}\n`
    for (let i = 0; i < 20; i++) appendFileSync(rolloutFile, codexPad)
    expect(await codexService.checkHasActiveSubagentsFresh('t-codex')).toBe(
      true,
    )
    appendFileSync(
      rolloutFile,
      `${JSON.stringify({
        type: 'response_item',
        timestamp: new Date(nowMs).toISOString(),
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<subagent_notification>{"agent_id":"cdx-worker-9","status":{"completed":"ok"}}</subagent_notification>',
            },
          ],
        },
      })}\n`,
    )
    expect(await codexService.checkHasActiveSubagentsFresh('t-codex')).toBe(
      false,
    )
    codexService.dispose()
  })

  test('discoverUnfinishedClaudeSidecars finds fresh unfinished sidecars and skips finished, stale, and symlinked files', () => {
    const home = makeTempDir('vela-sidecar-disc-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const parentFile = join(projDir, 'huge.jsonl')
    const subDir = join(projDir, 'huge', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(parentFile, '{}\n')

    const nowMs = Date.parse('2026-12-28T11:00:00.000Z')
    const freshJsonl = join(subDir, 'agent-fresh.jsonl')
    writeFileSync(freshJsonl, '{}\n')
    utimesSync(freshJsonl, new Date(nowMs - 5_000), new Date(nowMs - 5_000))
    writeFileSync(
      join(subDir, 'agent-fresh.meta.json'),
      JSON.stringify({
        toolUseId: 'toolu_fresh',
        description: 'Fresh worker',
        finished: false,
      }),
    )

    const doneJsonl = join(subDir, 'agent-done.jsonl')
    writeFileSync(doneJsonl, '{}\n')
    utimesSync(doneJsonl, new Date(nowMs - 2_000), new Date(nowMs - 2_000))
    writeFileSync(
      join(subDir, 'agent-done.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_done', finished: true }),
    )

    const staleJsonl = join(subDir, 'agent-stale.jsonl')
    writeFileSync(staleJsonl, '{}\n')
    const staleDate = new Date(nowMs - SUBAGENT_STALE_MS - 60_000)
    utimesSync(staleJsonl, staleDate, staleDate)
    writeFileSync(
      join(subDir, 'agent-stale.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_stale', finished: false }),
    )

    writeFileSync(
      join(subDir, 'agent-link.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_link', finished: false }),
    )
    symlinkSync(freshJsonl, join(subDir, 'agent-link.jsonl'))

    const found = discoverUnfinishedClaudeSidecars(parentFile, nowMs)
    expect(found.map((r) => r.callId)).toEqual(['toolu_fresh'])
    expect(found[0]?.description).toBe('Fresh worker')
  })

  test('re-promotes after snooze -> cancelSnooze with identical turn/status_ms and catches up on setPaused(false)', async () => {
    const home = makeTempDir('vela-lifecycle-catchup-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const sessionFile = join(projDir, 'parent-life.jsonl')
    const subDir = join(projDir, 'parent-life', 'subagents')
    mkdirSync(subDir, { recursive: true })

    const nowMs = Date.now()
    writeFileSync(
      sessionFile,
      `${[
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(nowMs - 5_000).toISOString(),
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_life_1',
                name: 'Agent',
                input: {
                  description: 'Lifecycle worker',
                  run_in_background: true,
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: new Date(nowMs - 4_000).toISOString(),
          toolUseResult: {
            status: 'async_launched',
            isAsync: true,
            agentId: 'lf1',
          },
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_life_1',
                content: 'ok',
              },
            ],
          },
        }),
      ].join('\n')}\n`,
    )
    const subMeta = join(subDir, 'agent-lf1.meta.json')
    writeFileSync(
      subMeta,
      JSON.stringify({ toolUseId: 'toolu_life_1', finished: false }),
    )
    writeFileSync(join(subDir, 'agent-lf1.jsonl'), '{}\n')

    const idleTerm = makeTerminal('t-life', {
      turn: 5,
      status: { state: 'idle', app: 'claude-code' },
      status_ms: 99_000,
    })
    let activeMap: Record<string, HerdrActiveSubagentsState> = {}
    let snap = makeSnapshot([idleTerm])

    const service = new HerdrActiveSubagentsService({
      client: {
        getSnapshot: () => snap,
        setActiveSubagents: (next) => {
          activeMap = next
          snap = { ...snap, activeSubagents: next }
        },
      },
      getCachedBinding: () => ({
        kind: 'file',
        engine: 'claude',
        path: sessionFile,
        sessionId: 'parent-life',
      }),
      homeDir: home,
      activeRecheckMs: 60_000,
    })

    // 1. Initial idle observation promotes active subagent.
    service.observeSnapshot(snap)
    await Bun.sleep(25)
    expect(activeMap['t-life']?.count).toBe(1)

    // 2. Snooze terminal (identical turn|state|status_ms) -> clears activeSubagents & prevTurnKey.
    snap = makeSnapshot([idleTerm], {
      snoozed: {
        't-life': {
          terminal: 't-life',
          resumeAtMs: nowMs + 60_000,
          snoozedAtMs: nowMs,
          reason: 'usage_limit',
          auto: true,
        },
      },
    })
    service.observeSnapshot(snap)
    expect(service.hasActiveSubagents('t-life')).toBe(false)
    expect(activeMap['t-life']).toBeUndefined()

    // 3. cancelSnooze (STILL identical turn=5, state='idle', status_ms=99_000!) -> MUST immediately re-promote!
    snap = makeSnapshot([idleTerm])
    service.observeSnapshot(snap)
    await Bun.sleep(25)
    expect(service.hasActiveSubagents('t-life')).toBe(true)
    expect(activeMap['t-life']?.count).toBe(1)

    // 4. Pause while working, transition to idle while paused, then setPaused(false) -> MUST catch up!
    const workingTerm = makeTerminal('t-life', {
      turn: 6,
      status: { state: 'working', app: 'claude-code' },
      status_ms: 100_000,
    })
    service.forgetTerminal('t-life')
    snap = makeSnapshot([workingTerm])
    service.observeSnapshot(snap)
    service.setPaused(true)

    snap = makeSnapshot([
      makeTerminal('t-life', {
        turn: 6,
        status: { state: 'idle', app: 'claude-code' },
        status_ms: 101_000,
      }),
    ])
    service.observeSnapshot(snap)
    await Bun.sleep(25)
    expect(service.hasActiveSubagents('t-life')).toBe(false)

    service.setPaused(false)
    await Bun.sleep(25)
    expect(service.hasActiveSubagents('t-life')).toBe(true)
    expect(activeMap['t-life']?.count).toBe(1)

    // 5. Pause while active, finish sidecar on disk, unpause -> MUST immediately settle!
    service.setPaused(true)
    writeFileSync(
      subMeta,
      JSON.stringify({ toolUseId: 'toolu_life_1', finished: true }),
    )
    service.setPaused(false)
    await Bun.sleep(25)
    expect(service.hasActiveSubagents('t-life')).toBe(false)

    service.dispose()
  })
})
