import { Buffer } from 'node:buffer'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { VelaDatabase } from '../../db/index.ts'
import type { ExecutionLocation } from '../../driver/execution/types.ts'
import type { VelaExtension } from '../../driver/extensions/types.ts'
import type { ImageContent, ModelMessage } from '../../driver/messages.ts'
import type { DocsPaths } from '../../driver/prompt/index.ts'
import {
  buildSessionContext,
  type SessionEntry,
} from '../../driver/session/entries.ts'
import type { CredentialStore } from '../../providers/auth/types.ts'
import type {
  ProviderDefinition,
  ThinkingLevel,
} from '../../providers/models/index.ts'
import type {
  EnvironmentRegistry,
  StreamDeltaEvent,
} from '../../runtime/index.ts'
import { createRuntime } from '../../runtime-sdk.ts'
import type { LocalVelaRuntime, RuntimeEvent } from '../../runtime-sdk-types.ts'
import { defaultDocsPaths } from '../../shared/docs-paths.ts'
import type { VelaLimits } from '../../shared/limits.ts'
import type { VelaLogger } from '../../shared/logger.ts'
import type { ModelInput } from '../../shared/provider-types.ts'
import { resolveShellPath } from '../../shared/shell-path.ts'
import {
  createFauxModel,
  type FauxModel,
  type FauxModelOptions,
  type FauxStep,
} from './faux.ts'

export interface FixtureSkill {
  name: string
  description: string
  body: string
  /** `disable-model-invocation: true`: only `/skill:<name>` runs it */
  disableModelInvocation?: boolean
}

export interface TestSessionSeedOptions {
  tools?: readonly string[]
  excludeTools?: readonly string[]
  noTools?: boolean
  systemPrompt?: string
  appendSystemPrompt?: string
  location?: ExecutionLocation
}

export interface TestVelaOptions {
  /** Main faux queue (streamText) */
  responses?: FauxStep[]
  /** Faux generate queue (generateText for summary compaction) */
  generate?: FauxStep[]
  /** Other faux options (chunkSize, cache, ...) */
  faux?: Omit<FauxModelOptions, 'responses' | 'generate'>
  /** Use this model instead of faux, or a `provider/id` (with `providers`); `t.model` is then unavailable */
  model?: ModelInput
  /** Model providers, same as createRuntime's `providers` */
  providers?: Record<string, ProviderDefinition>
  /** Optional credential store */
  credentials?: CredentialStore
  /** Default thinking level for new sessions (default medium) */
  thinkingLevel?: ThinkingLevel
  /** Reuse an existing directory (e.g. to test session resume); a new temp directory if omitted */
  cwd?: string
  /** Agent/data directory (relative to cwd if relative), default `.vela-data` */
  dataDir?: string
  /** Alias for `dataDir` matching `CreateRuntimeOptions.agentDir` */
  agentDir?: string
  /** @internal Optional pre-opened SQLite database to share */
  db?: VelaDatabase
  /** Isolated in-memory SQLite database ignoring disk config/auth */
  ephemeral?: boolean
  /** In-memory SQLite session database while keeping `agentDir` config/memory (`--no-session`) */
  ephemeralSessions?: boolean
  /** Shell for Bash tests; Windows fixtures detect Git for Windows automatically. */
  shellPath?: string
  /** Id of the default session (`t.sessionId`), default `'default'` */
  sessionId?: string
  /** Files to create in cwd: relative path → content */
  files?: Record<string, string>
  /** Skills to create in cwd/.skills (`<name>/SKILL.md`) */
  skills?: FixtureSkill[]
  /** Limit overrides; tests default to retryBaseMs=0 so retries don't wait */
  limits?: Partial<VelaLimits>
  logger?: VelaLogger
  /** Per-extension config sections (`vela.config`), keyed by extension name */
  extensionConfig?: Record<string, Record<string, unknown>>
  /** Extensions to load (inline `VelaExtension` factories or file paths) */
  extensions?: readonly (string | VelaExtension)[]
  /** Options applied to the default session on first open */
  session?: TestSessionSeedOptions
  /** Built-in documentation paths for `<docs>` (`false` disables) */
  docs?: DocsPaths | false
  /** Enable MCP server pooling (default `false` in offline test harness) */
  mcp?: boolean
  /** @internal Custom runtime MCP adapter (e.g. shared pool or in-memory test transport). */
  mcpAdapter?: import('../../driver/runtime-adapter.ts').RuntimeMcpAdapter
  hostEnv?: Record<string, string | undefined>
  offline?: boolean
  dreamEnabled?: boolean
  autoCompaction?: boolean
  environments?: Record<string, unknown> | EnvironmentRegistry
  trustOverride?: (location: ExecutionLocation) => boolean | Promise<boolean>
  toolApprovalCheck?: (
    toolName: string,
    input: unknown,
    sessionId: string,
  ) =>
    | Promise<{ requireApproval?: boolean; summary?: string } | undefined>
    | { requireApproval?: boolean; summary?: string }
    | undefined
  /** Skip checking on cleanup that the faux script was fully used */
  allowPendingResponses?: boolean
}

