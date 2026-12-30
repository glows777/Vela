import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  matchesCronSchedule,
  matchesGitHubWebhookTrigger,
  ProjectRoutinesService,
  parseCronExpression,
} from '../../src/main/projects/routines-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  ProjectRoutine,
  ProjectRoutineRunRecord,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeStore(): ProjectStore {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-routines-'))
  scratchDirs.push(agentDir)
  return new ProjectStore({ agentDir, env: {} })
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('5-field Cron parser, GitHub webhook matcher, and empty-output quiet gate', () => {
  test('parses and matches standard 5-field cron expressions with timezone support and fails loudly on bad syntax', () => {
    const weekdayMorning = parseCronExpression('0 9 * * 1-5')
    // 2026-12-28 is Monday
    expect(
      matchesCronSchedule(
        weekdayMorning,
        new Date('2026-12-28T09:00:00Z'),
        'UTC',
      ).matched,
    ).toBe(true)
    expect(
      matchesCronSchedule(
        weekdayMorning,
        new Date('2026-12-27T09:00:00Z'),
        'UTC',
      ).matched,
    ).toBe(false)

    // Sunday accepts both 0 and 7, plus SUN
    for (const expr of ['15 10 * * 0', '15 10 * * 7', '15 10 * * SUN']) {
      const sched = parseCronExpression(expr)
      expect(
        matchesCronSchedule(sched, new Date('2026-12-27T10:15:00Z'), 'UTC')
          .matched,
      ).toBe(true)
    }

    // Steps, lists, month names, timezone conversion
    const stepSched = parseCronExpression('*/15 8,20 1,15 JAN,DEC *')
    expect(
      matchesCronSchedule(stepSched, new Date('2026-12-15T20:45:00Z'), 'UTC')
        .matched,
    ).toBe(true)
    expect(
      matchesCronSchedule(stepSched, new Date('2026-12-15T20:46:00Z'), 'UTC')
        .matched,
    ).toBe(false)

    // Timezone check: 2026-12-26T01:30Z is 09:30 in Asia/Shanghai
    const shanghaiMorning = parseCronExpression('30 9 * * *')
    expect(
      matchesCronSchedule(
        shanghaiMorning,
        new Date('2026-12-26T01:30:00Z'),
        'Asia/Shanghai',
      ).matched,
    ).toBe(true)
    expect(
      matchesCronSchedule(
        shanghaiMorning,
        new Date('2026-12-26T01:30:00Z'),
        'UTC',
      ).matched,
    ).toBe(false)

    // Malformed expressions fail loudly
    expect(() => parseCronExpression('* * *')).toThrow(/expected 5 fields/i)
    expect(() => parseCronExpression('60 * * * *')).toThrow(/out of range/i)
    expect(() => parseCronExpression('*/0 * * * *')).toThrow(/positive/i)
    expect(() => parseCronExpression('10-5 * * * *')).toThrow(/exceeds end/i)
  })

  test('matches GitHub webhook triggers by event, action, repo, and filter clauses', () => {
    expect(
      matchesGitHubWebhookTrigger(
        {
          kind: 'webhook',
          event: 'pull_request.opened',
          repo: 'glows777/Vela',
          filter: 'branch=main,label=ci',
        },
        {
          event: 'pull_request',
          action: 'opened',
          repo: 'glows777/Vela',
          ref: 'refs/heads/main',
          labels: ['ci', 'Leader'],
        },
      ),
    ).toBe(true)

    expect(
      matchesGitHubWebhookTrigger(
        {
          kind: 'webhook',
          event: 'pull_request.opened',
          repo: 'glows777/Vela',
          filter: 'branch=main,label=ci',
        },
        {
          event: 'pull_request',
          action: 'synchronize',
          repo: 'glows777/Vela',
          ref: 'refs/heads/main',
          labels: ['ci'],
        },
      ),
    ).toBe(false)

    expect(
      matchesGitHubWebhookTrigger(
        {
          kind: 'webhook',
          event: 'check_run',
          repo: 'glows777/*',
          filter: 'action=completed,check_run.conclusion=failure',
        },
        {
          event: 'check_run',
          action: 'completed',
          repo: 'glows777/vela-website',
          payload: { check_run: { conclusion: 'failure' } },
        },
      ),
    ).toBe(true)
  })
})

describe('ProjectRoutinesService scheduling, webhook dispatch, and silent suppression', () => {
  test('suppresses Main wakeups & notifications on empty output (no_reply_needed), treats literal "(no output)" as normal text, deduplicates cron minute slots, and disposes timers cleanly', async () => {
    const store = makeStore()
    const proj = await store.createProject({ name: 'Ops Watch' })
    const now = Date.parse('2026-12-28T09:00:00Z')

    const silentRoutine: ProjectRoutine = {
      id: 'rtn_silent',
      name: 'Hourly Health Check',
      prompt: 'Check health and report only regressions.',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'UTC' },
      createdAt: now,
      updatedAt: now,
    }
    const alertRoutine: ProjectRoutine = {
      id: 'rtn_webhook',
      name: 'CI Failure Triage',
      prompt: 'Inspect failing check_run',
      enabled: true,
      trigger: {
        kind: 'webhook',
        event: 'check_run.completed',
        repo: 'glows777/Vela',
        filter: 'check_run.conclusion=failure',
      },
      createdAt: now,
      updatedAt: now,
    }
    const disabledRoutine: ProjectRoutine = {
      id: 'rtn_off',
      name: 'Disabled Routine',
      prompt: 'Should not fire',
      enabled: false,
      trigger: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' },
      createdAt: now,
      updatedAt: now,
    }

    await store.upsertRoutine(proj.slug, silentRoutine)
    await store.upsertRoutine(proj.slug, alertRoutine)
    await store.upsertRoutine(proj.slug, disabledRoutine)

    const recorded: ProjectRoutineRunRecord[] = []
    const nonSilentCalls: ProjectRoutineRunRecord[] = []

    const service = new ProjectRoutinesService({
      store,
      pollIntervalMs: 50,
      now: () => now,
      executor: async ({ routine }) => {
        if (routine.id === 'rtn_silent') {
          return '   \n\t  '
        }
        return 'CI check failed in apps/desktop/test/projects/runtime.test.ts'
      },
      onRunRecorded: (rec) => recorded.push(rec),
      onNonSilentRun: (_proj, _rtn, rec) => {
        nonSilentCalls.push(rec)
      },
    })
    cleanupCallbacks.push(() => service.dispose())

    // Start & verify timer starts and disposes without leaks
    service.start()

    // First tick at Monday 09:00 UTC fires `rtn_silent` once
    const firstTick = await service.tick(new Date('2026-12-28T09:00:05Z'))
    expect(firstTick).toHaveLength(1)
    expect(firstTick[0]!.routineId).toBe('rtn_silent')
    expect(firstTick[0]!.silent).toBe(true)
    expect(firstTick[0]!.status).toBe('no_output')
    // Empty output MUST suppress non-silent callback (Main wake + user notification)!
    expect(nonSilentCalls).toHaveLength(0)

    // Second tick in the SAME minute MUST deduplicate (0 double fires!)
    const dupTick = await service.tick(new Date('2026-12-28T09:00:45Z'))
    expect(dupTick).toHaveLength(0)

    // Routine status persisted cleanly in routines.json without legacy `(no output)` summary
    const persisted = await store.listRoutines(proj.slug)
    const persistedSilent = persisted.find((r) => r.id === 'rtn_silent')!
    expect(persistedSilent.lastRunStatus).toBe('no_output')
    expect(persistedSilent.lastRunSummary).toBeUndefined()

    // Legacy literal "(no output)" text is no longer treated as a silent sentinel
    const literalRun = await service.recordRoutineOutput(
      proj.slug,
      'rtn_silent',
      { triggerKind: 'manual', output: '(no output)' },
    )
    expect(literalRun.silent).toBe(false)
    expect(literalRun.status).toBe('ok')
    expect(literalRun.output).toBe('(no output)')
    expect(nonSilentCalls).toHaveLength(1)

    // Transitioning ok -> silent (empty output) MUST clear previous lastRunSummary
    const clearedSilent = await service.recordRoutineOutput(
      proj.slug,
      'rtn_silent',
      { triggerKind: 'manual', output: '' },
    )
    expect(clearedSilent.silent).toBe(true)
    expect(clearedSilent.status).toBe('no_output')
    const afterCleared = (await store.listRoutines(proj.slug)).find(
      (r) => r.id === 'rtn_silent',
    )!
    expect(afterCleared.lastRunStatus).toBe('no_output')
    expect(afterCleared.lastRunSummary).toBeUndefined()

    // Matching GitHub webhook fires non-silent alert routine
    const webhookRuns = await service.handleGitHubWebhook({
      event: 'check_run',
      action: 'completed',
      repo: 'glows777/Vela',
      payload: { check_run: { conclusion: 'failure' } },
    })
    expect(webhookRuns).toHaveLength(1)
    expect(webhookRuns[0]!.routineId).toBe('rtn_webhook')
    expect(webhookRuns[0]!.silent).toBe(false)
    expect(webhookRuns[0]!.status).toBe('ok')
    expect(nonSilentCalls).toHaveLength(2)
    expect(nonSilentCalls[1]!.output).toContain('CI check failed')

    // Non-matching webhook does nothing
    const ignoredRuns = await service.handleGitHubWebhook({
      event: 'check_run',
      action: 'completed',
      repo: 'glows777/Vela',
      payload: { check_run: { conclusion: 'success' } },
    })
    expect(ignoredRuns).toHaveLength(0)
    expect(recorded).toHaveLength(4)

    await service.dispose()
  })

  test('preserves concurrent routine edits, survives mid-run deletion, prevents overlapping cron runs, and isolates corrupt projects', async () => {
    const store = makeStore()
    const brokenProj = await store.createProject({ name: 'Broken Routines' })
    const healthyProj = await store.createProject({ name: 'Healthy Routines' })
    const now = Date.parse('2026-12-28T10:00:00Z')

    // Corrupt brokenProj/routines.json
    writeFileSync(store.layoutFor(brokenProj.slug).routinesFile, '{corrupt')

    const editRoutine: ProjectRoutine = {
      id: 'rtn_edit',
      name: 'Slow Editable Check',
      prompt: 'Original prompt',
      enabled: true,
      trigger: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' },
      createdAt: now,
      updatedAt: now,
    }
    const deleteRoutine: ProjectRoutine = {
      id: 'rtn_del',
      name: 'Deleted Mid Run',
      prompt: 'Will be deleted mid-run',
      enabled: true,
      trigger: { kind: 'webhook', event: 'push' },
      createdAt: now,
      updatedAt: now,
    }
    await store.upsertRoutine(healthyProj.slug, editRoutine)
    await store.upsertRoutine(healthyProj.slug, deleteRoutine)

    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let slowExecCount = 0
    const errors: Error[] = []

    const service = new ProjectRoutinesService({
      store,
      pollIntervalMs: 0,
      now: () => now,
      onError: (err) => errors.push(err),
      executor: async ({ routine }) => {
        if (routine.id === 'rtn_edit') {
          slowExecCount++
          // While running, simulate concurrent user edit disabling routine & changing prompt
          if (slowExecCount === 1) {
            await store.upsertRoutine(healthyProj.slug, {
              ...routine,
              enabled: false,
              prompt: 'Updated prompt',
              updatedAt: now + 50,
            })
            await slowGate
          }
          return 'Found 1 alert'
        }
        if (routine.id === 'rtn_del') {
          await store.removeRoutine(healthyProj.slug, routine.id)
          return ''
        }
        return ''
      },
    })
    cleanupCallbacks.push(() => service.dispose())

    // Start tick for minute 10:00 -> brokenProj reported to onError, healthyProj still runs!
    const tick1P = service.tick(new Date('2026-12-28T10:00:00Z'))
    while (slowExecCount === 0) await Bun.sleep(5)

    // Overlapping tick for next minute (10:01) while rtn_edit is STILL running MUST NOT double-fire!
    const tick2 = await service.tick(new Date('2026-12-28T10:01:00Z'))
    expect(tick2).toHaveLength(0)
    expect(slowExecCount).toBe(1)

    releaseSlow()
    const tick1 = await tick1P
    expect(tick1).toHaveLength(1)
    expect(errors.length).toBeGreaterThanOrEqual(1)

    // Concurrent edit (enabled: false, prompt: 'Updated prompt') MUST be preserved alongside lastRun metadata!
    const latestEdit = (await store.listRoutines(healthyProj.slug)).find(
      (r) => r.id === 'rtn_edit',
    )!
    expect(latestEdit.enabled).toBe(false)
    expect(latestEdit.prompt).toBe('Updated prompt')
    expect(latestEdit.lastRunStatus).toBe('ok')
    expect(latestEdit.lastRunSummary).toContain('Found 1 alert')

    // Mid-run deletion finishes cleanly without crashing handleGitHubWebhook()
    const webhookRes = await service.handleGitHubWebhook({ event: 'push' })
    expect(webhookRes).toHaveLength(1)
    expect(webhookRes[0]!.silent).toBe(true)
    expect(
      (await store.listRoutines(healthyProj.slug)).some(
        (r) => r.id === 'rtn_del',
      ),
    ).toBe(false)
  })
})
