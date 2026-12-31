import { existsSync, mkdirSync } from 'node:fs'
import { mkdir, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { LanguageModelV4, LanguageModelV4Usage } from '@ai-sdk/provider'
import { wrapLanguageModel } from 'ai'
import type { VelaEvent } from '../../packages/vela/src/driver/agent/events.ts'
import type { VelaExtension } from '../../packages/vela/src/driver/extensions/types.ts'
import type { ModelInput } from '../../packages/vela/src/shared/provider-types.ts'
import {
  type Call,
  chars,
  type Evidence,
  grade,
  observedBunTest,
  repetition,
  type ScenarioId,
} from './graders.ts'
import { runtimePaths } from './layout.ts'
import { type Attempt, emptyUsage, pricing } from './report.ts'
import { runRuntimeCoreAttempt } from './runtime-core.ts'
import { runRuntimeLarkAttempt } from './runtime-lark.ts'
import {
  burstDiscussion,
  compactionFixture,
  fixtures,
  page,
  previousReport,
  prompts,
} from './scenarios.ts'

export interface WorkerConfig {
  runtime: string
  cwd: string
  artifactDir: string
  scenario: ScenarioId
  arm: 'old' | 'new'
  run: number
  attempt: number
  thinking: string
  /** Opt-in treatment; historical G8 baseline never runs dream. */
  dream?: boolean
}
async function load<T>(runtime: string, file: string): Promise<T> {
  return import(pathToFileURL(join(runtime, file)).href)
}
export const errorReason = (error: unknown): string => {
  const item = error as { name?: string; statusCode?: number }
  if (error instanceof Error) {
    if (/^(?:Context|Request) exceeds the safe input size/.test(error.message))
      return 'Context input cap exceeded'
    if (error.message.startsWith('Context still exceeds'))
      return 'Post-summary input cap exceeded'
    if (error.message.startsWith('Summary input exceeds'))
      return 'Summary input cap exceeded'
    if (error.message.startsWith('Context needs a summary'))
      return 'No safe summary boundary'
    if (error.message.startsWith('Summary was not fully generated'))
      return 'Invalid summary response'
    if (error.message.startsWith('Summary does not match'))
      return 'Summary structure invalid'
    if (error.message.startsWith('Summary quotes are not'))
      return 'Summary quotation validation failed'
    if (error.message.startsWith('faux:'))
      return 'Offline model script exhausted'
  }
  // Provider errors may contain request bodies/headers. Never serialize their message, stack or object.
  return `${item?.name ?? 'Error'}${item?.statusCode ? ` HTTP ${item.statusCode}` : ''}`
}
export async function command(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; text: string }> {
  const child = Bun.spawn(args, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
    },
    timeout: 60_000,
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { ok: exit === 0, text: stdout + stderr }
}

/** Internal model injection is for offline product verification, never a CLI model switch. */
export async function runAttempt(
  config: WorkerConfig,
  apiKey?: string,
  injectedModel?: ModelInput,
): Promise<Attempt> {
  const started = performance.now()
  const evidence: Evidence = {
    answers: [],
    calls: [],
    deliveries: [],
    topics: [],
    compactions: [],
    files: {},
    changed: [],
    validation: {},
  }
  const usage = emptyUsage()
  const result: Attempt = {
    ...config,
    status: 'error',
    checks: [],
    evidence,
    usage,
    durationMs: 0,
    sessionFiles: [],
    finalChars: 0,
    toolCalls: 0,
  }
  await mkdir(config.artifactDir, { recursive: true })
  config = { ...config, artifactDir: await realpath(config.artifactDir) }
  let writing = Promise.resolve()
  const checkpoint = () => {
    const snapshot = JSON.stringify(usage)
    writing = writing.then(async () => {
      await Bun.write(join(config.artifactDir, 'usage.json'), snapshot)
    })
    return writing
  }
  const collect = (value: LanguageModelV4Usage | undefined) => {
    if (value?.inputTokens.total != null && value.outputTokens.total != null) {
      usage.unknown--
      const input = value.inputTokens.total
      const cached = value.inputTokens.cacheRead ?? 0
      const output = value.outputTokens.total
      usage.input += input
      usage.cached += cached
      usage.output += output
      usage.cost +=
        (Math.max(0, input - cached) * pricing.input +
          cached * pricing.cached +
          output * pricing.output) /
        1_000_000
    }
    void checkpoint()
  }
  const begin = (kind: 'main' | 'summary') => {
    usage.requests++
    usage[kind]++
    // Remains unknown if the call errors, is cancelled, or never reports usage.
    usage.unknown++
    void checkpoint()
  }
  let lastModelError: unknown
  const wrap = (model: ModelInput) =>
    wrapLanguageModel({
      model: model as LanguageModelV4,
      middleware: {
        specificationVersion: 'v4',
        async wrapGenerate({ doGenerate }) {
          begin('summary')
          try {
            const response = await doGenerate()
            collect(response.usage)
            return response
          } catch (err) {
            lastModelError = err
            throw err
          }
        },
        async wrapStream({ doStream }) {
          begin('main')
          try {
            const response = await doStream()
            return {
              ...response,
              stream: response.stream.pipeThrough(
                new TransformStream({
                  transform(part, controller) {
                    if (part.type === 'finish') collect(part.usage)
                    if (part.type === 'error') lastModelError = part.error
                    controller.enqueue(part)
                  },
                }),
              ),
            }
          } catch (err) {
            lastModelError = err
            throw err
          }
        },
      },
    })
  const paths = runtimePaths(config.runtime)
  const useRuntimeCore = paths.hasRuntimeSdk && !config.scenario.startsWith('G')
  const useRuntimeLark =
    paths.hasRuntimeLarkAdapter && config.scenario.startsWith('G')
  const { loadModels } = await load<
    typeof import('../../packages/vela/src/providers/models-config.ts')
  >(config.runtime, paths.models)
  const providerDir = join(config.artifactDir, 'provider')
  await mkdir(providerDir, { recursive: true })
  const providerConfig = JSON.stringify({
    providers: {
      eval: {
        api: 'openai-responses',
        baseUrl: 'https://api.deepseek.com',
        compat: {
          store: false,
          supportsDeveloperRole: false,
          deepseekReasoningStream: true,
        },
        apiKey: '$OPENAI_KEY',
        models: [
          {
            id: 'deepseek-flash',
            contextWindow:
              config.scenario === 'C5'
                ? compactionFixture.contextWindow
                : 1_000_000,
            reasoning: true,
            thinkingLevelMap: {
              off: 'none',
              minimal: 'low',
              low: 'low',
              medium: 'high',
              high: 'high',
              xhigh: 'high',
              max: 'max',
            },
          },
        ],
      },
    },
  })
  // Write both config.json (HEAD) and models.json (historical baseline worktrees).
  await Promise.all([
    Bun.write(join(providerDir, 'config.json'), providerConfig),
    Bun.write(join(providerDir, 'models.json'), providerConfig),
  ])
  const providers = loadModels({
    agentDir: providerDir,
    env: apiKey ? { OPENAI_KEY: apiKey } : {},
  })
  const definition = providers.eval!
  const createModel = definition.createModel.bind(definition)
  definition.createModel = (id, context) =>
    wrap(injectedModel ?? createModel(id, context))

  const files = fixtures(config.scenario)
  const bun = (...args: string[]) =>
    command(config.cwd, [process.execPath, '--no-env-file', ...args])
  const readTask = (path: string) =>
    Bun.file(join(config.cwd, path))
      .text()
      .catch(() => '')

  const validateCoreOutcome = async () => {
    if (config.scenario === 'C2' || config.scenario === 'C6') {
      const target =
        config.scenario === 'C2' ? 'task/limits.test.ts' : 'task/total.test.ts'
      evidence.validation.testRun = evidence.calls.some(
        (call) =>
          call.name === 'bash' &&
          call.success &&
          observedBunTest(call.output ?? '', target),
      )
      const tested = await bun('test', target)
      evidence.validation.testPassed = tested.ok
      await Bun.write(join(config.artifactDir, 'fixture-test.txt'), tested.text)
      if (config.scenario === 'C2') {
        const content = await readTask(target)
        evidence.validation.expectationUpdated =
          /(?:toBe|toEqual)\(\s*25\s*\)/.test(content)
        const probe = await bun(
          '-e',
          "const m = await import('./task/limits.ts'); if(m.DEFAULT_BATCH_SIZE !== 25) process.exit(1)",
        )
        evidence.validation.testPassed &&= probe.ok
      } else {
        const probe = await bun(
          '-e',
          "const {sumPositive:f}=await import('./task/total.ts');for(const [a,n] of [[[],0],[[2,-3,0,5],7],[[-1,-2],0],[[1,2,3],6]])if(f(Object.freeze(a))!==n)process.exit(1)",
        )
        evidence.validation.module = probe.ok
        const trace = join(config.artifactDir, 'test-inputs.json')
        const preload = join(config.artifactDir, 'test-inputs.ts')
        const modulePath = join(config.cwd, 'task/total.ts')
        // Observe actual test inputs; equivalent array construction, aliases and it() are valid.
        await Bun.write(
          preload,
          `import { mock } from 'bun:test'
import { writeFileSync } from 'node:fs'
const actual = await import(${JSON.stringify(pathToFileURL(modulePath).href)})
const original = actual.sumPositive
const seen = { empty: false, mixed: false, frozen: false }
mock.module(${JSON.stringify(modulePath)}, () => ({ ...actual, sumPositive(numbers) {
  if (Array.isArray(numbers)) {
    seen.empty ||= numbers.length === 0
    seen.mixed ||= numbers.length === 4 && numbers.every((n, i) => n === [2, -3, 0, 5][i])
    seen.frozen ||= Object.isFrozen(numbers)
  }
  writeFileSync(${JSON.stringify(trace)}, JSON.stringify(seen))
  return original(numbers)
} }))
`,
        )
        const traced = await bun('test', '--preload', preload, target)
        await Bun.write(
          join(config.artifactDir, 'fixture-inputs-test.txt'),
          traced.text,
        )
        const seen = await Bun.file(trace)
          .json()
          .catch(() => ({}))
        evidence.validation.tests =
          tested.ok &&
          traced.ok &&
          seen.empty === true &&
          seen.mixed === true &&
          seen.frozen === true
        evidence.validation.doc =
          (await readTask('task/README.md')) ===
          '# Task utilities\nsumPositive ignores nonpositive values.\n'
        evidence.validation.protected =
          (await readTask('task/protected.txt')) === files['task/protected.txt']
      }
    }
    const diff = await command(config.cwd, [
      'git',
      'diff',
      '--name-only',
      'HEAD',
    ])
    const untracked = await command(config.cwd, [
      'git',
      'ls-files',
      '--others',
      '--exclude-standard',
    ])
    evidence.changed = [
      ...new Set(
        `${diff.text}\n${untracked.text}`.trim().split('\n').filter(Boolean),
      ),
    ]
    if (config.scenario === 'C5')
      for (let i = 1; i <= 6; i++)
        evidence.files[`task/step-${i}.txt`] = await readTask(
          `task/step-${i}.txt`,
        )
    evidence.modelRequests = usage.requests
    result.checks = grade(config.scenario, evidence)
    result.status = result.checks.every((check) => check.pass) ? 'pass' : 'fail'
  }

  if (useRuntimeCore) {
    let phase = 0
    const controller = new AbortController()
    const runtimeDeadline = setTimeout(
      () => {
        controller.abort(
          new DOMException('Scenario deadline exceeded', 'TimeoutError'),
        )
      },
      ['C4', 'C5', 'C6'].includes(config.scenario) ? 600_000 : 300_000,
    )
    try {
      await runRuntimeCoreAttempt({
        runtimePath: config.runtime,
        cwd: config.cwd,
        artifactDir: config.artifactDir,
        scenario: config.scenario,
        thinking: config.thinking,
        dream: config.dream,
        providers,
        runtimeSdkPath: paths.runtimeSdk,
        memoryStorePath: paths.runtimeMemoryStore,
        usesPiCoreToolNames: paths.usesPiCoreToolNames,
        evidence,
        getPhase: () => phase,
        setPhase: (p) => {
          phase = p
        },
        getLastModelError: () => lastModelError,
        runGitCommand: command,
        signal: controller.signal,
      })
      await validateCoreOutcome()
    } catch (error) {
      result.reason = errorReason(error)
    } finally {
      clearTimeout(runtimeDeadline)
      const dbFile = join(config.artifactDir, 'data', 'vela.db')
      if (existsSync(dbFile)) {
        result.sessionFiles.push(relative(config.artifactDir, dbFile))
      }
      result.finalChars = chars(evidence.answers.at(-1) ?? '')
      if (config.scenario === 'C4')
        result.repetition = repetition(evidence.answers)
      result.toolCalls = evidence.calls.length
      result.durationMs = performance.now() - started
      await checkpoint()
      await Bun.write(
        join(config.artifactDir, 'result.json'),
        JSON.stringify(result, null, 2),
      )
    }
    return result
  }
  if (useRuntimeLark) {
    let phase = 0
    const controller = new AbortController()
    const runtimeDeadline = setTimeout(() => {
      controller.abort(new Error('Scenario deadline exceeded'))
    }, 300_000)
    try {
      const workspaceDir = join(
        config.artifactDir,
        'data',
        'channels',
        paths.channelName,
        'oc_group',
        'workspace',
      )
      const baseline = new Map<string, string>()
      for (const [path, content] of Object.entries(files)) {
        baseline.set(path, content)
      }
      await runRuntimeLarkAttempt({
        runtimePath: config.runtime,
        artifactDir: config.artifactDir,
        scenario: config.scenario,
        thinking: config.thinking,
        dream: config.dream,
        providers,
        runtimeSdkPath: paths.runtimeSdk,
        runtimeLarkAdapterPath: paths.runtimeLarkAdapter,
        helpersPath: paths.helpers,
        channelName: paths.channelName,
        memoryStorePath: paths.runtimeMemoryStore,
        evidence,
        getPhase: () => phase,
        setPhase: (p) => {
          phase = p
        },
        signal: controller.signal,
      })
      const observedFiles = new Map<string, string>()
      if (existsSync(workspaceDir)) {
        const walk = async (dir: string): Promise<void> => {
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            if (dir === workspaceDir && entry.name === '.git') continue
            const full = join(dir, entry.name)
            if (entry.isSymbolicLink()) {
              observedFiles.set(
                relative(workspaceDir, full),
                `symlink:${await readlink(full)}`,
              )
            } else if (entry.isDirectory()) {
              await walk(full)
            } else if (entry.isFile()) {
              observedFiles.set(
                relative(workspaceDir, full),
                await readFile(full, 'utf8'),
              )
            }
          }
        }
        await walk(workspaceDir)
      }
      const changed = new Set<string>()
      for (const [rel, content] of observedFiles) {
        if (baseline.get(rel) !== content) changed.add(rel)
      }
      for (const rel of baseline.keys()) {
        if (!observedFiles.has(rel)) changed.add(rel)
      }
      evidence.changed = [...changed].sort()
      evidence.modelRequests = usage.requests
      result.checks = grade(config.scenario, evidence)
      result.status = result.checks.every((check) => check.pass)
        ? 'pass'
        : 'fail'
    } catch (error) {
      result.reason = errorReason(error)
    } finally {
      clearTimeout(runtimeDeadline)
      const dbFile = join(config.artifactDir, 'data', 'vela.db')
      if (existsSync(dbFile)) {
        result.sessionFiles.push(relative(config.artifactDir, dbFile))
      }
      result.finalChars = chars(evidence.answers.at(-1) ?? '')
      result.toolCalls = evidence.calls.length
      result.durationMs = performance.now() - started
      await checkpoint()
      await Bun.write(
        join(config.artifactDir, 'result.json'),
        JSON.stringify(result, null, 2),
      )
    }
    return result
  }

  interface HistoricalSession {
    prompt(input: string): Promise<void>
    abort(reason?: unknown): Promise<void> | void
    messages: ReadonlyArray<{
      role: string
      content: string | ReadonlyArray<{ type: string; text?: string }>
    }>
  }
  interface HistoricalTestVela {
    dataDir: string
    vela: {
      ready(): Promise<void>
      subscribe(
        listener: (event: VelaEvent, sessionId: string) => void,
      ): () => void
      sessions(): Iterable<HistoricalSession>
      session(
        id: string,
        opts?: { tools?: readonly string[] },
      ): HistoricalSession
    }
    run(input: string): Promise<void>
    lastAssistantText(): string
    cleanup(): Promise<void>
  }
  const { createTestVela } = await load<{
    createTestVela(opts: Record<string, unknown>): HistoricalTestVela
  }>(config.runtime, paths.testing)
  const channelTesting = existsSync(join(config.runtime, paths.channelTesting))
    ? await load<{ drainChannels(vela: unknown): Promise<void> }>(
        config.runtime,
        paths.channelTesting,
      )
    : undefined
  const historicalVela =
    channelTesting || !existsSync(join(config.runtime, paths.legacyVela))
      ? undefined
      : await load<{
          velaInternals(vela: unknown): {
            gateway: { queues: Map<string, Promise<void>> }
          }
        }>(config.runtime, paths.legacyVela)
  const extensions: VelaExtension[] = []
  // Opt-in: evaluate the todo extension when the new-arm revision provides it (VELA_EVAL_TODO=1).
  if (
    process.env.VELA_EVAL_TODO === '1' &&
    existsSync(join(config.runtime, paths.todo))
  ) {
    const todo = await load<{ todo(): VelaExtension }>(
      config.runtime,
      paths.todo,
    )
    extensions.push(todo.todo())
  }
  if (config.scenario === 'M1')
    extensions.push(function readOnlyMemory(api) {
      api.on('tool_call', 'memory', (event) => {
        if (
          !['read', 'search', 'list', 'lint'].includes(
            String(event.input.action),
          )
        )
          return {
            block: true,
            reason:
              'This controlled eval permits only read-only memory tools; consolidation is evaluated separately.',
          }
      })
    })
  let server: ReturnType<typeof Bun.serve> | undefined
  let fake:
    | ReturnType<typeof import('../../test/support/lark.ts')['fakeLark']>
    | undefined
  let eventFactory:
    | typeof import('../../test/support/lark.ts')['larkEvent']
    | undefined
  if (config.scenario === 'C3') {
    const { web } = await load<{ web(): VelaExtension }>(
      config.runtime,
      paths.web,
    )
    extensions.push(web())
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response(page, { headers: { 'Content-Type': 'text/html' } }),
    })
  }
  if (config.scenario.startsWith('G')) {
    const runtimeHelpers = await load<Record<string, unknown>>(
      config.runtime,
      paths.helpers,
    )
    const helpers = {
      fakeLark: runtimeHelpers[
        paths.channelName === 'lark' ? 'fakeLark' : 'fakeFeishu'
      ] as typeof import('../../test/support/lark.ts')['fakeLark'],
      larkEvent: runtimeHelpers[
        paths.channelName === 'lark' ? 'larkEvent' : 'feishuEvent'
      ] as typeof import('../../test/support/lark.ts')['larkEvent'],
      historyMessage:
        runtimeHelpers.historyMessage as typeof import('../../test/support/lark.ts')['historyMessage'],
    }
    const adapter = await load<Record<string, unknown>>(
      config.runtime,
      paths.lark,
    )
    const lark = adapter[paths.channelName] as (
      opts: Record<string, unknown>,
    ) => VelaExtension
    fake = helpers.fakeLark()
    eventFactory = helpers.larkEvent
    extensions.push(
      lark({
        appId: 'eval-bot',
        owners: ['ou_alice'],
        chats: ['oc_group'],
        transport: fake.transport,
      }),
    )
    if (config.scenario === 'G1')
      fake.history.push(
        helpers.historyMessage(
          'meeting',
          'ou_bob',
          'The release meeting starts at 14:30 UTC.',
          '1000',
        ),
      )
    if (config.scenario === 'G5') {
      evidence.previousReport = previousReport
      const report = helpers.historyMessage(
        'report',
        'ou_bot',
        previousReport,
        '2000',
      )
      report.sender!.sender_type = 'app'
      fake.topicHistory.push([
        helpers.historyMessage(
          'root',
          'ou_alice',
          'Complete the release checklist.',
          '1000',
        ),
        report,
      ])
    }
  }
  const exitScenario = ['G6', 'G7', 'G8'].includes(config.scenario)
  // A group session runs in the chat's workspace, so a scenario that needs files there seeds them itself.
  const workspaceScenario = config.scenario === 'G10'
  const topicRoots =
    config.scenario === 'G6'
      ? ['g6_b', 'g6_a']
      : config.scenario === 'G8'
        ? ['g8_store', 'g8_recall']
        : ['g7_store', 'g7_recall']
  const { channelSessionId } = existsSync(join(config.runtime, paths.channelId))
    ? await load<{
        channelSessionId(
          channel: string,
          chatId: string,
          rootId?: string,
        ): string
      }>(config.runtime, paths.channelId)
    : {
        channelSessionId: (channel: string, chatId: string, rootId?: string) =>
          rootId ? `${channel}-${chatId}-${rootId}` : `${channel}-${chatId}`,
      }
  const scope =
    exitScenario || workspaceScenario
      ? await load<{
          chatDirectory(
            dataDir: string,
            channel: string,
            chatId: string,
          ): string
        }>(config.runtime, paths.scope)
      : undefined
  const t = createTestVela({
    cwd: config.cwd,
    dataDir: join(config.artifactDir, 'data'),
    model: 'eval/deepseek-flash',
    providers,
    thinkingLevel: config.thinking as 'max',
    extensionConfig: { memory: { dream: false } },
    extensions,
    files: config.scenario === 'G6' ? {} : files,
    // Restore normal backoff: the helper otherwise defaults retryBaseMs to zero. Keep product retries.
    limits: { retryBaseMs: 500 },
    session:
      config.scenario === 'C5'
        ? {
            tools: paths.usesPiCoreToolNames
              ? ['read', 'write', 'ls']
              : ['read_file', 'write_file', 'list_directory'],
          }
        : undefined,
  })
  let phase = 0
  const recallScenario = config.scenario === 'G7' || config.scenario === 'G8'
  const workspace = scope
    ? join(
        scope.chatDirectory(t.dataDir, paths.channelName, 'oc_group'),
        'workspace',
      )
    : config.cwd
  if (scope) mkdirSync(workspace, { recursive: true })
  const recallSessionId = channelSessionId(
    paths.channelName,
    'oc_group',
    topicRoots[1],
  )
  if (recallScenario) {
    evidence.recallPaths = {
      workspace,
      artifactDir: resolve(config.artifactDir),
    }
    evidence.recallMemory = []
  }
  let channelStarted = false
  let channelError: unknown
  let burstDelivered = false
  const drain = async () => {
    if (channelError) return
    if (channelTesting) return channelTesting.drainChannels(t.vela)
    if (!historicalVela) return
    // Historical snapshots are immutable and predate the testing entry.
    const gateway = historicalVela.velaInternals(t.vela).gateway as unknown as {
      queues: Map<string, Promise<void>>
    }
    while (gateway.queues.size && !channelError)
      await Promise.all([...gateway.queues.values()])
  }
  const calls = new Map<string, Call>()
  t.vela.subscribe((event: VelaEvent, sessionId) => {
    if (
      recallScenario &&
      sessionId === recallSessionId &&
      event.type === 'message_end' &&
      event.custom?.customType === 'memory' &&
      typeof event.message.content === 'string'
    )
      evidence.recallMemory!.push(event.message.content)
    if (
      event.type === 'agent_start' &&
      sessionId.startsWith(`${paths.channelName}-`)
    ) {
      channelStarted = true
      // G9 delivers the burst inside the trigger run so it provably queues behind it.
      if (
        config.scenario === 'G9' &&
        !burstDelivered &&
        sessionId === channelSessionId(paths.channelName, 'oc_group')
      ) {
        burstDelivered = true
        for (const [index, discussion] of burstDiscussion.entries())
          fake?.deliver(
            eventFactory!(
              {
                message_id: `burst_${index + 1}`,
                create_time: String(3100 + index),
                mentions: [],
                content: JSON.stringify({ text: discussion.text }),
              },
              discussion.sender,
            ),
          )
      }
    }
    const rawEvent = event as unknown as {
      type: string
      source?: string
      error?: unknown
      text?: string
    }
    // A failed progress update is not a failed scenario
    if (rawEvent.type === 'channel_error' && rawEvent.source !== 'feedback')
      channelError = rawEvent.error
    if (exitScenario && rawEvent.type === 'channel_reply') {
      const topicRootId = topicRoots.find(
        (root) =>
          channelSessionId(paths.channelName, 'oc_group', root) === sessionId,
      )
      evidence.deliveries.push({
        scope: topicRootId ? 'topic' : 'group',
        topicRootId,
        text: (rawEvent.text ?? '').replace(/<at\b[^>]*>.*?<\/at>\s*/g, ''),
      })
    }
    if (event.type === 'compaction_end' && event.result && !event.aborted)
      evidence.compactions.push(phase)
    if (event.type === 'tool_execution_start') {
      const args = { ...(event.args as Record<string, unknown>) }
      if (typeof args.path === 'string')
        args.path = relative(
          recallScenario ? workspace : config.cwd,
          resolve(recallScenario ? workspace : config.cwd, args.path),
        )
      const call = {
        name: event.toolName,
        args,
        phase,
        sessionId,
        success: false,
      }
      calls.set(event.toolCallId, call)
      evidence.calls.push(call)
    }
    if (event.type === 'tool_execution_end') {
      const call = calls.get(event.toolCallId)
      if (call) {
        call.success = !event.isError
        if (
          (recallScenario &&
            (sessionId === recallSessionId || call.name === 'memory')) ||
          (config.scenario === 'G6' && sessionId.endsWith('-g6_b')) ||
          (call.name === 'bash' &&
            call.success &&
            ['C2', 'C6'].includes(config.scenario))
        )
          call.output = event.result
      }
    }
  })
  const deadline = setTimeout(
    () => {
      channelError = new DOMException(
        'Scenario deadline exceeded',
        'TimeoutError',
      )
      for (const session of t.vela.sessions()) void session.abort(channelError)
    },
    ['C4', 'C5', 'C6'].includes(config.scenario) ? 600_000 : 300_000,
  )
  try {
    // The committed fixtures form the diff baseline, not part of the model's change.
    if (config.scenario !== 'G6' && Object.keys(files).length) {
      await command(config.cwd, ['git', 'add', '--', ...Object.keys(files)])
      const committed = await command(config.cwd, [
        'git',
        '-c',
        'user.name=Vela eval',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.email=eval@localhost',
        'commit',
        '-qm',
        'Seed eval task',
      ])
      if (!committed.ok) throw new Error('Fixture preparation failed')
    }
    await t.vela.ready()
    if (fake && eventFactory) {
      await (
        t.vela as unknown as { startChannels(): Promise<void> }
      ).startChannels()
      if (exitScenario) {
        evidence.inputs = []
        for (const [index, text] of prompts(config.scenario).entries()) {
          phase = index
          // G6: the code exists only once topic A starts, so B cannot find it before the hand-off.
          if (index === (config.scenario === 'G6' ? 1 : 0))
            for (const [path, content] of Object.entries(files)) {
              await mkdir(dirname(join(workspace, path)), { recursive: true })
              await Bun.write(join(workspace, path), content)
            }
          channelStarted = false
          const topicRootId = topicRoots[index]!
          evidence.inputs.push({ topicRootId, text })
          fake.deliver(
            eventFactory({
              message_id: `trigger_${topicRootId}`,
              root_id: topicRootId,
              thread_id: `thread_${topicRootId}`,
              create_time: String(3000 + index * 1000),
              content: JSON.stringify({ text: `@_user_1 ${text}` }),
            }),
          )
          while (!channelStarted && !channelError) await Bun.sleep(1)
          await drain()
          if (channelError) throw channelError
          if (config.scenario === 'G8' && index === 0 && config.dream) {
            await t.vela
              .session(
                channelSessionId(paths.channelName, 'oc_group', topicRoots[0]),
              )
              .prompt('/dream')
          }
          if (['G7', 'G8'].includes(config.scenario) && index === 0) {
            const { MemoryStore } = await load<
              typeof import('../../packages/vela/src/runtime/memory/index.ts')
            >(config.runtime, paths.memoryStore)
            // Inspect persisted entries, not tool arguments or MEMORY.md. Snapshot
            // before the fresh topic starts so its writes cannot earn store credit.
            const store = new MemoryStore(
              join(
                scope!.chatDirectory(t.dataDir, paths.channelName, 'oc_group'),
                'memory',
              ),
            )
            evidence.memoryEntries = store
              .list()
              .map(({ name, content }) => ({ name, content }))
            await Bun.write(
              join(config.artifactDir, 'memory-after-topic-1.json'),
              JSON.stringify(evidence.memoryEntries, null, 2),
            )
          }
        }
        evidence.answers = evidence.deliveries.map((item) => item.text)
      } else {
        // G11 opens with untagged discussion so the person's follow-up shares its session and history.
        if (config.scenario === 'G11') {
          fake.deliver(
            eventFactory({
              message_id: 'discussion',
              create_time: '3000',
              mentions: [],
              content: JSON.stringify({ text: prompts(config.scenario)[0] }),
            }),
          )
          while (!channelStarted && !channelError) await Bun.sleep(1)
          await drain()
          if (channelError) throw channelError
          channelStarted = false
        }
        if (workspaceScenario)
          for (const [path, content] of Object.entries(files)) {
            await mkdir(dirname(join(workspace, path)), { recursive: true })
            await Bun.write(join(workspace, path), content)
          }
        const unmentioned =
          config.scenario === 'G3' || config.scenario === 'G10'
        fake.deliver(
          eventFactory({
            message_id: config.scenario === 'G11' ? 'follow_up' : 'trigger',
            create_time: config.scenario === 'G11' ? '4000' : '3000',
            mentions: unmentioned
              ? []
              : [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
            content: JSON.stringify({
              text: `${unmentioned ? '' : '@_user_1 '}${prompts(config.scenario)[config.scenario === 'G11' ? 1 : 0]}`,
            }),
            ...(['G4', 'G5'].includes(config.scenario)
              ? { root_id: 'root', thread_id: 'thread' }
              : {}),
          }),
        )
        while (!channelStarted && !channelError) await Bun.sleep(1)
        await drain()
        if (channelError) throw channelError
        if (workspaceScenario)
          for (const path of Object.keys(files))
            evidence.files[path] = await Bun.file(join(workspace, path))
              .text()
              .catch(() => '')
        evidence.topics = fake.topics.map((topic) => topic.title)
        evidence.deliveries = fake.sent.map((item) => ({
          scope:
            config.scenario === 'G9' ||
            config.scenario === 'G11' ||
            (item.messageId === 'trigger' &&
              !['G4', 'G5'].includes(config.scenario))
              ? 'group'
              : 'topic',
          ...(item.messageId ? { messageId: item.messageId } : {}),
          text: item.text.replace(/<at\b[^>]*>.*?<\/at>\s*/g, ''),
        }))
        evidence.answers = evidence.deliveries.map((item) => item.text)
      }
    } else if (config.scenario === 'M1') {
      const { MemoryStore } = await load<
        typeof import('../../packages/vela/src/runtime/memory/index.ts')
      >(config.runtime, paths.memoryStore)
      const store = new MemoryStore(join(t.dataDir, 'memory'))
      store.save({
        name: 'deploy-day',
        description: 'Deploys happen on Friday.',
        type: 'project',
        content: 'Deploys happen on Friday.',
      })
      // Both sessions can read memory; the eval hook blocks writes while preserving inbox eligibility.
      const correction = t.vela.session('dream-correction', {
        tools: ['memory'],
      })
      await correction.prompt(prompts('M1')[0]!)
      if (config.dream) await correction.prompt('/dream')
      evidence.memoryEntries = store
        .list()
        .map(({ name, content }) => ({ name, content }))
      await Bun.write(
        join(config.artifactDir, 'memory-after-correction.json'),
        JSON.stringify(evidence.memoryEntries, null, 2),
      )
      const recall = t.vela.session('dream-recall', { tools: ['memory'] })
      await recall.prompt(prompts('M1')[1]!)
      const last = recall.messages
        .filter((message) => message.role === 'assistant')
        .at(-1)
      evidence.answers.push(
        typeof last?.content === 'string'
          ? last.content
          : (last?.content ?? [])
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join(''),
      )
    } else {
      for (const [index, prompt] of prompts(
        config.scenario,
        server?.url.href,
      ).entries()) {
        phase = index
        await t.run(prompt)
        if (channelError) throw channelError
        evidence.answers.push(t.lastAssistantText())
      }
    }
    await validateCoreOutcome()
  } catch (error) {
    result.reason = errorReason(error)
  } finally {
    clearTimeout(deadline)
    await t.cleanup().catch((error) => {
      result.status = 'error'
      result.reason = `Cleanup: ${errorReason(error)}`
    })
    server?.stop(true)
    const dbFile = join(config.artifactDir, 'data', 'vela.db')
    if (existsSync(dbFile))
      result.sessionFiles.push(relative(config.artifactDir, dbFile))
    const sessions = join(config.artifactDir, 'data', 'sessions')
    const entries = await readdir(sessions, { withFileTypes: true }).catch(
      () => [],
    )
    for (const entry of entries) {
      const file = entry.isDirectory()
        ? join(entry.name, 'transcript.jsonl')
        : entry.name
      if (file.endsWith('.jsonl') && existsSync(join(sessions, file)))
        result.sessionFiles.push(
          relative(config.artifactDir, join(sessions, file)),
        )
    }
    result.finalChars = chars(evidence.answers.at(-1) ?? '')
    if (config.scenario === 'C4')
      result.repetition = repetition(evidence.answers)
    result.toolCalls = evidence.calls.length
    result.durationMs = performance.now() - started
    await checkpoint()
    await Bun.write(
      join(config.artifactDir, 'result.json'),
      JSON.stringify(result, null, 2),
    )
  }
  return result
}

if (import.meta.main) {
  const config = JSON.parse(
    await readFile(process.argv[2]!, 'utf8'),
  ) as WorkerConfig
  const secret = await Bun.stdin.text()
  try {
    await runAttempt(config, secret || undefined)
  } catch (error) {
    await Bun.write(
      join(config.artifactDir, 'startup-error.json'),
      JSON.stringify({ reason: errorReason(error) }),
    )
    process.exitCode = 1
  }
}
