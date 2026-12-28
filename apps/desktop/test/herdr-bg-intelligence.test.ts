import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ProviderDefinition } from '@glows777/vela'
import {
  computeReplyTurnHash,
  HerdrReplySuggestionService,
  parseReplyChipsResponse,
  REPLY_SUGGESTIONS_CACHE_MAX,
  REPLY_SUGGESTIONS_DEBOUNCE_MS,
} from '../src/main/herdr/reply-suggestions.ts'
import {
  buildStepSummaryPrompt,
  computeStepGroupKey,
  HerdrStepSummaryService,
  STEP_SUMMARY_DB_FILENAME,
} from '../src/main/herdr/step-summary-service.ts'
import {
  createDirectUtilityModelRunner,
  DEFAULT_UTILITY_MODEL,
  type UtilityModelRunner,
} from '../src/main/herdr/utility-model.ts'
import { loadPreferences } from '../src/main/preferences.ts'
import {
  readDirectModelsConfig,
  setDirectUtilityModel,
} from '../src/main/settings/models-direct.ts'
import {
  detectTurnLanguage,
  extractReplyOffers,
  mergeReplyChips,
} from '../src/shared/herdr-reply-offers.ts'
import {
  cleanStepGroupSummary,
  pickLocalizedStepSummary,
} from '../src/shared/herdr-step-summary.ts'
import { waitFor } from './herdr-fake-core.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeStubRunner(opts: {
  configured?: boolean
  handler?: (input: {
    system: string
    prompt: string
    maxOutputTokens?: number
    signal?: AbortSignal
  }) => Promise<
    | { ok: true; text: string; model: string }
    | {
        ok: false
        reason: 'disabled' | 'unconfigured' | 'aborted' | 'timeout' | 'error'
        error?: string
      }
  >
}): UtilityModelRunner {
  const configured = opts.configured ?? true
  return {
    isConfigured: () => configured,
    resolveTarget: () =>
      configured
        ? {
            provider: 'deepseek',
            model: DEFAULT_UTILITY_MODEL,
            ref: `deepseek/${DEFAULT_UTILITY_MODEL}`,
          }
        : null,
    async generateDetailed(input) {
      if (!configured) return { ok: false, reason: 'unconfigured' }
      if (!opts.handler) {
        return {
          ok: true,
          text: '{"replies":[]}',
          model: `deepseek/${DEFAULT_UTILITY_MODEL}`,
        }
      }
      return opts.handler(input)
    },
    async generate(input) {
      const res = await this.generateDetailed(input)
      return res.ok ? { text: res.text, model: res.model } : null
    },
  }
}

