/**
 * Shared fake `ProjectRuntimeHerdrHost` and `ProjectHerdrClient` harness plus
 * JSON-RPC MCP helper for `apps/desktop/test/projects/*.test.ts`.
 */

import { HcReplyError } from '../../src/main/herdr/transport.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import type { ProjectHerdrClient } from '../../src/main/projects/launcher.ts'
import type { ProjectRuntimeHerdrHost } from '../../src/main/projects/runtime.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrExecOptions,
  HerdrExecResult,
  HerdrReadResult,
  HerdrRunInput,
  HerdrSendOptions,
  HerdrSendResult,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTerminalStatus,
} from '../../src/shared/herdr.ts'
import { defaultReadyScreenForEngine } from '../herdr-fake-core.ts'
import { makeHerdrExecResult, makeSnapshot, makeTerminal } from './fixtures.ts'

export interface FakeProjectHerdrHostOptions {
  socketPath?: string
  addressPrefix?: string
  pidBase?: number
  defaultEngine?: string | null
  initialStatus?: HerdrTerminalStatus | null
  createdMs?: (seq: number) => number
  emitOnMutate?: boolean
  worktreeService?: GitWorktreeService
  withApproval?: boolean
  isMainWindowFocused?: () => boolean
  hostOverrides?: Partial<ProjectRuntimeHerdrHost>
  onRun?: (
    input: HerdrRunInput,
    term: HerdrTerminal,
  ) => HerdrTerminal | undefined | Promise<HerdrTerminal | undefined>
  onSend?: (
    terminal: string,
    text: string,
    current: HerdrTerminal | undefined,
    opts?: HerdrSendOptions,
  ) => HerdrSendResult | undefined | Promise<HerdrSendResult | undefined>
  onReadScreen?: (
    terminal: string,
    current: HerdrTerminal | undefined,
    opts?: { styled?: boolean },
  ) => HerdrReadResult | Promise<HerdrReadResult>
  onMachineExec?: (
    opts: HerdrExecOptions,
  ) => HerdrExecResult | Promise<HerdrExecResult>
}

export interface FakeProjectHerdrHost {
  readonly host: ProjectRuntimeHerdrHost
  readonly client: ProjectHerdrClient
  readonly worktreeService: GitWorktreeService
  readonly terminals: Map<string, HerdrTerminal>
  readonly sent: Array<{ terminal: string; text: string }>
  readonly runInputs: HerdrRunInput[]
  readonly runInputsByAddr: Map<string, HerdrRunInput>
  readonly runEnvs: Array<{ address: string; env: Record<string, string> }>
  getSnapshot(): HerdrSnapshot
  emitSnapshot(): void
  setSleeping(next: Record<string, HerdrSleepState>): void
  setApproval(snap: HerdrApprovalSnapshot | null): void
  setSendFailure(err: Error | null): void
  setNextSendFailure(err: Error | null): void
  setNextKillFailure(err: Error | null): void
  setDisableSend(disabled: boolean): void
  setTransientUnavailableCount(count: number): void
  setLabelFailureHook(
    hook:
      | ((address: string, labels: Record<string, string>) => Error | null)
      | null,
  ): void
  dispose(): void
}

/**
 * Builds an in-memory `ProjectRuntimeHerdrHost` + `ProjectHerdrClient` backed
 * by a `Map<string, HerdrTerminal>` and snapshot emitter.
 */