export interface TestRunOptions {
  images?: ImageContent[]
}

export interface TestVela {
  runtime: LocalVelaRuntime
  sessionId: string
  cwd: string
  agentDir: string
  dataDir: string
  events: RuntimeEvent[]
  deltas: StreamDeltaEvent[]
  readonly model: FauxModel
  readonly messages: ModelMessage[]
  ready(): Promise<void>
  refreshMessages(): Promise<ModelMessage[]>
  run(input: string, runOptions?: TestRunOptions): Promise<void>
  eventTypes(): RuntimeEvent['type'][]
  eventsOf<T extends RuntimeEvent['type']>(
    type: T,
  ): Extract<RuntimeEvent, { type: T }>[]
  eventsIn(id: string): RuntimeEvent[]
  clearEvents(): void
  streamedText(): string
  lastAssistantText(): string
  path(relativePath: string): string
  dataPath(relativePath: string): string
  exists(relativePath: string): boolean
  readData(relativePath: string): Promise<string>
  readFile(relativePath: string): Promise<string>
  writeFile(relativePath: string, content: string): void
  cleanup(options?: { keepDir?: boolean }): Promise<void>
}

const live = new Set<{ cleanup(): Promise<void> }>()
// The original creator still owns a retained directory across runtime restarts.
const retained = new Map<string, number>()

function shouldKeepBuiltinWeb(
  extensions: readonly (string | VelaExtension)[] | undefined,
): boolean {
  if (!extensions) return false
  return extensions.some((ext) =>
    typeof ext === 'string'
      ? /^[+]?builtin:web$/.test(ext.trim())
      : ext.name === 'web',
  )
}

/**
 * Assembles a real `LocalVelaRuntime` via `createRuntime()` in a temp directory with the
 * faux model, a default project + session (`t.sessionId`), and live event/delta recording.
 */