describe('Zero-LLM ReplyChips parser (zh & en)', () => {
  test('extracts Chinese explicit offers and short action questions cleanly', () => {
    expect(
      extractReplyOffers('已经修完测试。要不要我顺便推送并创建 PR？'),
    ).toEqual(['推送并创建 PR'])
    expect(
      extractReplyOffers('构建已经通过。需要我帮你继续处理下一个切片吗？'),
    ).toEqual(['继续处理下一个切片'])
    expect(extractReplyOffers('改动都核对过了。继续吗？')).toEqual(['继续'])
    expect(extractReplyOffers('一切准备就绪。现在提交吗？')).toEqual(['提交'])
    expect(
      extractReplyOffers('**检查完成**，我也可以再补一份 `iOS` 截图验证。'),
    ).toEqual(['补一份 iOS 截图验证'])
  })

  test('extracts English explicit offers and questions cleanly', () => {
    expect(
      extractReplyOffers(
        'All unit tests are green. Want me to push the branch and open a PR?',
      ),
    ).toEqual(['Push the branch and open a PR'])
    expect(
      extractReplyOffers('Should I run the full lint and quality suite next?'),
    ).toEqual(['Run the full lint and quality suite'])
    expect(
      extractReplyOffers(
        'Done refactoring. Would you like me to update the changelog as well?',
      ),
    ).toEqual(['Update the changelog'])
    expect(
      extractReplyOffers(
        'The cache looks healthy. Do you want me to prune old entries?',
      ),
    ).toEqual(['Prune old entries'])
  })

  test('extracts tail 2-3 choice offers ONLY when an explicit choice cue is present', () => {
    const enChoice = [
      'Two approaches look good. Which option would you prefer?',
      '1. Keep SQLite cache local — zero schema impact',
      '2. Store in memory only — reset on restart',
    ].join('\n')
    expect(extractReplyOffers(enChoice)).toEqual([
      'Keep SQLite cache local',
      'Store in memory only',
    ])

    const zhChoice = [
      '有两种实现思路，你更倾向哪种？',
      'A. 默认启用 deepseek-flash',
      'B. 默认关闭，手动选择模型',
    ].join('\n')
    expect(extractReplyOffers(zhChoice)).toEqual([
      '默认启用 deepseek-flash',
      '默认关闭，手动选择模型',
    ])

    // Informational summary list with NO choice cue MUST stay silent.
    const summaryList = [
      'Summary of changes completed:',
      '1. Updated protocol schemas',
      '2. Regenerated Swift bindings',
      '3. Ran all unit tests',
    ].join('\n')
    expect(extractReplyOffers(summaryList)).toEqual([])
  })

  test('stays silent on plain statements, non-offers, and fenced code blocks', () => {
    expect(extractReplyOffers('All tests passed with 0 warnings.')).toEqual([])
    expect(extractReplyOffers('我已经确认配置和日志都没有异常。')).toEqual([])
    expect(extractReplyOffers('I can confirm the build succeeded.')).toEqual([])
    expect(
      extractReplyOffers(
        'Here is the snippet:\n```ts\n// Want me to delete this?\n```\nDone.',
      ),
    ).toEqual([])
    expect(detectTurnLanguage('已经完成检查，测试全绿。')).toBe('zh')
    expect(detectTurnLanguage('All checks passed cleanly.')).toBe('en')
  })

  test('mergeReplyChips keeps Claude dim suggestion #1, dedups case-insensitively, caps at 3', () => {
    expect(
      mergeReplyChips('Run `bun run quality`', [
        'run bun run quality',
        'Open the PR',
        'Check iOS build',
        'Extra fourth chip',
      ]),
    ).toEqual(['Run bun run quality', 'Open the PR', 'Check iOS build'])
  })
})