export function createFakeProjectHerdrHost(
  home: string,
  opts: FakeProjectHerdrHostOptions = {},
): FakeProjectHerdrHost {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(snap: HerdrSnapshot) => void>()
  const sent: Array<{ terminal: string; text: string }> = []
  const runInputs: HerdrRunInput[] = []
  const runInputsByAddr = new Map<string, HerdrRunInput>()
  const runEnvs: Array<{ address: string; env: Record<string, string> }> = []
  const worktreeService =
    opts.worktreeService ?? new GitWorktreeService({ home })
  const ownsWorktreeService = !opts.worktreeService
  const addressPrefix = opts.addressPrefix ?? 't'
  const pidBase = opts.pidBase ?? 9200
  const emitOnMutate = opts.emitOnMutate ?? true

  let sleepingMap: Record<string, HerdrSleepState> = {}
  let activeApproval: HerdrApprovalSnapshot | null = null
  let sendFailure: Error | null = null
  let nextSendFailure: Error | null = null
  let nextKillFailure: Error | null = null
  let disableSend = false
  let transientUnavailableLeft = 0
  let labelFailureHook:
    | ((address: string, labels: Record<string, string>) => Error | null)
    | null = null

  const getSnapshot = (): HerdrSnapshot =>
    makeSnapshot([...terminals.values()], {
      socketPath: opts.socketPath ?? '/tmp/projects-fake-hc.sock',
      version: '0.1.23',
      features: [],
      ...(Object.keys(sleepingMap).length > 0 ? { sleeping: sleepingMap } : {}),
    })

  const emitSnapshot = () => {
    const snap = getSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const rawClient: ProjectHerdrClient = {
    getSnapshot,
    async run(input: HerdrRunInput): Promise<HerdrTerminal> {
      const n = seq++
      const address = `${addressPrefix}${n}`
      const defaultEngine =
        opts.defaultEngine !== undefined ? opts.defaultEngine : 'claude'
      let term = makeTerminal({
        address,
        machine: input.on ?? null,
        engine: input.argv?.[0] ?? defaultEngine,
        name: input.name ?? null,
        title: input.name ?? '',
        labels: { ...(input.labels ?? {}) },
        argv: [...(input.argv ?? [])],
        cwd: input.cwd ?? '',
        state: 'live',
        created_ms: opts.createdMs ? opts.createdMs(n) : Date.now(),
        finished_ms: null,
        pid: pidBase + n,
        parent: null,
        cols: 120,
        rows: 40,
        keep: input.keep === true,
        turn: 0,
        reported: false,
        status:
          opts.initialStatus !== undefined
            ? opts.initialStatus
            : { state: 'done' },
        status_ms: Date.now(),
        identity: '',
      })
      if (opts.onRun) {
        const replaced = await opts.onRun(input, term)
        if (replaced) term = replaced
      }
      terminals.set(address, term)
      runInputs.push(input)
      runInputsByAddr.set(address, input)
      runEnvs.push({ address, env: { ...(input.env ?? {}) } })
      if (emitOnMutate) emitSnapshot()
      return term
    },
    async get(address: string): Promise<HerdrTerminal> {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      return found
    },
    async label(
      address: string,
      labels: Record<string, string>,
    ): Promise<HerdrTerminal> {
      const injected = labelFailureHook?.(address, labels)
      if (injected) throw injected
      const existing = terminals.get(address)
      if (!existing) throw new Error(`Terminal not found: ${address}`)
      const nextLabels = { ...existing.labels }
      for (const [key, value] of Object.entries(labels)) {
        if (value === '') delete nextLabels[key]
        else nextLabels[key] = value
      }
      const updated = { ...existing, labels: nextLabels }
      terminals.set(address, updated)
      if (emitOnMutate) emitSnapshot()
      return updated
    },
    async send(
      terminal: string,
      text: string,
      sendOpts?: HerdrSendOptions,
    ): Promise<HerdrSendResult> {
      if (transientUnavailableLeft > 0) {
        transientUnavailableLeft--
        throw new HcReplyError(
          'unavailable',
          `${terminal} is still starting: its output has not settled`,
          'nothing was typed; retry',
        )
      }
      if (nextSendFailure) {
        const err = nextSendFailure
        nextSendFailure = null
        throw err
      }
      if (sendFailure) throw sendFailure
      const current = terminals.get(terminal)
      sent.push({ terminal, text })
      if (opts.onSend) {
        const custom = await opts.onSend(terminal, text, current, sendOpts)
        if (custom) return custom
      }
      return { turn: 1, started: true, status: 'working' }
    },
    async readScreen(
      terminal: string,
      readOpts?: { styled?: boolean },
    ): Promise<HerdrReadResult> {
      const term = terminals.get(terminal)
      if (opts.onReadScreen) {
        return opts.onReadScreen(terminal, term, readOpts)
      }
      return {
        text: defaultReadyScreenForEngine(
          term?.argv?.[0] ?? term?.engine,
          `screen:${terminal}`,
        ),
        complete: true,
        how: 'screen',
        why: null,
      }
    },
    async kill(address: string): Promise<HerdrTerminal> {
      if (nextKillFailure) {
        const err = nextKillFailure
        nextKillFailure = null
        throw err
      }
      const existing = terminals.get(address)
      if (!existing) throw new Error(`Terminal not found: ${address}`)
      const finished: HerdrTerminal = {
        ...existing,
        state: 'finished',
        exit_code: 0,
      }
      terminals.set(address, finished)
      if (emitOnMutate) emitSnapshot()
      return finished
    },
    async rm(address: string): Promise<void> {
      terminals.delete(address)
      if (emitOnMutate) emitSnapshot()
    },
    ...(opts.onMachineExec
      ? {
          machineExec: (execOpts: HerdrExecOptions) =>
            opts.onMachineExec!(execOpts),
        }
      : {
          machineExec: async () => makeHerdrExecResult(),
        }),
  }

  const client: ProjectHerdrClient = new Proxy(rawClient, {
    get(target, prop, receiver) {
      if (prop === 'send' && disableSend) return undefined
      return Reflect.get(target, prop, receiver)
    },
  })

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    client,
    ...(opts.isMainWindowFocused
      ? { isMainWindowFocused: opts.isMainWindowFocused }
      : {}),
    ...(opts.withApproval
      ? {
          approval: {
            async getApproval(address: string) {
              if (activeApproval && activeApproval.address === address) {
                return activeApproval
              }
              return null
            },
            async resolveApproval(input) {
              if (
                !activeApproval ||
                activeApproval.address !== input.terminal
              ) {
                return {
                  ok: false,
                  stale: true,
                  reason: 'no_pending_approval',
                }
              }
              return { ok: true, via: 'keys' }
            },
          },
        }
      : {}),
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
    ...opts.hostOverrides,
  }

  return {
    host,
    client,
    worktreeService,
    terminals,
    sent,
    runInputs,
    runInputsByAddr,
    runEnvs,
    getSnapshot,
    emitSnapshot,
    setSleeping(next) {
      sleepingMap = next
      emitSnapshot()
    },
    setApproval(snap) {
      activeApproval = snap
    },
    setSendFailure(err) {
      sendFailure = err
    },
    setNextSendFailure(err) {
      nextSendFailure = err
    },
    setNextKillFailure(err) {
      nextKillFailure = err
    },
    setDisableSend(disabled) {
      disableSend = disabled
    },
    setTransientUnavailableCount(count) {
      transientUnavailableLeft = count
    },
    setLabelFailureHook(hook) {
      labelFailureHook = hook
    },
    dispose() {
      if (ownsWorktreeService) worktreeService.dispose()
    },
  }
}

export interface ProjectMcpJsonResponse {
  result?: {
    content?: Array<{ type: string; text: string }>
    isError?: boolean
    _meta?: { terminateTurn?: boolean }
    tools?: Array<{ name: string }>
    serverInfo?: { name: string }
  }
  error?: { code: number; message: string }
}

/** Sends a JSON-RPC 2.0 request to the Projects MCP HTTP endpoint. */
export async function callProjectMcp(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
  id = 1,
): Promise<{ status: number; json: ProjectMcpJsonResponse }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const json = (await res.json()) as ProjectMcpJsonResponse
  return { status: res.status, json }
}
