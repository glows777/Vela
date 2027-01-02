import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProviderDefinition } from '@glows777/vela'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import { HerdrReplySuggestionService } from '../src/main/herdr/reply-suggestions.ts'
import {
  computeStepGroupKey,
  HerdrStepSummaryService,
  STEP_SUMMARY_DB_FILENAME,
} from '../src/main/herdr/step-summary-service.ts'
import {
  createDirectUtilityModelRunner,
  type UtilityModelRunner,
} from '../src/main/herdr/utility-model.ts'
import { extractReplyOffers } from '../src/shared/herdr-reply-offers.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from './support/fixtures.ts'

const tempDirs: string[] = []
const activeBridges: BridgeServerHandle[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []

function makeTempDir(prefix: string): string {
  return makeTrackedTempDir(tempDirs, prefix, { realpath: true })
}

afterEach(async () => {
  while (activeSockets.length > 0) {
    try {
      activeSockets.pop()?.close()
    } catch {}
  }
  while (activeBridges.length > 0) {
    await activeBridges.pop()?.dispose()
  }
  while (activeCores.length > 0) {
    await activeCores.pop()?.close()
  }
  cleanupTrackedTempDirs(tempDirs)
})

describe('End-to-end HerdrRuntime + Mobile Bridge WS background intelligence', () => {
  test('enriches settled transcript step groups and answers getReplySuggestions & getStepSummaries over Bridge WS', async () => {
    const dir = makeTempDir('vela-e2e-intel-')
    const claudeProjectDir = join(dir, '.claude', 'projects', 'demo')
    mkdirSync(claudeProjectDir, { recursive: true })
    const transcriptFile = join(claudeProjectDir, 'claude-session.jsonl')
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-12-28T06:00:00.000Z',
        message: { role: 'user', content: 'Check the build and tests.' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1-tool',
        timestamp: '2026-12-28T06:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'Bash',
              input: { command: 'bun test apps/desktop' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u1-res',
        timestamp: '2026-12-28T06:00:02.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-1',
              content: '42 passed, 0 failed',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1-final',
        timestamp: '2026-12-28T06:00:03.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: 'All 42 desktop tests passed. Want me to push and open a PR?',
            },
          ],
        },
      }),
    ]
    writeFileSync(transcriptFile, `${lines.join('\n')}\n`, 'utf8')

    const core = new FakeHerdrCore()
    activeCores.push(core)
    core.terminals.set(
      't-claude',
      makeTerminalRecord('t-claude', {
        argv: ['claude'],
        cwd: dir,
        state: 'live',
        turn: 1,
        reported: true,
        status: { state: 'idle', app: 'claude' },
        labels: {
          'vela.gui_launch': '1',
          'vela.transcript_path': transcriptFile,
        },
      }),
    )
    await core.listen()

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Slice4 Intel Host',
      configOptions: { configPath: join(dir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: dir },
      userDataDir: join(dir, 'userdata'),
      velaAgentDir: join(dir, 'agent'),
      enableProjects: false,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge)

    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      4_000,
      'bridge connected to fake hc',
    )

    const wsUrl = `${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${bridge.config.token}` },
    } as unknown as string[])
    activeSockets.push(ws)

    const responses = new Map<
      string,
      { ok: boolean; data?: unknown; error?: { code: string; message: string } }
    >()
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', (err) => reject(err), { once: true })
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return
        const msg = JSON.parse(ev.data) as Record<string, unknown>
        if (msg.type === 'res' && typeof msg.id === 'string') {
          responses.set(
            msg.id,
            msg as {
              ok: boolean
              data?: unknown
              error?: { code: string; message: string }
            },
          )
        }
      })
    })

    const rpc = async (id: string, payload: Record<string, unknown>) => {
      ws.send(JSON.stringify({ type: 'req', id, scope: 'herdr', payload }))
      await waitFor(() => responses.has(id), 4_000, `rpc ${id}`)
      return responses.get(id)!
    }

    // Bind transcript over Bridge WS -> settled step group receives deterministic segmentKey.
    const bindRes = await rpc('r-bind', {
      method: 'bindTranscript',
      terminal: 't-claude',
      sessionId: 'claude-session',
      path: transcriptFile,
    })
    expect(bindRes.ok).toBe(true)
    const bound = bindRes.data as {
      canonicalTurns?: Array<{
        segments: Array<{
          kind: string
          group?: { segmentKey?: string; commandCount?: number }
        }>
      }>
    }
    const stepSeg = bound.canonicalTurns
      ?.flatMap((t) => t.segments)
      .find((s) => s.kind === 'steps')
    expect(stepSeg?.group?.segmentKey).toMatch(/^herdr:[0-9a-f]{16}$/)

    // Query getReplySuggestions -> returns zero-LLM fallback chip immediately when unconfigured.
    const replyRes = await rpc('r-reply', {
      method: 'getReplySuggestions',
      terminal: 't-claude',
    })
    expect(replyRes.ok).toBe(true)
    const replyData = replyRes.data as {
      terminal: string
      chips: string[]
      turnHash: string
    }
    expect(replyData.terminal).toBe('t-claude')
    expect(replyData.turnHash.length).toBeGreaterThan(10)
    expect(replyData.chips).toEqual(['Push and open a PR'])

    // Query getStepSummaries -> clean empty result without errors when unconfigured.
    const summaryRes = await rpc('r-sum', {
      method: 'getStepSummaries',
      terminal: 't-claude',
      keys: [stepSeg!.group!.segmentKey!],
    })
    expect(summaryRes.ok).toBe(true)
    expect(summaryRes.data).toEqual({ summaries: {}, pending: [] })

    // Query getSkillSuggestions / acceptSkillSuggestion / dismissSkillSuggestion over Bridge WS.
    const skillSnapRes = await rpc('r-skill-get', {
      method: 'getSkillSuggestions',
      terminal: 't-claude',
    })
    expect(skillSnapRes.ok).toBe(true)
    expect(skillSnapRes.data).toMatchObject({
      terminal: 't-claude',
      silenced: false,
      quietUntilMs: 0,
      suggestions: [],
    })

    const skillAcceptMissing = await rpc('r-skill-accept', {
      method: 'acceptSkillSuggestion',
      terminal: 't-claude',
      id: 'skill_missing',
    })
    expect(skillAcceptMissing.ok).toBe(true)
    expect(skillAcceptMissing.data).toMatchObject({ ok: false })

    const skillDismissMissing = await rpc('r-skill-dismiss', {
      method: 'dismissSkillSuggestion',
      terminal: 't-claude',
      id: 'skill_missing',
    })
    expect(skillDismissMissing.ok).toBe(true)
    expect(skillDismissMissing.data).toMatchObject({ ok: false })
  })
})