export function createTestVela(options: TestVelaOptions = {}): TestVela {
  const ownsDir = !options.cwd
  const cwd =
    options.cwd ?? realpathSync(mkdtempSync(join(tmpdir(), 'vela-test-')))
  const inode = ownsDir ? lstatSync(cwd).ino : undefined
  for (const [path, content] of Object.entries(options.files ?? {}))
    writeFile(join(cwd, path), content)
  for (const skill of options.skills ?? []) writeSkill(cwd, skill)

  const rawDir = options.agentDir ?? options.dataDir ?? '.vela-data'
  const agentDir = isAbsolute(rawDir) ? rawDir : resolve(cwd, rawDir)

  const faux = options.model
    ? undefined
    : createFauxModel({
        ...options.faux,
        responses: options.responses,
        generate: options.generate,
      })

  const effectiveExtensions: Array<string | VelaExtension> = [
    ...(shouldKeepBuiltinWeb(options.extensions) ? [] : ['-builtin:web']),
    ...(options.extensions ?? []),
  ]
  const dreamFromExtCfg =
    typeof options.extensionConfig?.memory?.dream === 'boolean'
      ? options.extensionConfig.memory.dream
      : undefined

  const runtime: LocalVelaRuntime = createRuntime({
    agentDir,
    ephemeral: options.ephemeral,
    ephemeralSessions: options.ephemeralSessions,
    db: options.db,
    hostEnv: options.hostEnv ?? {},
    providers: options.providers,
    credentials: options.credentials,
    defaultModel: options.model ?? (faux as FauxModel),
    defaultThinkingLevel: options.thinkingLevel,
    shellPath:
      options.shellPath ??
      resolveShellPath(undefined, {
        platform: process.platform,
        env: process.env,
      }),
    limits: { retryBaseMs: 0, ...options.limits },
    extensions: effectiveExtensions,
    extensionConfig: options.extensionConfig,
    docs: options.docs ?? defaultDocsPaths(),
    mcp: options.mcp ?? false,
    mcpAdapter: options.mcpAdapter,
    offline: options.offline,
    dreamEnabled: options.dreamEnabled ?? dreamFromExtCfg,
    autoCompaction: options.autoCompaction,
    environments: options.environments,
    trustOverride: options.trustOverride ?? (() => true),
    toolApprovalCheck: options.toolApprovalCheck,
    logger: options.logger,
  })

  const sessionId = options.sessionId ?? 'default'
  const events: RuntimeEvent[] = []
  const deltas: StreamDeltaEvent[] = []
  let cachedMessages: ModelMessage[] = []

  const unsubEvents = runtime.events.subscribe((event) => {
    events.push(event)
    if (event.sessionId === sessionId) {
      if (event.type === 'message_committed' && !event.customType) {
        cachedMessages.push(event.message as ModelMessage)
      } else if (event.type === 'session_reset') {
        cachedMessages = []
      }
    }
  })
  const unsubDeltas = runtime.events.subscribeDeltas((delta) => {
    deltas.push(delta)
  })

  let initPromise: Promise<void> | undefined
  const ensureReady = (): Promise<void> => {
    initPromise ??= (async () => {
      await runtime.ready()
      let project = await runtime.projects.getByCwd(cwd)
      if (!project) {
        project = await runtime.projects.create({
          name: basename(cwd) || 'test',
          cwd,
          hubSessionId: false,
        })
      }
      const existing = await runtime.sessions.get(sessionId)
      if (!existing) {
        await runtime.sessions.create({
          id: sessionId,
          projectId: project.id,
          kind: 'work',
          worktree: false,
          location: options.session?.location ?? { environment: 'local', cwd },
        })
      }
      await runtime.sessions.configure(sessionId, {
        cwd: options.session?.location?.cwd ?? cwd,
        loadUntrustedContextFiles: true,
        ...(options.session?.tools
          ? { tools: [...options.session.tools] }
          : {}),
        ...(options.session?.excludeTools
          ? { excludeTools: [...options.session.excludeTools] }
          : {}),
        ...(options.session?.noTools ? { noTools: true } : {}),
        ...(options.session?.systemPrompt !== undefined
          ? { systemPrompt: options.session.systemPrompt }
          : {}),
        ...(options.session?.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: options.session.appendSystemPrompt }
          : {}),
      })
      const snap = await runtime.sessions.inspect(sessionId, {
        includeEntries: true,
      })
      cachedMessages = contextMessages(snap.branch, snap.leafId)
    })()
    return initPromise
  }

  const refreshMessages = async (): Promise<ModelMessage[]> => {
    await ensureReady()
    const snap = await runtime.sessions.inspect(sessionId, {
      includeEntries: true,
    })
    cachedMessages = contextMessages(snap.branch, snap.leafId)
    return cachedMessages
  }

  const t: TestVela = {
    runtime,
    sessionId,
    cwd,
    agentDir,
    dataDir: agentDir,
    /** Structured runtime events across all sessions, in order */
    events,
    /** Live stream deltas across all sessions, in order */
    deltas,
    get model(): FauxModel {
      if (!faux) throw new Error('createTestVela: a custom model was passed')
      return faux
    },
    get messages(): ModelMessage[] {
      return cachedMessages
    },
    ready: () => ensureReady(),
    refreshMessages,

    /** Runs one turn (or extension `/command`) in the default session */
    async run(input: string, runOptions?: TestRunOptions): Promise<void> {
      await ensureReady()
      if (input.trimStart().startsWith('/') && !runOptions?.images?.length) {
        const cmd = await runtime.sessions.runCommand(sessionId, input)
        if (cmd.handled) {
          await refreshMessages()
          return
        }
      }
      const attachments = runOptions?.images?.length
        ? await Promise.all(
            runOptions.images.map(async (img, idx) => {
              const ext = img.mimeType.split('/')[1] || 'png'
              const blob = await runtime.blobs.storeInbound({
                sessionId,
                filename: `image-${idx + 1}.${ext}`,
                mimeType: img.mimeType,
                bytes: Buffer.from(img.data, 'base64'),
              })
              return {
                blobId: blob.id,
                name: blob.filename,
                mimeType: img.mimeType,
                inlineOnly: true,
              }
            }),
          )
        : undefined
      const beforeIdx = events.length
      const { eventId } = await runtime.prompt(sessionId, {
        text: input,
        ...(attachments ? { attachments } : {}),
      })
      await runtime.waitForIdle(sessionId)
      await refreshMessages()
      // Report the outcome of the run that consumed this prompt, not a later
      // follow-up run (e.g. a queued steer) that finished after it.
      const recent = events.slice(beforeIdx)
      const runId = recent.find(
        (e): e is Extract<RuntimeEvent, { type: 'run_started' }> =>
          e.type === 'run_started' &&
          e.sessionId === sessionId &&
          e.inboxEventIds?.includes(eventId) === true,
      )?.runId
      const finished = runId
        ? recent
            .filter(
              (e): e is Extract<RuntimeEvent, { type: 'run_finished' }> =>
                e.type === 'run_finished' && e.runId === runId,
            )
            // A run resumed after an approval finishes again under the same id
            .at(-1)
        : undefined
      if (finished?.status === 'failed') {
        throw new Error(finished.error ?? 'Run failed')
      }
    },

    /** Sequence of structured runtime event types, for asserting on flow */
    eventTypes: (): RuntimeEvent['type'][] => events.map((e) => e.type),
    eventsOf: <T extends RuntimeEvent['type']>(type: T) =>
      events.filter(
        (e): e is Extract<RuntimeEvent, { type: T }> => e.type === type,
      ),
    /** Events of one session */
    eventsIn: (id: string): RuntimeEvent[] =>
      events.filter((e) => e.sessionId === id),
    clearEvents: () => {
      events.length = 0
      deltas.length = 0
    },
    /** All streamed text (`text_delta`) joined */
    streamedText: () =>
      deltas
        .flatMap((d) => (d.type === 'text_delta' ? [d.delta] : []))
        .join(''),
    /** Text of the default session's last assistant message */
    lastAssistantText: () => lastAssistantText(cachedMessages),

    path: (relativePath: string) => join(cwd, relativePath),
    dataPath: (relativePath: string) => join(agentDir, relativePath),
    exists: (relativePath: string) => existsSync(join(agentDir, relativePath)),
    readData: (relativePath: string) =>
      readFile(join(agentDir, relativePath), 'utf8'),
    readFile: (relativePath: string) =>
      readFile(join(cwd, relativePath), 'utf8'),
    writeFile: (relativePath: string, content: string) =>
      writeFile(join(cwd, relativePath), content),

    /** Disposes the runtime and removes the temp directory it created; by default checks the faux script was fully used */
    async cleanup({ keepDir = false } = {}) {
      live.delete(t)
      unsubEvents()
      unsubDeltas()
      await runtime.dispose()
      if (inode !== undefined && keepDir) retained.set(cwd, inode)
      if (ownsDir && !keepDir) rmSync(cwd, { recursive: true, force: true })
      if (faux && !options.allowPendingResponses && faux.pending() > 0)
        throw new Error(
          `faux script has ${faux.pending()} unused response(s) after ${faux.calls.length} request(s)`,
        )
    },
  }
  live.add(t)
  return t
}

