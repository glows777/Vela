/**
 * Shared test helpers strictly scoped to `apps/desktop/test/projects/**`.
 */

import { afterEach } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import type { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import type { ProjectApprovalAdapter } from '../../src/main/projects/orchestrator.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import type { ProjectRuntimeHerdrHost } from '../../src/main/projects/runtime.ts'
import type {
  WakeTimerDriver,
  WakeTimerHandle,
} from '../../src/main/projects/wake-scheduler.ts'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { resetProjectsStoreForTest } from '../../src/renderer/projects/projects-store.ts'
import type {
  HerdrRunInput,
  HerdrSleepState,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import type { ProjectRecord } from '../../src/shared/projects.ts'
import type { ProjectsBridge } from '../../src/shared/projects-bridge.ts'
import {
  createCleanupStack,
  createTempDirTracker,
  initGitRepo as initBaseGitRepo,
  type TempDirTracker,
} from '../support/fixtures.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '../..')

export function initPhysicalGitRepo(
  dir: string,
  opts?: { readmeContent?: string; remoteOrigin?: string },
): string {
  initBaseGitRepo(dir, { readmeContent: opts?.readmeContent })
  if (opts?.remoteOrigin) {
    execFileSync('git', ['remote', 'add', 'origin', opts.remoteOrigin], {
      cwd: dir,
      stdio: 'ignore',
    })
  }
  return physicalPath(dir)
}

export function initProjectGitRepo(
  dirs: TempDirTracker,
  prefix = 'vela-proj-repo-',
  opts?: { readmeContent?: string; remoteOrigin?: string; realpath?: boolean },
): string {
  return initPhysicalGitRepo(
    dirs.makeTempDir(prefix, { realpath: opts?.realpath }),
    opts,
  )
}

export function trackWorktreeCleanup(
  cleanups: Array<() => Promise<void> | void>,
  worktreeService: GitWorktreeService,
  worktreePath: string,
): void {
  cleanups.push(async () => {
    await worktreeService
      .removeWorktree({
        machine: null,
        worktreePath,
        deleteBranch: true,
        force: true,
      })
      .catch(() => {})
  })
}

export interface ProjectMcpEnvelope {
  result?: {
    content?: Array<{ type?: string; text?: string }>
    isError?: boolean
    _meta?: { terminateTurn?: boolean }
    tools?: Array<{ name: string }>
    serverInfo?: { name?: string }
  }
  error?: {
    code: number
    message: string
    data?: { statusCode?: number; code?: string; [k: string]: unknown }
  }
}

export async function postProjectMcpRaw(
  url: string,
  body: unknown,
  authHeader?: string | null,
  extraHeaders?: Record<string, string>,
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(authHeader ? { Authorization: authHeader } : {}),
      ...extraHeaders,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const json = (await res.json()) as ProjectMcpEnvelope
  const rawText = json.result?.content?.[0]?.text
  let payload: Record<string, unknown> | undefined
  if (typeof rawText === 'string') {
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>
    } catch {
      // Plain text error payload
    }
  }
  return {
    status: res.status,
    httpStatus: res.status,
    json,
    result: json.result,
    error: json.error,
    isError: Boolean(json.result?.isError || json.error),
    errorCode: json.error?.code,
    errorMessage: json.error?.message,
    rawText,
    payload,
  }
}

export function callProjectMcpTool(
  url: string,
  token: string | null,
  name: string,
  args: Record<string, unknown> = {},
) {
  return postProjectMcpRaw(
    url,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    },
    token ? `Bearer ${token}` : null,
  )
}

export function createBlockedApprovalAdapter(
  terminals: Map<string, HerdrTerminal>,
  defaultTitle = 'Approve command?',
): ProjectApprovalAdapter {
  return {
    async getApproval(address) {
      const cur = terminals.get(address)
      if (cur?.status?.state !== 'blocked') return null
      const title = cur.status.msg ?? defaultTitle
      return {
        address,
        foregroundPid: cur.pid,
        turn: cur.turn,
        statusKind: 'permission',
        observedAtMs: Date.now(),
        promptKey: `pk:${cur.status.msg ?? 'approve'}`,
        parsed: {
          kind: 'permission',
          mode: 'numbered',
          title,
          screen: `${title}\n1. Allow\n2. Deny`,
          options: [
            { label: 'Allow', number: '1', keys: ['1', 'enter'] },
            { label: 'Deny', number: '2', keys: ['2', 'enter'] },
          ],
        },
      }
    },
    resolveApproval: async () => ({ ok: true, via: 'automatic_input' }),
  }
}

