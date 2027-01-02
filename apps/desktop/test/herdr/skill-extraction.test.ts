import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { ProviderDefinition } from '@glows777/vela'
import { applyDesktopPreferences } from '../../src/main/desktop-maintenance.ts'
import { createHerdrIntelligenceServices } from '../../src/main/herdr/intelligence-wiring.ts'
import {
  buildSkillAnalysisPrompt,
  buildSkillConversationSummary,
  buildSkillGenerationPrompt,
  countSettledToolCalls,
  SKILL_SUMMARY_TOTAL_MAX_CHARS,
} from '../../src/main/herdr/skill-extraction-prompts.ts'
import {
  HerdrSkillExtractionService,
  SKILL_EXTRACTION_DB_FILENAME,
} from '../../src/main/herdr/skill-extraction-service.ts'
import type { TerminalLifecycleEvent } from '../../src/main/herdr/terminal-lifecycle/index.ts'
import {
  createDirectUtilityModelRunner,
  type UtilityModelRunner,
} from '../../src/main/herdr/utility-model.ts'
import { loadPreferences, savePreferences } from '../../src/main/preferences.ts'
import type { Message } from '../../src/shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import { waitFor } from '../herdr-fake-core.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const tempDirs: string[] = []
const activeServices: Array<{ dispose(): void }> = []

function makeTempDir(prefix: string): string {
  return makeTrackedTempDir(tempDirs, prefix, { realpath: true })
}

function makeMessagesWithTools(toolCount: number, prefix = 'msg'): Message[] {
  const tools = Array.from({ length: toolCount }, (_, i) => ({
    id: `tc-${i + 1}`,
    name: i % 2 === 0 ? 'Bash' : 'Edit',
    input: { command: `step-${i + 1}` },
    status: 'done' as const,
  }))
  return [
    {
      id: `${prefix}-u1`,
      sessionId: 'sess-1',
      role: 'user',
      text: 'Set up staging deployment with automated health checks.',
      createdAt: '2027-01-02T00:00:00.000Z',
    },
    {
      id: `${prefix}-a1`,
      sessionId: 'sess-1',
      role: 'assistant',
      text: 'Completed the 5-step staging deployment workflow and verified health checks.',
      tools,
      createdAt: '2027-01-02T00:01:00.000Z',
    },
  ]
}

function makeTurn(
  sessionKey: string,
  tools: number,
  extra?: Partial<{
    terminal: string
    turnId: string
    isAgent: boolean
    isSubagent: boolean
  }>,
) {
  return {
    terminal: extra?.terminal ?? 't1',
    sessionKey,
    turnId: extra?.turnId ?? 'turn-1',
    messages: makeMessagesWithTools(tools),
    isAgent: extra?.isAgent ?? true,
    ...(extra?.isSubagent ? { isSubagent: true } : {}),
  }
}

function makeSkillMd(
  slug: string,
  desc = 'Automate staging deployments.',
): string {
  return `---\nname: ${slug}\ndescription: ${desc}\nallowed-tools:\n  - Bash\n  - Read\n---\n\n# ${slug}\n\n1. Run tests.\n2. Deploy to staging.\n`
}

function createScriptedRunner(
  responses: Array<
    | { ok: true; text: string; model?: string }
    | {
        ok: false
        reason: 'disabled' | 'unconfigured' | 'aborted' | 'timeout' | 'error'
        error?: string
      }
  >,
  configured = true,
): {
  runner: UtilityModelRunner
  calls: Array<{
    system: string
    prompt: string
    maxOutputTokens?: number
    timeoutMs?: number
  }>
} {
  const calls: Array<{
    system: string
    prompt: string
    maxOutputTokens?: number
    timeoutMs?: number
  }> = []
  let idx = 0
  const runner: UtilityModelRunner = {
    isConfigured: () => configured,
    resolveTarget: () =>
      configured
        ? {
            provider: 'deepseek',
            model: 'deepseek-flash',
            ref: 'deepseek/deepseek-flash',
          }
        : null,
    generateDetailed: async (input) => {
      calls.push({
        system: input.system,
        prompt: input.prompt,
        maxOutputTokens: input.maxOutputTokens,
        timeoutMs: input.timeoutMs,
      })
      const next = responses[Math.min(idx++, responses.length - 1)]
      if (!next) {
        return { ok: false, reason: 'error', error: 'No scripted response' }
      }
      if (!next.ok) return next
      return {
        ok: true,
        text: next.text,
        model: next.model ?? 'deepseek/deepseek-flash',
      }
    },
    generate: async () => null,
  }
  return { runner, calls }
}

afterEach(() => {
  while (activeServices.length > 0) {
    activeServices.pop()?.dispose()
  }
  cleanupTrackedTempDirs(tempDirs)
})