/** Call in afterEach: cleans up any TestVela not yet cleaned up. */
export async function cleanupTestVelas(): Promise<void> {
  const errors: unknown[] = []
  for (const t of [...live].reverse())
    await t.cleanup().catch((e) => errors.push(e))
  if (errors.length) throw errors[0]
  for (const [cwd, inode] of retained) {
    retained.delete(cwd)
    const info = lstatSync(cwd, { throwIfNoEntry: false })
    if (!info) continue
    if (!info.isDirectory() || info.ino !== inode || realpathSync(cwd) !== cwd)
      throw Error(`Retained test directory changed: ${cwd}`)
    rmSync(cwd, { recursive: true })
  }
}

/** Creates a temp directory not owned by a TestVela, for tests where several runtimes share a directory */
export function tempDir(prefix = 'vela-test-'): {
  path: string
  cleanup(): void
} {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) }
}

/** The model context of the branch, as the provider receives it (custom messages, shell output, summaries included) */
function contextMessages(
  branch: SessionEntry[],
  leafId: string | null,
): ModelMessage[] {
  return buildSessionContext(branch, leafId).messages
}

function lastAssistantText(messages: readonly ModelMessage[]): string {
  const last = [...messages].reverse().find((m) => m.role === 'assistant')
  if (!last) return ''
  if (typeof last.content === 'string') return last.content
  return last.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
}

function writeFile(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function writeSkill(cwd: string, skill: FixtureSkill) {
  const frontmatter = [
    '---',
    `name: ${skill.name}`,
    `description: ${skill.description}`,
    ...(skill.disableModelInvocation ? ['disable-model-invocation: true'] : []),
    '---',
  ].join('\n')
  writeFile(
    join(cwd, '.skills', skill.name, 'SKILL.md'),
    `${frontmatter}\n\n${skill.body}\n`,
  )
}