export function createFakeHerdrSleepService(opts: {
  client: ProjectRuntimeHerdrHost['client']
  terminals: Map<string, HerdrTerminal>
  agentDir: string
  home: string
  setSleeping: (next: Record<string, HerdrSleepState>) => void
  emitSnapshot: () => void
}): HerdrSleepService {
  const { client, terminals, agentDir, home, setSleeping, emitSnapshot } = opts
  return new HerdrSleepService({
    client: {
      getSnapshot: () => client.getSnapshot(),
      get: (a: string) => client.get(a),
      kill: async (a: string) => {
        await client.kill!(a)
      },
      rm: async (a: string) => {
        await client.rm!(a)
      },
      run: (input: HerdrRunInput) => client.run(input),
      label: (a: string, l: Record<string, string>) => client.label(a, l),
      keys: async (addr: string) => {
        const cur = terminals.get(addr)
        if (cur) {
          terminals.set(addr, {
            ...cur,
            state: 'finished',
            exit_code: 0,
            finished_ms: Date.now(),
          })
          emitSnapshot()
        }
        return { ok: true }
      },
      readScreen: async () => ({ text: '', lines: 40, cols: 120 }),
      attach: async () => ({
        automaticInput: true,
        write() {},
        resize() {},
        async close() {},
      }),
      setSleeping: (next: Readonly<Record<string, HerdrSleepState>>) =>
        setSleeping({ ...next }),
      setPtyHeadroom() {},
    } as never,
    launchTerminal: (input) => client.run(input),
    stateDir: join(agentDir, 'sleep-state'),
    homeDir: home,
    sweepIntervalMs: 0,
    pollMs: 5,
    quitGraceMs: 50,
    psRunner: async () => '',
  })
}

export class FakeClock {
  nowMs: number
  private nextId = 1
  private readonly queue = new Map<number, { fireAt: number; fn: () => void }>()
  constructor(startMs = 1_700_000_000_000) {
    this.nowMs = startMs
  }
  readonly now = (): number => this.nowMs
  readonly timers: WakeTimerDriver = {
    setTimeout: (fn, delayMs) => {
      const id = this.nextId++
      this.queue.set(id, { fireAt: this.nowMs + Math.max(0, delayMs), fn })
      return id as unknown as WakeTimerHandle
    },
    clearTimeout: (handle) => {
      this.queue.delete(handle as unknown as number)
    },
  }
  activeCount = () => this.queue.size
  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms
    for (;;) {
      let earliestId: number | null = null
      let earliestAt = Number.POSITIVE_INFINITY
      for (const [id, item] of this.queue) {
        if (item.fireAt <= target && item.fireAt < earliestAt) {
          earliestAt = item.fireAt
          earliestId = id
        }
      }
      if (earliestId === null) break
      const item = this.queue.get(earliestId)!
      this.queue.delete(earliestId)
      this.nowMs = item.fireAt
      item.fn()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    this.nowMs = target
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }
}

export function runBunWorker(
  scriptPath: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: DESKTOP_ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (cb: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cb()
    }
    const timer = setTimeout(
      () =>
        finish(() => {
          child.kill('SIGKILL')
          rejectPromise(
            new Error(`Worker timed out after ${timeoutMs}ms: ${stderr}`),
          )
        }),
      timeoutMs,
    )
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8')
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8')
    })
    child.on('error', (error) => finish(() => rejectPromise(error)))
    child.on('close', (code) =>
      finish(() => resolvePromise({ code: code ?? 1, stdout, stderr })),
    )
  })
}

export function registerProjectsUiAfterEach(extra?: () => void): void {
  const origWindow = (globalThis as { window?: unknown }).window
  afterEach(() => {
    resetProjectsStoreForTest()
    extra?.()
    applyLocalePreference('en', undefined, false)
    const g = globalThis as { window?: unknown }
    if (origWindow === undefined) delete g.window
    else g.window = origWindow
  })
}

export function installMockProjectsBridge(
  bridge: Partial<ProjectsBridge>,
  extraVela?: Record<string, unknown>,
): void {
  ;(globalThis as { window?: unknown }).window = {
    vela: { projects: bridge as unknown as ProjectsBridge, ...extraVela },
  }
}

export const makeEmptyProjectDetail = (
  project: ProjectRecord,
  overrides: Record<string, unknown> = {},
) => ({
  project,
  instructions: '',
  threads: [],
  pendingProposals: [],
  pendingP2PApprovals: [],
  p2pGrants: [],
  ...overrides,
})

export function createProjectsTestScope(opts?: {
  realpath?: boolean
  aggregateLabel?: string
}) {
  const dirs = createTempDirTracker()
  const cleanups = createCleanupStack()
  const callbacks: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    const errors: unknown[] = []
    const run = async (fn: () => Promise<void> | void) => {
      if (!opts?.aggregateLabel) return void (await fn())
      try {
        await fn()
      } catch (e) {
        errors.push(e)
      }
    }
    for (const fn of callbacks.splice(0).reverse()) await run(fn)
    await run(() => cleanups.flush())
    await run(() => dirs.cleanup())
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1)
      throw new AggregateError(errors, opts!.aggregateLabel)
  })
  return {
    dirs,
    cleanups,
    callbacks,
    makeTempDir: (prefix: string) =>
      dirs.makeTempDir(prefix, opts?.realpath ? { realpath: true } : undefined),
    track: (fn: () => Promise<void> | void) => cleanups.track(fn),
  }
}