describe('Direct ~/.vela utility model helper & preference persistence', () => {
  test('resolves default deepseek-flash, explicit provider/model, off, and silent null when unconfigured', async () => {
    const agentDir = makeTempDir('vela-util-agent-')
    const userDataDir = makeTempDir('vela-util-prefs-')

    // Unconfigured: no credentials -> returns null silently, never throws.
    const emptyRunner = createDirectUtilityModelRunner({
      agentDir,
      userDataDir,
      env: {},
    })
    expect(emptyRunner.isConfigured()).toBe(false)
    expect(emptyRunner.resolveTarget()).toBeNull()
    expect(await emptyRunner.generate({ system: 's', prompt: 'p' })).toBeNull()
    expect(
      await emptyRunner.generateDetailed({ system: 's', prompt: 'p' }),
    ).toEqual({ ok: false, reason: 'unconfigured' })

    // Configure deepseek auth in ~/.vela/auth.json -> resolves default `deepseek/deepseek-flash`.
    writeFileSync(
      join(agentDir, 'auth.json'),
      JSON.stringify({
        deepseek: { type: 'api_key', key: 'sk-test-deepseek' },
        customfast: { type: 'api_key', key: 'sk-test-custom' },
      }),
      'utf8',
    )

    const fakeCustomProvider: ProviderDefinition = {
      name: 'customfast',
      authSource: (cred) => (cred ? 'auth.json' : undefined),
      models: [{ id: 'fast-mini' }],
      createModel: () => {
        throw new Error('invokeModelFn stub used')
      },
    }

    let seenCall: {
      provider: string
      model: string
      maxOutputTokens: number
    } | null = null
    const defaultRunner = createDirectUtilityModelRunner({
      agentDir,
      userDataDir,
      env: {},
      extraProviders: { customfast: fakeCustomProvider },
      invokeModelFn: async (call) => {
        seenCall = {
          provider: call.provider,
          model: call.model,
          maxOutputTokens: call.maxOutputTokens,
        }
        return '{"en":"Checked tests","zh":"检查测试"}'
      },
    })

    expect(defaultRunner.isConfigured()).toBe(true)
    expect(defaultRunner.resolveTarget()).toEqual({
      provider: 'deepseek',
      model: DEFAULT_UTILITY_MODEL,
      ref: `deepseek/${DEFAULT_UTILITY_MODEL}`,
    })
    const res = await defaultRunner.generate({
      system: 'sys',
      prompt: 'hi',
      maxOutputTokens: 120,
    })
    expect(res).toEqual({
      text: '{"en":"Checked tests","zh":"检查测试"}',
      model: `deepseek/${DEFAULT_UTILITY_MODEL}`,
    })
    expect(seenCall).toEqual({
      provider: 'deepseek',
      model: DEFAULT_UTILITY_MODEL,
      maxOutputTokens: 120,
    })

    // Persist explicit utility model preference via models-direct service.
    const afterExplicit = setDirectUtilityModel(
      {
        agentDir,
        userDataDir,
        env: {},
        extraProviders: { customfast: fakeCustomProvider },
      },
      'customfast/fast-mini',
    )
    expect(afterExplicit.utilityModel).toBe('customfast/fast-mini')
    expect(loadPreferences(userDataDir).utilityModel).toBe(
      'customfast/fast-mini',
    )
    expect(defaultRunner.resolveTarget()).toEqual({
      provider: 'customfast',
      model: 'fast-mini',
      ref: 'customfast/fast-mini',
    })

    // Persist `'off'` -> disabled silently.
    const afterOff = setDirectUtilityModel(
      { agentDir, userDataDir, env: {} },
      'off',
    )
    expect(afterOff.utilityModel).toBe('off')
    expect(defaultRunner.isConfigured()).toBe(false)
    expect(
      await defaultRunner.generateDetailed({ system: 's', prompt: 'p' }),
    ).toEqual({ ok: false, reason: 'disabled' })

    // Reset back to default (`null`).
    const afterReset = setDirectUtilityModel(
      { agentDir, userDataDir, env: {} },
      null,
    )
    expect(afterReset.utilityModel).toBeUndefined()
    expect(
      readDirectModelsConfig({ agentDir, userDataDir, env: {} }).utilityModel,
    ).toBeUndefined()
  })

  test('handles timeout, caller abort, and provider errors silently without throwing', async () => {
    const agentDir = makeTempDir('vela-util-err-')
    writeFileSync(
      join(agentDir, 'auth.json'),
      JSON.stringify({ deepseek: { type: 'api_key', key: 'sk-test' } }),
      'utf8',
    )

    const errorRunner = createDirectUtilityModelRunner({
      agentDir,
      userDataDir: agentDir,
      env: {},
      invokeModelFn: async () => {
        throw new Error('upstream 503')
      },
    })
    expect(
      await errorRunner.generateDetailed({ system: 's', prompt: 'p' }),
    ).toEqual({ ok: false, reason: 'error', error: 'upstream 503' })
    expect(await errorRunner.generate({ system: 's', prompt: 'p' })).toBeNull()

    const abortController = new AbortController()
    abortController.abort()
    expect(
      await errorRunner.generateDetailed({
        system: 's',
        prompt: 'p',
        signal: abortController.signal,
      }),
    ).toEqual({ ok: false, reason: 'aborted' })

    const slowRunner = createDirectUtilityModelRunner({
      agentDir,
      userDataDir: agentDir,
      env: {},
      invokeModelFn: async ({ signal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new DOMException('Timed out', 'TimeoutError'))
          })
        }),
    })
    const timed = await slowRunner.generateDetailed({
      system: 's',
      prompt: 'p',
      timeoutMs: 1_000,
    })
    expect(timed.ok).toBe(false)
    if (!timed.ok) expect(timed.reason).toBe('timeout')
  })
})