describe('Utility model opt-in ceiling and bounded conversation summarizer', () => {
  test('allows per-call maxOutputTokens up to 4096 and timeoutMs up to 60000 while keeping defaults unchanged', async () => {
    const agentDir = makeTempDir('vela-util-ceiling-')
    writeFileSync(
      join(agentDir, 'auth.json'),
      JSON.stringify({ custom: { type: 'api_key', key: 'sk-test' } }),
      'utf8',
    )
    const capturedTokens: number[] = []
    const customProvider: ProviderDefinition = {
      name: 'custom',
      authSource: (cred) => (cred ? 'auth.json' : undefined),
      models: [{ id: 'fast' }],
      createModel: () =>
        ({
          doGenerate: async (opts: { maxOutputTokens: number }) => {
            capturedTokens.push(opts.maxOutputTokens)
            return { content: [{ type: 'text', text: 'ok' }] }
          },
        }) as unknown as ReturnType<ProviderDefinition['createModel']>,
    }

    const runner = createDirectUtilityModelRunner({
      agentDir,
      userDataDir: agentDir,
      env: {},
      getUtilityModelPreference: () => 'custom/fast',
      extraProviders: { custom: customProvider },
    })

    // Default unchanged (220).
    await runner.generateDetailed({ system: 's', prompt: 'p' })
    // Opt-in up to 4096 passes through.
    await runner.generateDetailed({
      system: 's',
      prompt: 'p',
      maxOutputTokens: 4_096,
      timeoutMs: 60_000,
    })
    // Above ceiling clamps to 4096.
    await runner.generateDetailed({
      system: 's',
      prompt: 'p',
      maxOutputTokens: 12_000,
      timeoutMs: 120_000,
    })

    expect(capturedTokens).toEqual([220, 4_096, 4_096])

    // Timeout clamping fires abort cleanly on stalled provider + prompt builders bound inventory & existing content.
    const slowRunner = createDirectUtilityModelRunner({
      agentDir,
      userDataDir: agentDir,
      env: {},
      getUtilityModelPreference: () => 'custom/fast',
      extraProviders: {
        custom: {
          ...customProvider,
          createModel: () =>
            ({
              doGenerate: async (opts: { abortSignal?: AbortSignal }) =>
                await new Promise((_r, reject) =>
                  opts.abortSignal?.addEventListener('abort', () =>
                    reject(opts.abortSignal?.reason ?? new Error('aborted')),
                  ),
                ),
            }) as unknown as ReturnType<ProviderDefinition['createModel']>,
        },
      },
    })
    const timedOut = await slowRunner.generateDetailed({
      system: 's',
      prompt: 'p',
      timeoutMs: 50,
    })
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) expect(timedOut.reason).toBe('timeout')

    const many = Array.from({ length: 80 }, (_, idx) => ({
      name: `skill-${idx}`,
      description: `L1\nL2 ${'d'.repeat(250)}`,
      path: `/tmp/skill-${idx}`,
    }))
    const ap = buildSkillAnalysisPrompt({
      summary: 's',
      toolCallCount: 5,
      existingSkills: many,
    })
    expect(ap.prompt.length).toBeLessThan(6_000)
    expect(ap.prompt).not.toContain('L1\nL2')
    const gp = buildSkillGenerationPrompt({
      summary: 's',
      skillName: 'skill-0',
      skillDescription: 'd',
      existingSkillToUpdate: 'skill-0',
      existingContent: 'A'.repeat(20_000),
    })
    expect(gp.prompt.length).toBeLessThan(13_500)
    expect(gp.prompt).toContain('...(truncated)')
  })

  test('builds bounded summary <= 18,000 chars and collapses tools to [Tool: name]', () => {
    const messages: Message[] = []
    for (let i = 0; i < 14; i++) {
      messages.push({
        id: `m-${i}`,
        sessionId: 's1',
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `${'🚀'.repeat(2_000)} segment-${i}`,
        tools:
          i % 2 === 1
            ? [
                {
                  id: `t-${i}-done`,
                  name: 'run_command',
                  status: 'done',
                },
                {
                  id: `t-${i}-running`,
                  name: 'read_file',
                  status: 'running',
                },
              ]
            : undefined,
        createdAt: '2027-01-02T00:00:00.000Z',
      })
    }

    expect(countSettledToolCalls(messages)).toBe(7)
    const summary = buildSkillConversationSummary(messages)
    expect(summary.length).toBeLessThanOrEqual(SKILL_SUMMARY_TOTAL_MAX_CHARS)
    expect(summary).toContain('## Earlier Context (6 messages, condensed)')
    expect(summary).toContain('## Recent Conversation (8 messages)')
    expect(summary).toContain('[Tool: Bash]')
    expect(summary).not.toContain('[Tool: Read]')
  })
})

