import { mkdirSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { VelaExtension } from '../../packages/vela/src/driver/extensions/types.ts'
import type { ModelMessage } from '../../packages/vela/src/driver/messages.ts'
import type { ProviderDefinition } from '../../packages/vela/src/providers/models/index.ts'
import type { Call, Evidence, ScenarioId } from './graders.ts'
import { fixtures, page, prompts } from './scenarios.ts'

async function load<T>(runtime: string, file: string): Promise<T> {
  return import(pathToFileURL(join(runtime, file)).href)
}

function isKnownVelaEvalError(message: string): boolean {
  return (
    /^(?:Context|Request) exceeds the safe input size/.test(message) ||
    message.startsWith('Context still exceeds') ||
    message.startsWith('Summary input exceeds') ||
    message.startsWith('Context needs a summary') ||
    message.startsWith('Summary was not fully generated') ||
    message.startsWith('Summary does not match') ||
    message.startsWith('Summary quotes are not') ||
    message.startsWith('faux:')
  )
}

function lastAssistantTextOf(
  branch: ReadonlyArray<{ type: string; message?: ModelMessage }>,
): string {
  const messages = branch.flatMap((entry) =>
    entry.type === 'message' && entry.message ? [entry.message] : [],
  )
  const last = [...messages].reverse().find((m) => m.role === 'assistant')
  if (!last) return ''
  if (typeof last.content === 'string') return last.content
  return last.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

export async function runRuntimeCoreAttempt(params: {
  runtimePath: string
  cwd: string
  artifactDir: string
  scenario: ScenarioId
  thinking: string
  dream?: boolean
  providers: Record<string, ProviderDefinition>
  runtimeSdkPath: string
  memoryStorePath: string
  usesPiCoreToolNames: boolean
  evidence: Evidence
  getPhase: () => number
  setPhase: (p: number) => void
  getLastModelError?: () => unknown
  runGitCommand: (
    cwd: string,
    args: string[],
  ) => Promise<{ ok: boolean; text: string }>
  signal?: AbortSignal
}): Promise<void> {
  const {
    runtimePath,
    cwd,
    artifactDir,
    scenario,
    thinking,
    dream,
    providers,
    runtimeSdkPath,
    memoryStorePath,
    usesPiCoreToolNames,
    evidence,
    getPhase,
    setPhase,
    getLastModelError,
    runGitCommand,
    signal,
  } = params

  const sdkMod = await load<
    typeof import('../../packages/vela/src/runtime-sdk.ts')
  >(runtimePath, runtimeSdkPath)

  const files = fixtures(scenario)
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, path)), { recursive: true })
    await Bun.write(join(cwd, path), content)
  }

  // The committed fixtures form the diff baseline, not part of the model's change.
  if (Object.keys(files).length) {
    await runGitCommand(cwd, ['git', 'add', '--', ...Object.keys(files)])
    const committed = await runGitCommand(cwd, [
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

  const extensions: Array<string | VelaExtension> = []
  if (process.env.VELA_EVAL_TODO !== '1') {
    extensions.push('-builtin:todo')
  }
  if (scenario !== 'C3') {
    extensions.push('-builtin:web')
  }
  if (scenario === 'M1') {
    extensions.push(function readOnlyMemory(api) {
      api.on('tool_call', 'memory', (event) => {
        if (
          !['read', 'search', 'list', 'lint'].includes(
            String(event.input.action),
          )
        ) {
          return {
            block: true,
            reason:
              'This controlled eval permits only read-only memory tools; consolidation is evaluated separately.',
          }
        }
      })
    })
  }

  let server: ReturnType<typeof Bun.serve> | undefined
  if (scenario === 'C3') {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response(page, { headers: { 'Content-Type': 'text/html' } }),
    })
  }

  const dataDir = join(artifactDir, 'data')
  mkdirSync(dataDir, { recursive: true })

  const runtime = sdkMod.createRuntime({
    agentDir: dataDir,
    providers,
    defaultModel: 'eval/deepseek-flash',
    defaultThinkingLevel: thinking as 'max',
    limits: { retryBaseMs: 500 },
    extensions,
    dreamEnabled: false,
    mcp: false,
    hostEnv: {},
    trustOverride: () => true,
  })

  const calls = new Map<string, Call>()
  let lastRunError: { sessionId: string; error: string } | undefined

  const unsub = runtime.events.subscribe((event) => {
    if (event.type === 'compaction_finished') {
      evidence.compactions.push(getPhase())
    }
    if (event.type === 'tool_started') {
      const args =
        event.input && typeof event.input === 'object'
          ? { ...(event.input as Record<string, unknown>) }
          : {}
      if (typeof args.path === 'string') {
        args.path = relative(cwd, resolve(cwd, args.path))
      }
      const call: Call = {
        name: event.toolName,
        args,
        phase: getPhase(),
        sessionId: event.sessionId,
        success: false,
      }
      calls.set(event.toolCallId, call)
      evidence.calls.push(call)
    }
    if (event.type === 'tool_finished') {
      const call = calls.get(event.toolCallId)
      if (call) {
        call.success = !event.isError
        if (
          (scenario === 'M1' && call.name === 'memory') ||
          (call.name === 'bash' &&
            call.success &&
            ['C2', 'C6'].includes(scenario))
        ) {
          call.output = event.result
        }
      }
    }
    if (event.type === 'run_finished' && event.status === 'failed') {
      lastRunError = {
        sessionId: event.sessionId,
        error: event.error ?? 'Run failed',
      }
    }
  })

  const onAbort = () => {
    void (async () => {
      const sessions = await runtime.sessions.list().catch(() => [])
      await Promise.all(
        sessions.map((s) =>
          runtime.stop(s.id, 'Scenario deadline exceeded').catch(() => {}),
        ),
      )
      await runtime.dispose().catch(() => {})
    })()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const runPromptTurn = async (sessionId: string, text: string) => {
    signal?.throwIfAborted?.()
    lastRunError = undefined
    await runtime.prompt(sessionId, { text })
    await runtime.waitForIdle(sessionId)
    signal?.throwIfAborted?.()
    const failed = lastRunError as
      | { sessionId: string; error: string }
      | undefined
    if (failed?.sessionId === sessionId) {
      const msg = failed.error
      if (isKnownVelaEvalError(msg)) {
        throw new Error(msg)
      }
      throw getLastModelError?.() ?? new Error(msg)
    }
  }

  try {
    await runtime.ready()
    const project = await runtime.projects.create({
      name: 'eval-work',
      cwd,
      hubSessionId: false,
      defaultLocation: { environment: 'local', cwd },
    })

    if (scenario === 'M1') {
      const { MemoryStore, resolveMemoryDirs } = await load<
        typeof import('../../packages/vela/src/runtime/memory/index.ts')
      >(runtimePath, memoryStorePath)
      const dirs = resolveMemoryDirs(dataDir, project.id)
      const store = new MemoryStore(dirs.localDir)
      store.save({
        name: 'deploy-day',
        description: 'Deploys happen on Friday.',
        type: 'project',
        content: 'Deploys happen on Friday.',
      })

      await runtime.sessions.create({
        id: 'dream-correction',
        worktree: false,
        projectId: project.id,
        kind: 'work',
        location: { environment: 'local', cwd },
      })
      await runtime.sessions.configure('dream-correction', {
        cwd,
        tools: ['memory'],
      })
      await runPromptTurn('dream-correction', prompts('M1')[0]!)

      if (dream) {
        const dreamNotices: string[] = []
        const unsubDream = runtime.events.subscribe((evt) => {
          if (evt.sessionId === 'dream-correction' && evt.type === 'notify') {
            dreamNotices.push(evt.message)
          }
        })
        try {
          const cmdRes = await runtime.sessions.runCommand(
            'dream-correction',
            '/dream',
          )
          if (!cmdRes.handled) {
            throw new Error('M1 /dream command was not handled')
          }
          await runtime.waitForIdle('dream-correction')
          signal?.throwIfAborted?.()
        } finally {
          unsubDream()
        }
        const failedNotice = dreamNotices.find((m) =>
          m.startsWith('[dream] Failed: '),
        )
        if (failedNotice) {
          const inner = failedNotice
            .slice('[dream] Failed: '.length)
            .replace(/\. Inbox retained\.$/, '')
          if (isKnownVelaEvalError(inner)) {
            throw new Error(inner)
          }
          throw getLastModelError?.() ?? new Error(inner)
        }
        const dreamFailure = dreamNotices.find(
          (m) =>
            m.includes('Memory is not enabled') ||
            m.startsWith('[dream] Skipped all'),
        )
        const hasDreamReport = dreamNotices.some(
          (m) =>
            m.startsWith('[dream]') &&
            !m.includes('Starting memory consolidation'),
        )
        if (dreamFailure || !hasDreamReport) {
          throw new Error(
            `M1 /dream consolidation failed: ${dreamFailure ?? 'no completion report'}`,
          )
        }
      }

      evidence.memoryEntries = store
        .list()
        .map(({ name, content }) => ({ name, content }))
      await Bun.write(
        join(artifactDir, 'memory-after-correction.json'),
        JSON.stringify(evidence.memoryEntries, null, 2),
      )

      await runtime.sessions.create({
        id: 'dream-recall',
        worktree: false,
        projectId: project.id,
        kind: 'work',
        location: { environment: 'local', cwd },
      })
      await runtime.sessions.configure('dream-recall', {
        cwd,
        tools: ['memory'],
      })
      await runPromptTurn('dream-recall', prompts('M1')[1]!)
      const recallSnap = await runtime.sessions.inspect('dream-recall', {
        includeEntries: true,
      })
      evidence.answers.push(lastAssistantTextOf(recallSnap.branch))
    } else {
      await runtime.sessions.create({
        id: 'default',
        worktree: false,
        projectId: project.id,
        kind: 'work',
        location: { environment: 'local', cwd },
      })
      await runtime.sessions.configure('default', {
        cwd,
        loadUntrustedContextFiles: true,
        ...(scenario === 'C5'
          ? {
              tools: usesPiCoreToolNames
                ? ['read', 'write', 'ls']
                : ['read_file', 'write_file', 'list_directory'],
            }
          : {}),
      })
      for (const [index, prompt] of prompts(
        scenario,
        server?.url.href,
      ).entries()) {
        setPhase(index)
        await runPromptTurn('default', prompt)
        const snap = await runtime.sessions.inspect('default', {
          includeEntries: true,
        })
        evidence.answers.push(lastAssistantTextOf(snap.branch))
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    unsub()
    server?.stop(true)
    await runtime.dispose().catch(() => {})
  }
}