describe('HerdrReplySuggestionService', () => {
  test('enforces LRU cache eviction, single-flight dedup, debounce cancellation, Claude merge, and instant regex fallback', async () => {
    expect(REPLY_SUGGESTIONS_CACHE_MAX).toBe(256)
    expect(REPLY_SUGGESTIONS_DEBOUNCE_MS).toBe(600)

    // Sanitizes utility model JSON strictly.
    expect(
      parseReplyChipsResponse(
        '```json\n{"replies":["1. Push branch", "git push -f", "Open PR.", "open pr", "Check iOS"]}\n```',
      ),
    ).toEqual(['Push branch', 'Open PR', 'Check iOS'])

    let llmCalls = 0
    let releaseCall: (() => void) | null = null
    const updates: Array<{
      terminal: string
      chips: string[]
      pending: boolean
    }> = []
    const svc = new HerdrReplySuggestionService({
      debounceMs: 25,
      maxCacheEntries: 2,
      readClaudeDimSuggestion: async (addr) =>
        addr === 't-claude' ? 'Continue with Wave 2' : null,
      utilityModel: makeStubRunner({
        handler: async () => {
          llmCalls++
          await new Promise<void>((resolve) => {
            releaseCall = resolve
          })
          return {
            ok: true,
            text: '{"replies":["Run full checks","Open the PR"]}',
            model: 'deepseek/deepseek-flash',
          }
        },
      }),
      onUpdate: (state) => {
        updates.push({
          terminal: state.terminal,
          chips: state.chips,
          pending: state.pending,
        })
      },
    })

    // Two terminals sharing identical turn hash deduplicate into ONE single-flight LLM call.
    const msg = 'All tests are green. Want me to open the PR?'
    const s1 = svc.resolveForTurn({
      terminal: 't-claude',
      engine: 'claude',
      isIdle: true,
      messageId: 'm1',
      assistantText: msg,
    })
    const s2 = svc.resolveForTurn({
      terminal: 't-other',
      engine: 'claude',
      isIdle: true,
      messageId: 'm1',
      assistantText: msg,
    })
    expect(s1.turnHash).toBe(computeReplyTurnHash('claude', 'm1', msg))
    expect(s1.chips).toEqual(['Open the PR'])
    expect(s1.pending).toBe(true)
    expect(s2.pending).toBe(true)

    await waitFor(() => llmCalls === 1, 1_500)
    await Bun.sleep(40)
    expect(llmCalls).toBe(1) // Strictly single-flight!
    releaseCall?.()

    await waitFor(() => updates.length === 2, 1_500)
    const claudeUpdate = updates.find((u) => u.terminal === 't-claude')
    expect(claudeUpdate?.chips).toEqual([
      'Continue with Wave 2',
      'Run full checks',
      'Open the PR',
    ])
    expect(svc.cacheSize).toBe(1)

    // Subsequent call with explicit claudeDimSuggestion hits LRU cache synchronously (pending: false, 0 extra LLM calls).
    const cachedSync = svc.resolveForTurn({
      terminal: 't-claude',
      engine: 'claude',
      isIdle: true,
      messageId: 'm1',
      assistantText: msg,
      claudeDimSuggestion: 'Continue with Wave 2',
    })
    expect(cachedSync.pending).toBe(false)
    expect(cachedSync.chips).toEqual([
      'Continue with Wave 2',
      'Run full checks',
      'Open the PR',
    ])
    expect(llmCalls).toBe(1)

    // Debounce cancellation when terminal resumes working before settle timer fires.
    svc.resolveForTurn({
      terminal: 't-cancel',
      engine: 'codex',
      isIdle: true,
      messageId: 'm2',
      assistantText: 'Want me to push now?',
    })
    svc.cancelTerminal('t-cancel')
    await Bun.sleep(60)
    expect(llmCalls).toBe(1)

    // LRU cap eviction (maxCacheEntries: 2).
    const fastSvc = new HerdrReplySuggestionService({
      debounceMs: 5,
      maxCacheEntries: 2,
      utilityModel: makeStubRunner({
        handler: async () => ({
          ok: true,
          text: '{"replies":["Yes"]}',
          model: 'deepseek/deepseek-flash',
        }),
      }),
    })
    for (const id of ['a', 'b', 'c']) {
      fastSvc.resolveForTurn({
        terminal: `t-${id}`,
        engine: 'codex',
        isIdle: true,
        messageId: id,
        assistantText: `Offer ${id}?`,
      })
      await Bun.sleep(25)
    }
    expect(fastSvc.cacheSize).toBe(2)

    // Unconfigured utility model falls back instantaneously to zh/en regex parser.
    const fallbackSvc = new HerdrReplySuggestionService({
      utilityModel: makeStubRunner({ configured: false }),
    })
    const zhFallback = fallbackSvc.resolveForTurn({
      terminal: 't-zh',
      engine: 'codex',
      isIdle: true,
      messageId: 'mz',
      assistantText: '构建通过。要不要我继续提交？',
    })
    expect(zhFallback.pending).toBe(false)
    expect(zhFallback.chips).toEqual(['继续提交'])

    svc.dispose()
    fastSvc.dispose()
    fallbackSvc.dispose()
  })
})