describe('Slice 4 adversarial review regressions', () => {
  test('LLM empty replies [] suppresses regex false positive on first settle AND cache hit', async () => {
    const noisyStatement =
      'I can do streaming without buffering, so I enabled it.'
    expect(extractReplyOffers(noisyStatement).length).toBeGreaterThan(0)

    const updates: Array<{
      terminal: string
      chips: string[]
      pending: boolean
    }> = []
    const runner: UtilityModelRunner = {
      isConfigured: () => true,
      resolveTarget: () => ({
        provider: 'deepseek',
        model: 'deepseek-flash',
        ref: 'deepseek/deepseek-flash',
      }),
      generateDetailed: async () => ({
        ok: true,
        text: '{"replies":[]}',
        model: 'deepseek/deepseek-flash',
      }),
      generate: async () => ({
        text: '{"replies":[]}',
        model: 'deepseek/deepseek-flash',
      }),
    }
    const svc = new HerdrReplySuggestionService({
      utilityModel: runner,
      debounceMs: 15,
      onUpdate: (state) => {
        updates.push({
          terminal: state.terminal,
          chips: state.chips,
          pending: state.pending,
        })
      },
    })

    const initial = svc.resolveForTurn({
      terminal: 't-1',
      engine: 'codex',
      isIdle: true,
      messageId: 'm-noisy',
      assistantText: noisyStatement,
    })
    expect(initial.pending).toBe(true)

    await waitFor(() => updates.length === 1, 1_500, 'empty replies push')
    // Authoritative LLM [] suppresses the regex false positive immediately.
    expect(updates[0]).toEqual({ terminal: 't-1', chips: [], pending: false })

    // Subsequent cache hit matches first settle identically ([]).
    const cached = svc.resolveForTurn({
      terminal: 't-1',
      engine: 'codex',
      isIdle: true,
      messageId: 'm-noisy',
      assistantText: noisyStatement,
    })
    expect(cached.pending).toBe(false)
    expect(cached.chips).toEqual([])
    svc.dispose()
  })

  test('direct utility model omits temperature so reasoning models never reject requests', async () => {
    const agentDir = makeTempDir('vela-util-notemp-')
    writeFileSync(
      join(agentDir, 'auth.json'),
      JSON.stringify({ reasoning: { type: 'api_key', key: 'sk-reasoning' } }),
      'utf8',
    )
    let capturedOptions: Record<string, unknown> | null = null
    const reasoningProvider: ProviderDefinition = {
      name: 'reasoning',
      authSource: (cred) => (cred ? 'auth.json' : undefined),
      models: [{ id: 'o4-mini' }],
      createModel: () =>
        ({
          doGenerate: async (opts: Record<string, unknown>) => {
            capturedOptions = opts
            return { content: [{ type: 'text', text: '{"replies":[]}' }] }
          },
        }) as unknown as ReturnType<ProviderDefinition['createModel']>,
    }
    const runner = createDirectUtilityModelRunner({
      agentDir,
      userDataDir: agentDir,
      env: {},
      getUtilityModelPreference: () => 'reasoning/o4-mini',
      extraProviders: { reasoning: reasoningProvider },
    })
    const res = await runner.generateDetailed({
      system: 'Return JSON',
      prompt: 'Test',
      maxOutputTokens: 96,
    })
    expect(res.ok).toBe(true)
    expect(capturedOptions).not.toBeNull()
    expect('temperature' in capturedOptions!).toBe(false)
    expect(capturedOptions!.maxOutputTokens).toBe(96)
  })

  test('HerdrStepSummaryService clears subscribersByKey on provider failure and malformed output', async () => {
    let mode: 'error' | 'malformed' = 'error'
    const runner: UtilityModelRunner = {
      isConfigured: () => true,
      resolveTarget: () => ({
        provider: 'deepseek',
        model: 'deepseek-flash',
        ref: 'deepseek/deepseek-flash',
      }),
      generateDetailed: async () =>
        mode === 'error'
          ? { ok: false, reason: 'error', error: 'upstream 500' }
          : {
              ok: true,
              text: 'not-json-at-all',
              model: 'deepseek/deepseek-flash',
            },
      generate: async () => null,
    }
    const svc = new HerdrStepSummaryService({
      dbPath: ':memory:',
      utilityModel: runner,
      breakerThreshold: 5,
    })

    const toolsErr = [{ name: 'Bash', input: { command: 'echo err' } }]
    svc.enqueue({
      terminal: 't-1',
      segmentKey: computeStepGroupKey(toolsErr),
      settled: true,
      tools: toolsErr,
    })
    expect(await svc.waitIdle(1_500)).toBe(true)
    expect(svc.subscriberCount).toBe(0)

    mode = 'malformed'
    const toolsBad = [{ name: 'Bash', input: { command: 'echo bad' } }]
    svc.enqueue({
      terminal: 't-1',
      segmentKey: computeStepGroupKey(toolsBad),
      settled: true,
      tools: toolsBad,
    })
    expect(await svc.waitIdle(1_500)).toBe(true)
    expect(svc.subscriberCount).toBe(0)
    svc.dispose()
  })

  test('corrupt/unopenable step-summary SQLite cache fails closed with diagnostic and 0 LLM calls', () => {
    const dir = makeTempDir('vela-step-corrupt-')
    const corruptPath = join(dir, STEP_SUMMARY_DB_FILENAME)
    writeFileSync(corruptPath, 'NOT A VALID SQLITE DATABASE HEADER', 'utf8')

    let llmCalls = 0
    const dbErrors: Array<{ path: string; msg: string }> = []
    const runner: UtilityModelRunner = {
      isConfigured: () => true,
      resolveTarget: () => ({
        provider: 'deepseek',
        model: 'deepseek-flash',
        ref: 'deepseek/deepseek-flash',
      }),
      generateDetailed: async () => {
        llmCalls++
        return {
          ok: true,
          text: '{"en":"Should never run","zh":"不应运行"}',
          model: 'deepseek/deepseek-flash',
        }
      },
      generate: async () => null,
    }
    const svc = new HerdrStepSummaryService({
      userDataDir: dir,
      utilityModel: runner,
      onError: (err, dbPath) => {
        dbErrors.push({
          path: dbPath,
          msg: err instanceof Error ? err.message : String(err),
        })
      },
    })

    const tools = [{ name: 'Bash', input: { command: 'bun test' } }]
    const key = computeStepGroupKey(tools)
    const batch = svc.resolveBatch([
      { terminal: 't-1', segmentKey: key, settled: true, tools },
    ])
    expect(batch).toEqual({ summaries: {}, pending: [] })
    expect(
      svc.enqueue({ terminal: 't-1', segmentKey: key, settled: true, tools }),
    ).toBe(false)
    expect(llmCalls).toBe(0)
    expect(dbErrors).toHaveLength(1)
    expect(dbErrors[0]!.path).toBe(corruptPath)
    svc.dispose()
  })

  test('computeStepGroupKey distinguishes passing vs failing identical tool commands', () => {
    const passKey = computeStepGroupKey([
      { name: 'Bash', input: { command: 'bun test' }, isError: false },
    ])
    const failKey = computeStepGroupKey([
      { name: 'Bash', input: { command: 'bun test' }, isError: true },
    ])
    expect(passKey).toMatch(/^herdr:[0-9a-f]{16}$/)
    expect(failKey).toMatch(/^herdr:[0-9a-f]{16}$/)
    expect(failKey).not.toBe(passKey)
  })

  test('Claude cache hit still probes readClaudeDimSuggestion (#1) without extra LLM calls', async () => {
    let llmCalls = 0
    let claudeProbes = 0
    const updates: Array<{ chips: string[]; pending: boolean }> = []
    const runner: UtilityModelRunner = {
      isConfigured: () => true,
      resolveTarget: () => ({
        provider: 'deepseek',
        model: 'deepseek-flash',
        ref: 'deepseek/deepseek-flash',
      }),
      generateDetailed: async () => {
        llmCalls++
        return {
          ok: true,
          text: '{"replies":["Open PR","Check iOS"]}',
          model: 'deepseek/deepseek-flash',
        }
      },
      generate: async () => null,
    }
    const svc = new HerdrReplySuggestionService({
      utilityModel: runner,
      debounceMs: 15,
      readClaudeDimSuggestion: async () => {
        claudeProbes++
        return claudeProbes === 1 ? 'First dim prompt' : 'Reopened dim prompt'
      },
      onUpdate: (state) => {
        updates.push({ chips: state.chips, pending: state.pending })
      },
    })

    const input = {
      terminal: 't-ios-claude',
      engine: 'claude',
      isIdle: true,
      messageId: 'm-reopen',
      assistantText: 'Ready. Want me to open the PR?',
    }
    svc.resolveForTurn(input)
    await waitFor(() => updates.length === 1, 1_500, 'first claude settle')
    expect(llmCalls).toBe(1)
    expect(claudeProbes).toBe(1)
    expect(updates[0]!.chips).toEqual([
      'First dim prompt',
      'Open PR',
      'Check iOS',
    ])

    // Reopen same cached turn (e.g. iOS re-opening chat): 0 extra LLM calls, still probes Claude #1!
    const reopened = svc.resolveForTurn(input)
    expect(reopened.pending).toBe(true)
    expect(reopened.chips).toEqual(['Open PR', 'Check iOS'])
    await waitFor(() => updates.length === 2, 1_500, 'reopened claude probe')
    expect(llmCalls).toBe(1)
    expect(claudeProbes).toBe(2)
    expect(updates[1]!.chips).toEqual([
      'Reopened dim prompt',
      'Open PR',
      'Check iOS',
    ])
    svc.dispose()
  })
})
