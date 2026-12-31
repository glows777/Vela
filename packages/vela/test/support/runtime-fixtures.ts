import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../src/db/sqlite.ts'
import { createVelaAgentDriver } from '../../src/driver/runtime-adapter.ts'
import type { createRuntimeMcpAdapter } from '../../src/mcp/index.ts'
import {
  type ChannelAdapter,
  type ChannelOutboundMessage,
  VelaRuntimeEngine,
} from '../../src/runtime/index.ts'
import type { LocalVelaRuntime } from '../../src/runtime-sdk.ts'
import { createFauxModel, type FauxStep } from '../../src/testing/core/index.ts'

export interface CleanupTracker {
  add: (fn: () => Promise<void> | void) => void
  tempDir: (prefix?: string) => string
  run: () => Promise<void>
}

export function createCleanupTracker(
  defaultPrefix = 'vela-test-',
): CleanupTracker {
  const cleanups: Array<() => Promise<void> | void> = []
  return {
    add(fn) {
      cleanups.push(fn)
    },
    tempDir(prefix = defaultPrefix) {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      return dir
    },
    async run() {
      while (cleanups.length > 0) {
        await Promise.resolve(cleanups.pop()!()).catch(() => {})
      }
    },
  }
}

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

export function initGitRepo(cwd: string): void {
  execFileSync('git', ['init', '-q'], { cwd })
}

export async function registerRecordingChannel(
  runtime: VelaRuntimeEngine,
  channel = 'lark',
) {
  const delivered: ChannelOutboundMessage[] = []
  let ingest!: Parameters<ChannelAdapter['start']>[0]['ingest']
  await runtime.registerChannel({
    name: channel,
    start: async (ctx) => {
      ingest = ctx.ingest
    },
    stop: async () => {},
    deliver: async (msg) => {
      delivered.push(msg)
      return { externalMessageId: `out-${delivered.length}` }
    },
  })
  return { delivered, ingest }
}

export function createRuntimeWithDriver(options: {
  root: string
  responses: FauxStep[]
  agentDir?: string
  offline?: boolean
  mcp?: ReturnType<typeof createRuntimeMcpAdapter>
  tools?: Parameters<typeof createVelaAgentDriver>[0]['tools']
  toolApprovalCheck?: Parameters<
    typeof createVelaAgentDriver
  >[0]['toolApprovalCheck']
}) {
  const db = openDatabase({ path: join(options.root, 'vela.db') })
  const agentDir = options.agentDir ?? options.root
  const model = createFauxModel({ responses: options.responses })
  const runtime = new VelaRuntimeEngine({ db, agentDir })
  const driver = createVelaAgentDriver({
    db,
    agentDir,
    blobs: runtime.blobs,
    timers: runtime.timers,
    eventBus: runtime.eventBus,
    wakeSession: (sid) => runtime.scheduleSession(sid),
    defaultModel: model,
    offline: options.offline ?? true,
    mcp: options.mcp,
    tools: options.tools,
    toolApprovalCheck: options.toolApprovalCheck,
  })
  runtime.registerDriver(driver)
  return { db, runtime, model, driver }
}

export function createDriverSessionHarness(prefix = 'vela-driver-') {
  const created: { runtime?: LocalVelaRuntime; dirs: string[] } = { dirs: [] }
  return {
    created,
    async cleanup() {
      await created.runtime?.dispose().catch(() => {})
      created.runtime = undefined
      for (const dir of created.dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    setupDir() {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      created.dirs.push(dir)
      return dir
    },
    async ensureSession(
      runtime: LocalVelaRuntime,
      id: string,
      cwd: string,
    ): Promise<void> {
      await runtime.ready()
      const existing = await runtime.sessions.get(id)
      if (!existing) {
        await runtime.sessions.create({
          id,
          kind: 'work',
          location: { environment: 'local', cwd },
        })
      }
    },
    async runPrompt(
      runtime: LocalVelaRuntime,
      sessionId: string,
      text: string,
    ): Promise<void> {
      let failedError: string | undefined
      const unsub = runtime.events.subscribe((ev) => {
        if (
          ev.type === 'run_finished' &&
          ev.sessionId === sessionId &&
          ev.status === 'failed'
        ) {
          failedError = ev.error ?? 'Run failed'
        }
      })
      try {
        await runtime.prompt(sessionId, { text })
        await runtime.waitForIdle(sessionId)
      } finally {
        unsub()
      }
      if (failedError) throw new Error(failedError)
    },
  }
}