describe('HerdrSkillExtractionService gates, 2-phase pipeline, backoff, circuit breaker & L3 persistence', () => {
  test('enforces enabled, utilityModel, subagent/non-agent, minToolCalls, and doubling re-analysis gates', async () => {
    let enabled = false
    let minToolCalls = 5
    const { runner, calls } = createScriptedRunner([
      {
        ok: true,
        text: JSON.stringify({
          worthy: false,
          skillName: '',
          skillDescription: '',
          reasoning: 'Not reusable',
          existingSkillToUpdate: null,
        }),
      },
    ])
    const svc = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: runner,
      getSettings: () => ({ enabled, minToolCalls, autoSave: false }),
    })
    activeServices.push(svc)

    // 1. Disabled -> 0 calls.
    expect(await svc.analyzeTurn(makeTurn('claude:s1', 6))).toBeNull()
    expect(calls).toHaveLength(0)

    enabled = true

    // 2. Non-agent shell & subagent -> 0 calls.
    await svc.analyzeTurn(makeTurn('claude:s1', 6, { isAgent: false }))
    await svc.analyzeTurn(makeTurn('claude:s1', 6, { isSubagent: true }))
    expect(calls).toHaveLength(0)

    // 3. Below minToolCalls (4 < 5) -> 0 calls.
    await svc.analyzeTurn(makeTurn('claude:s1', 4))
    expect(calls).toHaveLength(0)

    // 4. Reaches minToolCalls (5 >= 5) -> 1 Judge call (worthy=false, no Author call).
    await svc.analyzeTurn(makeTurn('claude:s1', 5))
    expect(calls).toHaveLength(1)

    // 5-8. Doubling gate: 9 skipped (4 < 5), 10 runs (5 >= 5), 19 skipped (9 < 10), 20 runs (10 >= 10).
    await svc.analyzeTurn(makeTurn('claude:s1', 9, { turnId: 'turn-2' }))
    expect(calls).toHaveLength(1)
    await svc.analyzeTurn(makeTurn('claude:s1', 10, { turnId: 'turn-3' }))
    expect(calls).toHaveLength(2)
    await svc.analyzeTurn(makeTurn('claude:s1', 19, { turnId: 'turn-4' }))
    expect(calls).toHaveLength(2)
    await svc.analyzeTurn(makeTurn('claude:s1', 20, { turnId: 'turn-5' }))
    expect(calls).toHaveLength(3)

    // 9. minToolCalls clamping: 1 clamps to 3.
    minToolCalls = 1
    await svc.analyzeTurn(makeTurn('codex:s2', 2, { terminal: 't2' }))
    expect(calls).toHaveLength(3)
    await svc.analyzeTurn(makeTurn('codex:s2', 3, { terminal: 't2' }))
    expect(calls).toHaveLength(4)

    // 10. Unconfigured utility model -> 0 LLM calls.
    const unconfigured = createScriptedRunner([], false)
    const svcOff = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: unconfigured.runner,
    })
    activeServices.push(svcOff)
    await svcOff.analyzeTurn(makeTurn('pi:s3', 10, { terminal: 't3' }))
    expect(unconfigured.calls).toHaveLength(0)

    // 11. Mid-flight opt-out: disabling enabled while Author LLM is in flight prevents persistence/install.
    let midFlightEnabled = true
    const midRunner: UtilityModelRunner = {
      isConfigured: () => true,
      resolveTarget: () => ({
        provider: 'deepseek',
        model: 'deepseek-flash',
        ref: 'deepseek/deepseek-flash',
      }),
      generateDetailed: async (inp) => {
        if (inp.prompt.includes('Respond with JSON only')) {
          return {
            ok: true,
            text: JSON.stringify({
              worthy: true,
              skillName: 'mid-flight',
              skillDescription: 'Mid-flight test.',
              reasoning: 'Good',
              existingSkillToUpdate: null,
            }),
            model: 'deepseek/deepseek-flash',
          }
        }
        midFlightEnabled = false
        return {
          ok: true,
          text: makeSkillMd('mid-flight', 'Mid-flight test.'),
          model: 'deepseek/deepseek-flash',
        }
      },
      generate: async () => null,
    }
    const midSvc = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: midRunner,
      getSettings: () => ({ enabled: midFlightEnabled, autoSave: true }),
    })
    activeServices.push(midSvc)
    expect(await midSvc.analyzeTurn(makeTurn('claude:mid', 6))).toBeNull()
    expect(midSvc.suggestionRowCount()).toBe(0)
  })

  test('runs 2-phase Judge + Author, supports existing skill update detection, and respects exponential backoff [1,3,7,14,30] + accept reset', async () => {
    const home = makeTempDir('vela-skill-backoff-home-')
    mkdirSync(join(home, '.claude'), { recursive: true })
    let nowMs = 1_700_000_000_000

    const expectedDays = [1, 3, 7, 14, 30, 30]
    const responses: Array<{ ok: true; text: string }> = []
    for (let i = 0; i < expectedDays.length + 2; i++) {
      const slug = `workflow-${i + 1}`
      responses.push(
        {
          ok: true,
          text: JSON.stringify({
            worthy: true,
            skillName: slug,
            skillDescription: `Workflow ${i + 1} automation.`,
            reasoning: 'Reusable multi-step workflow.',
            existingSkillToUpdate: null,
          }),
        },
        { ok: true, text: makeSkillMd(slug, `Workflow ${i + 1} automation.`) },
      )
    }

    const { runner, calls } = createScriptedRunner(responses)
    const updates: Array<{ id: string; status: string }> = []
    const svc = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: runner,
      installerOptions: { home, env: { HOME: home } },
      now: () => nowMs,
      onSuggestionUpdate: (u) => {
        updates.push({ id: u.suggestion.id, status: u.suggestion.status })
      },
    })
    activeServices.push(svc)

    for (let i = 0; i < expectedDays.length; i++) {
      const sessionKey = `claude:dismiss-${i + 1}`
      const suggestion = await svc.analyzeTurn({
        terminal: `t-${i + 1}`,
        sessionKey,
        turnId: `turn-${i + 1}`,
        messages: makeMessagesWithTools(5),
        isAgent: true,
      })
      expect(suggestion).not.toBeNull()
      expect(suggestion!.status).toBe('pending')

      const dismissed = svc.dismissSuggestion(suggestion!.id)
      expect(dismissed.ok).toBe(true)
      expect(dismissed.suggestion?.status).toBe('dismissed')

      const backoff = svc.getBackoffState()
      expect(backoff.dismissStreak).toBe(i + 1)
      expect(backoff.quietUntilMs).toBe(nowMs + expectedDays[i]! * DAY_MS)

      // During quiet window, another session is blocked with 0 LLM calls.
      const callsBefore = calls.length
      nowMs += expectedDays[i]! * DAY_MS - 1_000
      const blocked = await svc.analyzeTurn({
        terminal: `t-blocked-${i + 1}`,
        sessionKey: `codex:blocked-${i + 1}`,
        turnId: 'turn-b',
        messages: makeMessagesWithTools(10),
        isAgent: true,
      })
      expect(blocked).toBeNull()
      expect(calls.length).toBe(callsBefore)

      // Advance past quiet window.
      nowMs += 2_000

      // Silenced session remains permanently blocked even after global quiet expires!
      const silencedAgain = await svc.analyzeTurn({
        terminal: `t-${i + 1}`,
        sessionKey,
        turnId: 'turn-after',
        messages: makeMessagesWithTools(25),
        isAgent: true,
      })
      expect(silencedAgain).toBeNull()
      expect(calls.length).toBe(callsBefore)
    }

    // Now accept a new suggestion -> installs skill and resets global backoff streak to 0!
    const acceptedCandidate = await svc.analyzeTurn({
      terminal: 't-accept',
      sessionKey: 'agy:accept-1',
      turnId: 'turn-a',
      messages: makeMessagesWithTools(6),
      isAgent: true,
    })
    expect(acceptedCandidate).not.toBeNull()
    expect(
      existsSync(
        join(
          home,
          '.agents',
          'skills',
          acceptedCandidate!.skillName,
          'SKILL.md',
        ),
      ),
    ).toBe(false)

    const accepted = svc.acceptSuggestion(acceptedCandidate!.id)
    expect(accepted.ok).toBe(true)
    expect(accepted.suggestion?.status).toBe('accepted')
    expect(accepted.suggestion?.syncedEngines).toEqual(['vela', 'claude'])
    expect(svc.getBackoffState()).toEqual({ dismissStreak: 0, quietUntilMs: 0 })
    expect(
      existsSync(
        join(
          home,
          '.agents',
          'skills',
          acceptedCandidate!.skillName,
          'SKILL.md',
        ),
      ),
    ).toBe(true)

    // Subsequent extraction receives existing personal skills in Phase 1 user prompt
    // while keeping the system prompt byte-for-byte invariant for prompt caching.
    const callsBeforeInventory = calls.length
    const nextSug = await svc.analyzeTurn({
      terminal: 't-inv',
      sessionKey: 'pi:inv-1',
      turnId: 'turn-inv',
      messages: makeMessagesWithTools(6),
      isAgent: true,
    })
    expect(nextSug).not.toBeNull()
    expect(calls[callsBeforeInventory]!.prompt).toContain(
      acceptedCandidate!.skillName,
    )
    expect(calls[callsBeforeInventory]!.system).toBe(calls[0]!.system)
    expect(calls[callsBeforeInventory]!.system).not.toContain(
      acceptedCandidate!.skillName,
    )

    // Phase 2 update flow: existingSkillToUpdate -> action='updated' + cross-terminal ownership enforcement.
    const existingSlug = acceptedCandidate!.skillName
    const updateRunner = createScriptedRunner([
      {
        ok: true,
        text: JSON.stringify({
          worthy: true,
          skillName: existingSlug,
          skillDescription: 'Updated workflow.',
          reasoning: 'Adds smoke check.',
          existingSkillToUpdate: existingSlug,
        }),
      },
      { ok: true, text: makeSkillMd(existingSlug, 'Updated workflow.') },
    ])
    const updateSvc = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: updateRunner.runner,
      installerOptions: { home, env: { HOME: home } },
    })
    activeServices.push(updateSvc)
    const updSug = await updateSvc.analyzeTurn({
      terminal: 't-upd',
      sessionKey: 'claude:upd-1',
      turnId: 'turn-upd',
      messages: makeMessagesWithTools(6),
      isAgent: true,
    })
    expect(updSug?.action).toBe('updated')
    expect(updateRunner.calls[1]!.prompt).toContain(
      '## Existing Skill Content:',
    )
    expect(
      updateSvc.acceptSuggestion(updSug!.id, { terminal: 't-wrong' }).ok,
    ).toBe(false)
    expect(
      updateSvc.dismissSuggestion(updSug!.id, { terminal: 't-wrong' }).ok,
    ).toBe(false)
    const acceptedUpd = updateSvc.acceptSuggestion(updSug!.id, {
      terminal: 't-upd',
    })
    expect(acceptedUpd.ok).toBe(true)
    expect(acceptedUpd.suggestion?.action).toBe('updated')
    expect(
      readFileSync(
        join(home, '.agents', 'skills', existingSlug, 'SKILL.md'),
        'utf8',
      ),
    ).toContain('Updated workflow.')
    expect(updates.length).toBeGreaterThan(0)
  })

  test('circuit breaker pauses after 3 provider errors, resumes after pause, and corrupt SQLite fails closed with 0 LLM calls', async () => {
    let nowMs = 1_700_000_000_000
    const { runner, calls } = createScriptedRunner([
      { ok: false, reason: 'error', error: '503' },
      { ok: false, reason: 'timeout', error: 'timed out' },
      { ok: false, reason: 'error', error: '502' },
      {
        ok: true,
        text: JSON.stringify({
          worthy: false,
          skillName: '',
          skillDescription: '',
          reasoning: 'none',
          existingSkillToUpdate: null,
        }),
      },
    ])

    const svc = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: runner,
      breakerThreshold: 3,
      breakerPauseMs: 60_000,
      now: () => nowMs,
    })
    activeServices.push(svc)

    for (let i = 0; i < 3; i++) {
      await svc.analyzeTurn(makeTurn(`vela:err-${i}`, 6, { turnId: 't' }))
    }
    expect(calls).toHaveLength(3)
    expect(svc.isBreakerOpen()).toBe(true)

    // Open breaker skips with 0 LLM calls.
    await svc.analyzeTurn(makeTurn('vela:err-4', 6, { turnId: 't' }))
    expect(calls).toHaveLength(3)

    // After breaker pause, resumes cleanly.
    nowMs += 60_001
    expect(svc.isBreakerOpen()).toBe(false)
    await svc.analyzeTurn(makeTurn('vela:err-5', 6, { turnId: 't' }))
    expect(calls).toHaveLength(4)

    // Repeated Judge-succeeds + Author-fails cycles preserve failure streak and trip breaker after 3 failures.
    const judgeOk = {
      ok: true as const,
      text: JSON.stringify({
        worthy: true,
        skillName: 'retry-flow',
        skillDescription: 'Reusable retry flow.',
        reasoning: 'Good',
        existingSkillToUpdate: null,
      }),
    }
    const authorFail = {
      ok: false as const,
      reason: 'timeout' as const,
      error: 'timed out',
    }
    const authorFailRunner = createScriptedRunner([
      judgeOk,
      authorFail,
      judgeOk,
      authorFail,
      judgeOk,
      authorFail,
    ])
    const authorBreakerSvc = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: authorFailRunner.runner,
      breakerThreshold: 3,
      breakerPauseMs: 60_000,
      now: () => nowMs,
    })
    activeServices.push(authorBreakerSvc)
    for (let i = 0; i < 3; i++) {
      await authorBreakerSvc.analyzeTurn(
        makeTurn('vela:author-fail', 6, { turnId: `t-${i}` }),
      )
    }
    expect(authorFailRunner.calls).toHaveLength(6)
    expect(authorBreakerSvc.isBreakerOpen()).toBe(true)
    await authorBreakerSvc.analyzeTurn(
      makeTurn('vela:author-fail', 6, { turnId: 't-blocked' }),
    )
    expect(authorFailRunner.calls).toHaveLength(6)

    // Corrupt SQLite DB fails closed with onError and 0 LLM calls.
    const corruptDir = makeTempDir('vela-skill-corrupt-')
    writeFileSync(
      join(corruptDir, SKILL_EXTRACTION_DB_FILENAME),
      'CORRUPT_HEADER',
      'utf8',
    )
    const dbErrors: string[] = []
    const corruptRunner = createScriptedRunner([])
    const corruptSvc = new HerdrSkillExtractionService({
      userDataDir: corruptDir,
      utilityModel: corruptRunner.runner,
      onError: (_err, dbPath) => dbErrors.push(dbPath),
    })
    activeServices.push(corruptSvc)
    await corruptSvc.analyzeTurn(makeTurn('claude:c1', 10, { turnId: 't' }))
    expect(dbErrors).toHaveLength(1)
    expect(corruptRunner.calls).toHaveLength(0)
  })

  test('autoSave installs immediately, invalid YAML/slug is rejected, and bounded pruning caps suggestions table', async () => {
    const home = makeTempDir('vela-skill-autosave-')
    mkdirSync(join(home, '.pi'), { recursive: true })
    const { runner } = createScriptedRunner([
      // 1. Invalid slug -> skipped cleanly.
      {
        ok: true,
        text: JSON.stringify({
          worthy: true,
          skillName: '../evil',
          skillDescription: 'bad',
          reasoning: 'bad',
          existingSkillToUpdate: null,
        }),
      },
      // 2. Valid judge, invalid YAML from Author -> skipped cleanly.
      {
        ok: true,
        text: JSON.stringify({
          worthy: true,
          skillName: 'bad-yaml',
          skillDescription: 'bad yaml',
          reasoning: 'bad',
          existingSkillToUpdate: null,
        }),
      },
      { ok: true, text: 'No frontmatter at all!' },
      // 3-6. Four valid auto-saved skills with maxSuggestions = 2.
      ...['skill-one', 'skill-two', 'skill-three'].flatMap((slug) => [
        {
          ok: true as const,
          text: JSON.stringify({
            worthy: true,
            skillName: slug,
            skillDescription: `Desc for ${slug}`,
            reasoning: 'Good',
            existingSkillToUpdate: null,
          }),
        },
        { ok: true as const, text: makeSkillMd(slug, `Desc for ${slug}`) },
      ]),
    ])

    let nowMs = 1_700_000_000_000
    const svc = new HerdrSkillExtractionService({
      dbPath: ':memory:',
      utilityModel: runner,
      getSettings: () => ({ enabled: true, minToolCalls: 5, autoSave: true }),
      installerOptions: { home, env: { HOME: home } },
      maxSuggestions: 2,
      now: () => (nowMs += 100),
    })
    activeServices.push(svc)

    expect(
      await svc.analyzeTurn({
        terminal: 't0',
        sessionKey: 'claude:bad-slug',
        turnId: 't',
        messages: makeMessagesWithTools(5),
        isAgent: true,
      }),
    ).toBeNull()
    expect(
      await svc.analyzeTurn({
        terminal: 't0',
        sessionKey: 'claude:bad-yaml',
        turnId: 't',
        messages: makeMessagesWithTools(5),
        isAgent: true,
      }),
    ).toBeNull()

    for (const slug of ['skill-one', 'skill-two', 'skill-three']) {
      const rec = await svc.analyzeTurn({
        terminal: `t-${slug}`,
        sessionKey: `claude:${slug}`,
        turnId: 't',
        messages: makeMessagesWithTools(5),
        isAgent: true,
      })
      expect(rec?.status).toBe('accepted')
      expect(
        existsSync(join(home, '.agents', 'skills', slug, 'SKILL.md')),
      ).toBe(true)
    }

    expect(svc.suggestionRowCount()).toBe(2)
  })

  test('L3: persists private WAL SQLite across service restarts and writes real multi-engine symlinks in isolated HOME', async () => {
    const home = makeTempDir('vela-l3-home-')
    const userDataDir = makeTempDir('vela-l3-userdata-')
    mkdirSync(join(home, '.claude'), { recursive: true })
    mkdirSync(join(home, '.gemini'), { recursive: true })
    mkdirSync(join(home, '.pi'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })

    const { runner } = createScriptedRunner([
      {
        ok: true,
        text: JSON.stringify({
          worthy: true,
          skillName: 'verify-release',
          skillDescription: 'Verify desktop release artifacts before tagging.',
          reasoning: 'Repeatable release checklist.',
          existingSkillToUpdate: null,
        }),
      },
      {
        ok: true,
        text: makeSkillMd(
          'verify-release',
          'Verify desktop release artifacts before tagging.',
        ),
      },
    ])

    const svc1 = new HerdrSkillExtractionService({
      userDataDir,
      utilityModel: runner,
      installerOptions: { home, env: { HOME: home } },
    })
    const created = await svc1.analyzeTurn({
      terminal: 't-local',
      sessionKey: 'claude:l3-session',
      turnId: 'msg-a1',
      messages: makeMessagesWithTools(6),
      isAgent: true,
    })
    expect(created?.status).toBe('pending')
    svc1.dispose()

    expect(existsSync(join(userDataDir, SKILL_EXTRACTION_DB_FILENAME))).toBe(
      true,
    )

    // Restart brand new service pointing at the same SQLite DB.
    const svc2 = new HerdrSkillExtractionService({
      userDataDir,
      utilityModel: runner,
      installerOptions: { home, env: { HOME: home } },
    })
    activeServices.push(svc2)

    const snap = svc2.getSnapshot('t-local', 'claude:l3-session')
    expect(snap.suggestions).toHaveLength(1)
    expect(snap.suggestions[0]!.id).toBe(created!.id)
    expect(snap.suggestions[0]!.status).toBe('pending')

    // Another session reusing the same terminal address must NOT leak prior session's suggestions.
    expect(
      svc2.getSnapshot('t-local', 'claude:fresh-session').suggestions,
    ).toHaveLength(0)

    const accepted = svc2.acceptSuggestion(created!.id)
    expect(accepted.ok).toBe(true)
    expect(accepted.suggestion?.status).toBe('accepted')
    expect(accepted.suggestion?.syncedEngines).toEqual([
      'vela',
      'codex',
      'claude',
      'agy',
      'pi',
    ])

    const sharedDir = join(home, '.agents', 'skills', 'verify-release')
    expect(readFileSync(join(sharedDir, 'SKILL.md'), 'utf8')).toContain(
      'name: verify-release',
    )
    const realShared = realpathSync(sharedDir)
    for (const engineLink of [
      join(home, '.claude', 'skills', 'verify-release'),
      join(home, '.gemini', 'config', 'skills', 'verify-release'),
      join(home, '.pi', 'agent', 'skills', 'verify-release'),
    ]) {
      expect(lstatSync(engineLink).isSymbolicLink()).toBe(true)
      expect(realpathSync(engineLink)).toBe(realShared)
    }
  })
})