describe('HerdrStepSummaryService (real node:sqlite WAL cache + breaker + concurrency)', () => {
  test('persists WAL SQLite cache, prunes oldest rows, rejects unsettled groups, never creates vela.db', async () => {
    const userDataDir = makeTempDir('vela-step-sql-')
    let clock = 1_700_000_000_000
    const emitted: Array<{ terminal: string; segmentKey: string; en: string }> =
      []

    const key1 = computeStepGroupKey([
      { name: 'read_file', input: { file_path: '/repo/src/auth.ts' } },
      { name: 'run_command', input: { command: 'bun test auth.test.ts' } },
    ])
    const key1Alias = computeStepGroupKey([
      { name: 'Read', input: { path: '/other/src/auth.ts' } },
      {
        name: 'Bash',
        input: { CommandLine: "/bin/zsh -lc 'bun test auth.test.ts'" },
      },
    ])
    expect(key1).toMatch(/^herdr:[0-9a-f]{16}$/)
    expect(key1Alias).toBe(key1)

    const prompt = buildStepSummaryPrompt({
      terminal: 't1',
      segmentKey: key1,
      settled: true,
      tools: [
        { name: 'Read', input: { path: '/repo/src/auth.ts' } },
        {
          name: 'Bash',
          input: { command: 'bun test auth.test.ts' },
          isError: false,
        },
      ],
      thinking: ['Need to verify auth token refresh path.'],
      context: 'Auth tests passed.',
    })
    expect(prompt).toContain('Read — auth.ts')
    expect(prompt).toContain('Bash — bun test auth.test.ts')

    // Filler rejection & locale picking.
    expect(
      cleanStepGroupSummary('{"en":"Ran tools","zh":"工具调用"}'),
    ).toBeNull()
    const clean = cleanStepGroupSummary(
      '{"en":"Verified auth tests.","zh":"验证了 auth 测试。"}',
    )
    expect(clean).toEqual({ en: 'Verified auth tests', zh: '验证了 auth 测试' })
    expect(pickLocalizedStepSummary(clean, 'zh-Hans')).toBe('验证了 auth 测试')
    expect(pickLocalizedStepSummary(clean, 'en')).toBe('Verified auth tests')

    const svc1 = new HerdrStepSummaryService({
      userDataDir,
      maxRows: 3,
      now: () => (clock += 1_000),
      utilityModel: makeStubRunner({
        handler: async ({ prompt: p }) => {
          const id = p.includes('file-4')
            ? '4'
            : p.includes('file-3')
              ? '3'
              : p.includes('file-2')
                ? '2'
                : '1'
          return {
            ok: true,
            text: JSON.stringify({
              en: `Inspected module file-${id}`,
              zh: `检查了模块 file-${id}`,
            }),
            model: 'deepseek/deepseek-flash',
          }
        },
      }),
      onSummaryReady: (update) => {
        emitted.push({
          terminal: update.terminal,
          segmentKey: update.segmentKey,
          en: update.summary.en,
        })
      },
    })

    // Strictly rejects unsettled/in-flight groups.
    expect(
      svc1.enqueue({
        terminal: 't1',
        segmentKey: 'herdr:unsettled0000001',
        settled: false,
        tools: [{ name: 'Read', input: { path: 'live.ts' } }],
      }),
    ).toBe(false)

    // Enqueue 4 distinct settled groups -> bounded pruning keeps 3 newest rows!
    const keys: string[] = []
    for (let i = 1; i <= 4; i++) {
      const tools = [{ name: 'Read', input: { path: `src/file-${i}.ts` } }]
      const key = computeStepGroupKey(tools)
      keys.push(key)
      expect(
        svc1.enqueue({ terminal: 't1', segmentKey: key, settled: true, tools }),
      ).toBe(true)
    }
    expect(await svc1.waitIdle(3_000)).toBe(true)
    expect(emitted.length).toBe(4)
    expect(svc1.rowCount()).toBe(3)
    expect(svc1.readOne(keys[0]!)).toBeNull() // Oldest pruned
    expect(svc1.readOne(keys[3]!)).toEqual({
      en: 'Inspected module file-4',
      zh: '检查了模块 file-4',
    })
    svc1.dispose()

    // Verify private SQLite file uses WAL mode and Core vela.db is NEVER created.
    // Open read-write because a closed WAL DB has no `-shm` file, which causes
    // SQLite `{ readOnly: true }` opens to fail with SQLITE_CANTOPEN (14) on macOS.
    const dbFile = join(userDataDir, STEP_SUMMARY_DB_FILENAME)
    expect(existsSync(dbFile)).toBe(true)
    expect(existsSync(join(userDataDir, 'vela.db'))).toBe(false)
    const verifyDb = new DatabaseSync(dbFile)
    const journalMode = verifyDb.prepare('PRAGMA journal_mode').get() as {
      journal_mode?: string
    }
    expect(journalMode.journal_mode?.toLowerCase()).toBe('wal')
    verifyDb.close()

    // Reload fresh service -> reads persisted rows immediately without calling LLM.
    const svc2 = new HerdrStepSummaryService({
      userDataDir,
      utilityModel: makeStubRunner({ configured: false }),
    })
    const reloaded = svc2.readBatch(keys)
    expect(Object.keys(reloaded)).toHaveLength(3)
    expect(reloaded[keys[3]!]?.zh).toBe('检查了模块 file-4')
    svc2.dispose()
  })

  test('enforces concurrency=2, bounded queue, 10m failure cooldown, and 3-error / 5m circuit breaker', async () => {
    const userDataDir = makeTempDir('vela-step-cb-')
    let clock = 1_700_000_000_000
    let active = 0
    let peakActive = 0

    const concSvc = new HerdrStepSummaryService({
      userDataDir,
      concurrency: 2,
      maxQueueSize: 3,
      now: () => clock,
      utilityModel: makeStubRunner({
        handler: async () => {
          active++
          peakActive = Math.max(peakActive, active)
          await Bun.sleep(25)
          active--
          return {
            ok: true,
            text: '{"en":"Checked build output","zh":"检查构建输出"}',
            model: 'deepseek/deepseek-flash',
          }
        },
      }),
    })
    for (let i = 0; i < 6; i++) {
      const tools = [{ name: 'Read', input: { path: `c-${i}.ts` } }]
      concSvc.enqueue({
        terminal: 't1',
        segmentKey: computeStepGroupKey(tools),
        settled: true,
        tools,
      })
    }
    expect(await concSvc.waitIdle(3_000)).toBe(true)
    expect(peakActive).toBeLessThanOrEqual(2)
    // With concurrency=2 + maxQueueSize=3, at most 5 of 6 complete (oldest queued dropped).
    expect(concSvc.rowCount()).toBeLessThanOrEqual(5)
    concSvc.dispose()

    // Failure cooldown (10m) & circuit breaker (3 consecutive provider failures -> 5m pause).
    let failMode = true
    let calls = 0
    const cbSvc = new HerdrStepSummaryService({
      dbPath: ':memory:',
      concurrency: 1,
      failCooldownMs: 10 * 60 * 1000,
      breakerThreshold: 3,
      breakerPauseMs: 5 * 60 * 1000,
      now: () => clock,
      utilityModel: makeStubRunner({
        handler: async () => {
          calls++
          if (failMode) {
            return { ok: false, reason: 'error', error: 'provider 500' }
          }
          return {
            ok: true,
            text: '{"en":"Recovered cleanly","zh":"已恢复正常"}',
            model: 'deepseek/deepseek-flash',
          }
        },
      }),
    })

    for (let i = 0; i < 3; i++) {
      const tools = [{ name: 'Bash', input: { command: `cmd-${i}` } }]
      cbSvc.enqueue({
        terminal: 't1',
        segmentKey: computeStepGroupKey(tools),
        settled: true,
        tools,
      })
      expect(await cbSvc.waitIdle(1_500)).toBe(true)
    }
    expect(calls).toBe(3)
    expect(cbSvc.isBreakerOpen()).toBe(true)

    // While breaker is open, new jobs are silently skipped.
    const keyAfterOpen = computeStepGroupKey([
      { name: 'Bash', input: { command: 'cmd-blocked' } },
    ])
    expect(
      cbSvc.enqueue({
        terminal: 't1',
        segmentKey: keyAfterOpen,
        settled: true,
        tools: [{ name: 'Bash', input: { command: 'cmd-blocked' } }],
      }),
    ).toBe(false)

    // Advance 5m -> breaker closes; failed key #0 is still under 10m cooldown, fresh key runs!
    clock += 5 * 60 * 1000 + 1
    expect(cbSvc.isBreakerOpen()).toBe(false)
    failMode = false

    const key0 = computeStepGroupKey([
      { name: 'Bash', input: { command: 'cmd-0' } },
    ])
    expect(
      cbSvc.enqueue({
        terminal: 't1',
        segmentKey: key0,
        settled: true,
        tools: [{ name: 'Bash', input: { command: 'cmd-0' } }],
      }),
    ).toBe(false) // Still in 10m per-hash cooldown!

    expect(
      cbSvc.enqueue({
        terminal: 't1',
        segmentKey: keyAfterOpen,
        settled: true,
        tools: [{ name: 'Bash', input: { command: 'cmd-blocked' } }],
      }),
    ).toBe(true)
    expect(await cbSvc.waitIdle(1_500)).toBe(true)
    expect(cbSvc.readOne(keyAfterOpen)).toEqual({
      en: 'Recovered cleanly',
      zh: '已恢复正常',
    })

    // Advance another 5m (10m total) -> key0 cooldown expires and can now succeed.
    clock += 5 * 60 * 1000 + 1
    expect(
      cbSvc.enqueue({
        terminal: 't1',
        segmentKey: key0,
        settled: true,
        tools: [{ name: 'Bash', input: { command: 'cmd-0' } }],
      }),
    ).toBe(true)
    expect(await cbSvc.waitIdle(1_500)).toBe(true)
    expect(cbSvc.readOne(key0)?.en).toBe('Recovered cleanly')
    cbSvc.dispose()
  })
})