describe('Preferences, intelligence-wiring working->idle, remote SSH cooldown & Host Bridge RPC', () => {
  test('persists skillExtraction preferences and projects defaults into SettingsState', () => {
    const dir = makeTempDir('vela-skill-prefs-')
    expect(loadPreferences(dir)).toEqual({
      theme: 'system',
      chatTextSize: 'default',
    })

    const saved = savePreferences(
      {
        skillExtractionEnabled: false,
        skillExtractionMinToolCalls: 99,
        skillExtractionAutoSave: true,
      },
      dir,
    )
    expect(saved.skillExtractionEnabled).toBe(false)
    expect(saved.skillExtractionMinToolCalls).toBe(15)
    expect(saved.skillExtractionAutoSave).toBe(true)

    const settings = applyDesktopPreferences(
      {
        folder: dir,
        files: {
          config: join(dir, 'config.json'),
          auth: join(dir, 'auth.json'),
        },
        setup: { required: false },
        providers: [],
      },
      dir,
      {
        name: 'Vela',
        version: '0.19.0',
        electron: '0',
        node: '22',
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: false,
      },
      ['en-US'],
    )
    expect(settings.skillExtractionEnabled).toBe(false)
    expect(settings.skillExtractionMinToolCalls).toBe(15)
    expect(settings.skillExtractionAutoSave).toBe(true)

    // Invalid NaN minToolCalls preserves existing saved value instead of resetting to default 5.
    expect(
      savePreferences({ skillExtractionMinToolCalls: Number.NaN }, dir)
        .skillExtractionMinToolCalls,
    ).toBe(15)

    // Resetting back to defaults omits optional keys from desktop-preferences.json.
    const reset = savePreferences(
      {
        skillExtractionEnabled: true,
        skillExtractionMinToolCalls: 5,
        skillExtractionAutoSave: false,
      },
      dir,
    )
    expect(reset.skillExtractionEnabled).toBeUndefined()
    expect(reset.skillExtractionMinToolCalls).toBeUndefined()
    expect(reset.skillExtractionAutoSave).toBeUndefined()
  })

  test('triggers autonomous working->idle extraction using cached transcript and enforces remote SSH >=15s cooldown', async () => {
    const home = makeTempDir('vela-wiring-home-')
    const userDataDir = makeTempDir('vela-wiring-data-')
    let nowMs = 1_700_000_000_000
    let transcriptFetchCalls = 0
    let lastFetchFresh = false
    let watched = false
    let remoteMessages = makeMessagesWithTools(2)
    let cachedState: HerdrTranscriptState<Message> | null = null

    const remoteTerm: HerdrTerminal = {
      address: 'macb/t1',
      machine: 'macb',
      state: 'live',
      cwd: '/repo',
      argv: ['claude'],
      engine: 'claude',
      parent: null,
      labels: {},
      status: { state: 'idle', app: 'claude' },
      turn: 1,
    } as unknown as HerdrTerminal

    const fakeClient = {
      getSnapshot: () => ({
        connection: 'connected',
        machines: [],
        terminals: [remoteTerm],
        docs: {},
        templates: [],
      }),
    }
    const fakeTranscriptService = {
      isWatched: () => watched,
      getCachedBinding: () =>
        cachedState?.binding.kind === 'file' ? cachedState.binding : null,
      getCachedTranscript: () => cachedState,
      getTranscript: async (_addr: string, _watch: boolean, fresh = false) => {
        transcriptFetchCalls++
        lastFetchFresh = fresh
        return {
          terminal: 'macb/t1',
          binding: {
            kind: 'file' as const,
            engine: 'claude' as const,
            sessionId: 'remote-s1',
            source: 'label' as const,
          },
          messages: remoteMessages,
          hasMore: false,
        }
      },
    }

    const { runner } = createScriptedRunner([
      {
        ok: true,
        text: JSON.stringify({
          worthy: true,
          skillName: 'remote-deploy',
          skillDescription: 'Remote deploy workflow.',
          reasoning: 'Reusable',
          existingSkillToUpdate: null,
        }),
      },
      {
        ok: true,
        text: makeSkillMd('remote-deploy', 'Remote deploy workflow.'),
      },
    ])

    const intelligence = createHerdrIntelligenceServices({
      client: fakeClient as never,
      transcriptService: fakeTranscriptService as never,
      userDataDir,
      home,
      env: { HOME: home },
      utilityModel: runner,
      skillExtractionDebounceMs: 10,
      skillExtractionRemoteCooldownMs: 15_000,
      now: () => nowMs,
    })
    activeServices.push(intelligence)

    const pushed: Array<{ terminal: string; slug: string; status: string }> = []
    intelligence.subscribeSkillSuggestion((u) => {
      pushed.push({
        terminal: u.terminal,
        slug: u.suggestion.skillName,
        status: u.suggestion.status,
      })
    })

    const fireWorkingToIdle = (turn: number) => {
      const ev = {
        type: 'phase_changed',
        address: 'macb/t1',
        previousPhase: 'working',
        phase: 'idle',
        isBaseline: false,
        current: { raw: remoteTerm, turn },
      } as unknown as TerminalLifecycleEvent
      intelligence.observeLifecycleEvent(ev)
    }

    // Unwatched terminal: Turn 1 fetches fresh (2 tools -> below threshold), Turn 2 within 15s cooldown is skipped.
    cachedState = {
      terminal: 'macb/t1',
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'remote-s1',
        source: 'label',
      },
      messages: makeMessagesWithTools(2),
      hasMore: false,
    } as unknown as HerdrTranscriptState<Message>
    fireWorkingToIdle(1)
    await waitFor(() => transcriptFetchCalls === 1, 1_500, 'first remote fetch')
    expect(lastFetchFresh).toBe(true)
    nowMs += 5_000
    fireWorkingToIdle(2)
    await new Promise((r) => setTimeout(r, 40))
    expect(transcriptFetchCalls).toBe(1)

    // Unwatched terminal after cooldown: refreshes fresh=true instead of reusing stale Turn-1 cache!
    nowMs += 15_000
    remoteMessages = makeMessagesWithTools(6)
    fireWorkingToIdle(3)
    await waitFor(() => pushed.length === 1, 2_000, 'unwatched fresh refresh')
    expect(transcriptFetchCalls).toBe(2)
    expect(lastFetchFresh).toBe(true)

    // Watched terminal: reuses live cached transcript directly with ZERO extra remote fetches!
    watched = true
    cachedState = {
      terminal: 'macb/t1',
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'remote-s1',
        source: 'label',
      },
      messages: makeMessagesWithTools(12),
      hasMore: false,
    } as unknown as HerdrTranscriptState<Message>
    fireWorkingToIdle(4)
    await new Promise((r) => setTimeout(r, 40))
    expect(transcriptFetchCalls).toBe(2)
    expect(pushed[0]).toEqual({
      terminal: 'macb/t1',
      slug: 'remote-deploy',
      status: 'pending',
    })

    const snap = intelligence.getSkillSuggestions('macb/t1')
    expect(snap.suggestions).toHaveLength(1)
    const dismissed = intelligence.dismissSkillSuggestion(
      'macb/t1',
      snap.suggestions[0]!.id,
    )
    expect(dismissed.ok).toBe(true)
    expect(dismissed.suggestion?.status).toBe('dismissed')

    // Pre-check gate: silenced/quiet or disabled sessions perform 0 getTranscript fetches.
    const fetchesBefore = transcriptFetchCalls
    watched = false
    nowMs += 30_000
    fireWorkingToIdle(5)
    await new Promise((r) => setTimeout(r, 40))
    expect(transcriptFetchCalls).toBe(fetchesBefore)

    let disabledFetches = 0
    const disabledIntel = createHerdrIntelligenceServices({
      client: fakeClient as never,
      transcriptService: {
        ...fakeTranscriptService,
        getTranscript: async () => {
          disabledFetches++
          return fakeTranscriptService.getTranscript('macb/t1', false, true)
        },
      } as never,
      userDataDir: makeTempDir('vela-disabled-wiring-'),
      home,
      env: { HOME: home },
      utilityModel: runner,
      getSkillExtractionSettings: () => ({ enabled: false }),
      skillExtractionDebounceMs: 10,
      now: () => nowMs,
    })
    activeServices.push(disabledIntel)
    disabledIntel.observeLifecycleEvent({
      type: 'phase_changed',
      address: 'macb/t1',
      previousPhase: 'working',
      phase: 'idle',
      isBaseline: false,
      current: { raw: remoteTerm, turn: 1 },
    } as unknown as TerminalLifecycleEvent)
    await new Promise((r) => setTimeout(r, 40))
    expect(disabledFetches).toBe(0)
  })
})
