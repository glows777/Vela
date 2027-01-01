/**
 * Main-process Herdr abnormal bare-shell disconnect detector & one-click
 * safe session reconnector (`HerdrDisconnectedService`).
 *
 * Observes `HerdrSnapshot` updates for live shell-hosted terminals that
 * previously ran an agent (or carry agent labels/session identity), probes
 * their screen tail via `parseScreenDisconnected` (with bounded retries for
 * transient `readScreen` errors and delayed `zsh` prompt rendering), surfaces
 * structured `snapshot.disconnected[address]`, and executes argv-safe in-place
 * or clean relaunch recovery via `reconnectDisconnected(address)`.
 */

import { homedir } from 'node:os'
import type {
  HerdrDisconnectedInfo,
  HerdrReconnectDisconnectedResult,
  HerdrResumeTerminalResult,
  HerdrRunInput,
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import { buildResumedEngineArgv } from '../../shared/herdr-ops.ts'
import type { HerdrOverlayPatch } from './client-snapshot.ts'
import {
  buildRememberedDisconnectedAgent,
  canResumeDisconnectedInPlace,
  type DisconnectedReconnectClient,
  executeDisconnectedInPlaceResume,
  executeDisconnectedRelaunch,
  type RememberedDisconnectedAgent,
  resolveDisconnectedReconnectTarget,
} from './disconnected-reconnect.ts'
import {
  computeDisconnectedProbeSignature,
  detectRunningAgentEngine,
  extractDisconnectedBindingRef,
  formatCanonicalResumeCommand,
  hasAgentProvenanceLabel,
  isBareShellScreen,
  isShellForegroundTerminal,
  isValidDisconnectedSessionId,
  parseScreenDisconnected,
} from './pane-disconnected.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  formatVelaSessionLabel,
  resolveTerminalSessionIdentity,
} from './session-identity.ts'
import { isRestingTerminal } from './shell-rest.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
  resolveTerminalSnapshotOrGet,
  validateSafeLocalPiPath,
} from './terminal-lifecycle/index.ts'
import type { ManagedTrustPolicy } from './worktree-trust.ts'

const DEFAULT_RECONNECT_TIMEOUT_MS = 12_000
const DEFAULT_POLL_MS = 150
const DEFAULT_PROBE_RETRY_DELAYS_MS: readonly number[] = [250, 750]

type HerdrDisconnectedClient = DisconnectedReconnectClient & {
  setOverlays?: (patch: HerdrOverlayPatch) => void
  setDisconnected?: (
    next: Readonly<Record<string, HerdrDisconnectedInfo>>,
  ) => void
}

export type HerdrDisconnectedServiceOptions = {
  client: HerdrDisconnectedClient
  lifecycle?: Pick<
    ManagedTerminalLifecycle,
    'replace' | 'wake' | 'isSleepingOrBusy'
  > &
    Partial<Pick<ManagedTerminalLifecycle, 'replaceFacetMap' | 'getPhase'>>
  launchTerminal?: (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ) => Promise<HerdrTerminal>
  resumeFinishedTerminal?: (
    address: string,
  ) => Promise<HerdrResumeTerminalResult>
  wakeSleepingTerminal?: (address: string) => Promise<HerdrWakeTerminalResult>
  isSleepingOrBusy?: (address: string) => boolean
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  getCachedBinding?: (address: string) => SessionBinding | null
  getSettings?: () => Pick<
    HerdrSettings,
    'bypassPermissionsByDefault' | 'injectHostContext'
  >
  onRelaunched?: (oldAddress: string, newAddress: string) => void
  onProbeError?: (address: string, error: unknown) => void
  homeDir?: string
  platform?: NodeJS.Platform
  reconnectTimeoutMs?: number
  pollMs?: number
  probeRetryDelaysMs?: readonly number[]
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  psRunner?: () => Promise<string>
}

export type HerdrDisconnectedServiceLike = Pick<
  HerdrDisconnectedService,
  'reconnectDisconnected' | 'forgetTerminal' | 'isDisconnected'
>

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export class HerdrDisconnectedService {
  private readonly opts: HerdrDisconnectedServiceOptions
  private readonly now: () => number
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly homeDir: string
  private readonly platform: NodeJS.Platform
  private readonly pollMs: number
  private readonly reconnectTimeoutMs: number
  private readonly probeRetryDelaysMs: readonly number[]

  private readonly lastKnownAgent = new Map<
    string,
    RememberedDisconnectedAgent
  >()
  private readonly items = new Map<string, HerdrDisconnectedInfo>()
  private readonly probedSig = new Map<string, string>()
  private readonly pendingProbeSig = new Map<string, string>()
  private readonly retryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >()
  private readonly relaunchedSuppressed = new Set<string>()
  private readonly reconnectedGraceUntil = new Map<string, number>()
  private readonly inFlightProbes = new Map<string, Promise<void>>()
  private readonly inFlightReconnects = new Map<
    string,
    Promise<HerdrReconnectDisconnectedResult>
  >()

  private publishing = false
  private disposed = false

  constructor(options: HerdrDisconnectedServiceOptions) {
    this.opts = options
    this.now = options.now ?? (() => Date.now())
    this.sleepFn = options.sleep ?? defaultSleep
    this.homeDir = options.homeDir ?? homedir()
    this.platform = options.platform ?? process.platform
    this.pollMs = Math.max(10, options.pollMs ?? DEFAULT_POLL_MS)
    this.reconnectTimeoutMs = Math.max(
      200,
      options.reconnectTimeoutMs ?? DEFAULT_RECONNECT_TIMEOUT_MS,
    )
    this.probeRetryDelaysMs =
      options.probeRetryDelaysMs ?? DEFAULT_PROBE_RETRY_DELAYS_MS
  }

  getSnapshot(): Record<string, HerdrDisconnectedInfo> {
    const out: Record<string, HerdrDisconnectedInfo> = {}
    for (const [addr, info] of this.items) out[addr] = info
    return out
  }

  isDisconnected(address: string): boolean {
    return this.items.has(address)
  }

  /** Awaits any currently running background screen probe for `address`. */
  async flushProbe(address: string): Promise<void> {
    const pending = this.inFlightProbes.get(address)
    if (pending) await pending.catch(() => {})
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.publishing) return
    if (snapshot.connection !== 'connected') {
      if (this.items.size > 0) {
        this.items.clear()
        this.publish()
      }
      this.clearAllRetryTimers()
      this.probedSig.clear()
      return
    }

    const liveAddresses = new Set<string>()
    let changed = false

    for (const terminal of snapshot.terminals) {
      const addr = terminal.address
      if (terminal.state !== 'live') {
        if (this.items.delete(addr)) changed = true
        this.clearProbeRetry(addr)
        this.probedSig.delete(addr)
        this.relaunchedSuppressed.delete(addr)
        continue
      }
      liveAddresses.add(addr)

      // Intentionally sleeping / resting terminals are NEVER disconnected.
      if (
        snapshot.sleeping?.[addr] ||
        this.isTerminalSleepingOrBusy(addr) ||
        isRestingTerminal(terminal)
      ) {
        if (this.items.delete(addr)) changed = true
        this.clearProbeRetry(addr)
        this.probedSig.delete(addr)
        continue
      }

      const runningAgent = detectRunningAgentEngine(terminal)
      if (runningAgent) {
        this.reconnectedGraceUntil.delete(addr)
        this.relaunchedSuppressed.delete(addr)
        this.clearProbeRetry(addr)
        this.lastKnownAgent.set(
          addr,
          buildRememberedDisconnectedAgent({
            terminal,
            runningAgent,
            staticIdentity: resolveTerminalSessionIdentity({
              terminal,
              cachedBinding: this.opts.getCachedBinding?.(addr),
            }),
            prev: this.lastKnownAgent.get(addr),
            nowMs: this.now(),
          }),
        )
        if (this.items.delete(addr)) changed = true
        this.probedSig.delete(addr)
        continue
      }

      if (!isShellForegroundTerminal(terminal)) {
        if (terminal.foreground !== null) {
          this.reconnectedGraceUntil.delete(addr)
          this.clearProbeRetry(addr)
          if (this.items.delete(addr)) {
            changed = true
            this.probedSig.delete(addr)
          }
        }
        continue
      }
      if (
        this.items.has(addr) ||
        this.inFlightReconnects.has(addr) ||
        this.relaunchedSuppressed.has(addr)
      ) {
        continue
      }
      const graceUntil = this.reconnectedGraceUntil.get(addr) ?? 0
      if (graceUntil > this.now()) continue

      const remembered = this.lastKnownAgent.get(addr)
      const staticIdentity = resolveTerminalSessionIdentity({
        terminal,
        cachedBinding: this.opts.getCachedBinding?.(addr),
      })
      const hasAgentLabel = hasAgentProvenanceLabel(terminal.labels)
      const wasReported = terminal.reported === true

      // Plain user shells with zero agent provenance are never probed.
      if (!remembered && !staticIdentity && !hasAgentLabel && !wasReported) {
        continue
      }

      const sig = computeDisconnectedProbeSignature(
        terminal,
        remembered?.seenAtMs,
      )
      if (this.probedSig.get(addr) === sig) continue
      if (this.pendingProbeSig.get(addr) === sig) continue
      if (this.inFlightProbes.has(addr)) continue
      this.clearProbeRetry(addr)

      const bannerOnly = !remembered && !staticIdentity && !hasAgentLabel
      this.scheduleProbe(
        terminal,
        remembered,
        staticIdentity,
        bannerOnly,
        sig,
        0,
      )
    }

    for (const addr of [...this.items.keys()]) {
      if (!liveAddresses.has(addr)) {
        this.items.delete(addr)
        changed = true
      }
    }
    for (const addr of [...this.lastKnownAgent.keys()]) {
      if (!liveAddresses.has(addr)) {
        this.lastKnownAgent.delete(addr)
        this.probedSig.delete(addr)
        this.reconnectedGraceUntil.delete(addr)
        this.clearProbeRetry(addr)
      }
    }
    for (const addr of [...this.relaunchedSuppressed]) {
      if (!liveAddresses.has(addr)) this.relaunchedSuppressed.delete(addr)
    }
    for (const addr of [...this.retryTimers.keys()]) {
      if (!liveAddresses.has(addr)) this.clearProbeRetry(addr)
    }

    if (changed) this.publish()
  }

  /**
   * Safely reconnects a disconnected agent terminal by validating `(agent, sessionId)`
   * strictly and resuming either in-place on the live bare POSIX shell or via a clean
   * argv-safe relaunch tab. Never executes raw screen text through shell eval.
   */
  async reconnectDisconnected(
    address: string,
  ): Promise<HerdrReconnectDisconnectedResult> {
    if (this.disposed) return { reconnected: false, reason: 'disposed' }
    const existing = this.inFlightReconnects.get(address)
    if (existing) return existing

    this.clearProbeRetry(address)
    const task = this.runReconnect(address)
    this.inFlightReconnects.set(address, task)
    try {
      return await task
    } finally {
      if (this.inFlightReconnects.get(address) === task) {
        this.inFlightReconnects.delete(address)
      }
    }
  }

  forgetTerminal(address: string): void {
    this.clearAddressTracking(address, true)
    if (this.items.delete(address)) this.publish()
  }

  onTerminalMigrated(oldAddress: string, newAddress: string): void {
    if (this.disposed || oldAddress === newAddress) return
    this.clearAddressTracking(oldAddress, false)
    this.relaunchedSuppressed.add(oldAddress)
    if (this.items.delete(oldAddress)) this.publish()
  }

  private clearAddressTracking(
    address: string,
    clearSuppressed: boolean,
  ): void {
    this.lastKnownAgent.delete(address)
    this.probedSig.delete(address)
    if (clearSuppressed) this.relaunchedSuppressed.delete(address)
    this.reconnectedGraceUntil.delete(address)
    this.clearProbeRetry(address)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearAllRetryTimers()
    this.items.clear()
    this.lastKnownAgent.clear()
    this.probedSig.clear()
    this.relaunchedSuppressed.clear()
    this.reconnectedGraceUntil.clear()
    this.inFlightProbes.clear()
    this.inFlightReconnects.clear()
  }

  private clearProbeRetry(address: string): void {
    const timer = this.retryTimers.get(address)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.retryTimers.delete(address)
    }
    this.pendingProbeSig.delete(address)
  }

  private clearAllRetryTimers(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.pendingProbeSig.clear()
  }

  private scheduleRetryProbe(
    address: string,
    sig: string,
    nextAttempt: number,
  ): void {
    if (this.disposed || nextAttempt > this.probeRetryDelaysMs.length) return
    const delayMs = this.probeRetryDelaysMs[nextAttempt - 1]
    if (delayMs === undefined) return
    this.clearProbeRetry(address)
    this.pendingProbeSig.set(address, sig)
    const timer = setTimeout(
      () => {
        this.retryTimers.delete(address)
        if (this.disposed || this.pendingProbeSig.get(address) !== sig) return
        const snap = this.opts.client.getSnapshot()
        if (
          snap.connection !== 'connected' ||
          snap.sleeping?.[address] ||
          this.isTerminalSleepingOrBusy(address) ||
          this.items.has(address) ||
          this.inFlightReconnects.has(address) ||
          this.relaunchedSuppressed.has(address)
        ) {
          this.pendingProbeSig.delete(address)
          return
        }
        const latest = snap.terminals.find((t) => t.address === address)
        if (
          latest?.state !== 'live' ||
          isRestingTerminal(latest) ||
          !isShellForegroundTerminal(latest)
        ) {
          this.pendingProbeSig.delete(address)
          return
        }
        const remembered = this.lastKnownAgent.get(address)
        const staticIdentity = resolveTerminalSessionIdentity({
          terminal: latest,
          cachedBinding: this.opts.getCachedBinding?.(address),
        })
        const hasAgentLabel = hasAgentProvenanceLabel(latest.labels)
        const latestSig = computeDisconnectedProbeSignature(
          latest,
          remembered?.seenAtMs,
        )
        if (this.probedSig.get(address) === latestSig) {
          this.pendingProbeSig.delete(address)
          return
        }
        const bannerOnly = !remembered && !staticIdentity && !hasAgentLabel
        this.scheduleProbe(
          latest,
          remembered,
          staticIdentity,
          bannerOnly,
          latestSig,
          nextAttempt,
        )
      },
      Math.max(1, delayMs),
    )
    timer.unref?.()
    this.retryTimers.set(address, timer)
  }

  private scheduleProbe(
    terminal: HerdrTerminal,
    remembered: RememberedDisconnectedAgent | undefined,
    staticIdentity: ReturnType<typeof resolveTerminalSessionIdentity>,
    bannerOnly: boolean,
    sig: string,
    attempt: number,
  ): void {
    const addr = terminal.address
    if (this.inFlightProbes.has(addr)) return
    this.pendingProbeSig.set(addr, sig)
    const task = this.probeTerminal(
      terminal,
      remembered,
      staticIdentity,
      bannerOnly,
      sig,
      attempt,
    ).finally(() => {
      if (this.inFlightProbes.get(addr) === task) {
        this.inFlightProbes.delete(addr)
      }
      if (
        !this.retryTimers.has(addr) &&
        this.pendingProbeSig.get(addr) === sig
      ) {
        this.pendingProbeSig.delete(addr)
      }
    })
    this.inFlightProbes.set(addr, task)
  }

  private async probeTerminal(
    terminal: HerdrTerminal,
    remembered: RememberedDisconnectedAgent | undefined,
    staticIdentity: ReturnType<typeof resolveTerminalSessionIdentity>,
    bannerOnly: boolean,
    sig: string,
    attempt: number,
  ): Promise<void> {
    const addr = terminal.address
    if (
      this.disposed ||
      this.isTerminalSleepingOrBusy(addr) ||
      this.inFlightReconnects.has(addr) ||
      this.relaunchedSuppressed.has(addr) ||
      (this.reconnectedGraceUntil.get(addr) ?? 0) > this.now()
    ) {
      return
    }

    let screenText: string
    try {
      const res = await this.opts.client.readScreen(addr)
      screenText = res?.text ?? ''
    } catch (cause) {
      if (this.disposed) return
      if (attempt < this.probeRetryDelaysMs.length) {
        this.scheduleRetryProbe(addr, sig, attempt + 1)
        return
      }
      if (this.opts.onProbeError) {
        this.opts.onProbeError(addr, cause)
      } else {
        console.warn(
          `[herdr:disconnected] readScreen failed for ${addr} after ${attempt + 1} attempts:`,
          cause,
        )
      }
      this.probedSig.set(addr, sig)
      return
    }
    if (
      this.disposed ||
      this.inFlightReconnects.has(addr) ||
      this.relaunchedSuppressed.has(addr) ||
      (this.reconnectedGraceUntil.get(addr) ?? 0) > this.now()
    ) {
      return
    }

    const snapshot = this.opts.client.getSnapshot()
    if (
      snapshot.connection !== 'connected' ||
      snapshot.sleeping?.[addr] ||
      this.isTerminalSleepingOrBusy(addr)
    ) {
      return
    }
    const latest = snapshot.terminals.find((t) => t.address === addr)
    if (
      latest?.state !== 'live' ||
      isRestingTerminal(latest) ||
      !isShellForegroundTerminal(latest)
    ) {
      return
    }

    const effectiveRemembered = this.lastKnownAgent.get(addr) ?? remembered
    const effectiveSig = computeDisconnectedProbeSignature(
      latest,
      effectiveRemembered?.seenAtMs,
    )

    if (!screenText || !isBareShellScreen(screenText)) {
      if (attempt < this.probeRetryDelaysMs.length) {
        this.scheduleRetryProbe(addr, effectiveSig, attempt + 1)
        return
      }
      this.probedSig.set(addr, effectiveSig)
      return
    }

    const cachedRef = extractDisconnectedBindingRef(
      this.opts.getCachedBinding?.(addr),
    )
    const effectiveStaticIdentity =
      resolveTerminalSessionIdentity({
        terminal: latest,
        cachedBinding: this.opts.getCachedBinding?.(addr),
      }) ?? staticIdentity
    const priorAgent =
      effectiveRemembered?.agent ??
      effectiveStaticIdentity?.engine ??
      cachedRef?.agent ??
      null
    const priorSessionId =
      effectiveStaticIdentity?.sessionId ??
      cachedRef?.sessionId ??
      effectiveRemembered?.sessionId ??
      null
    const unexpectedExit =
      effectiveRemembered !== undefined &&
      (effectiveRemembered.lastStatusState === 'working' ||
        effectiveRemembered.lastStatusState === 'blocked')

    const parsed = parseScreenDisconnected(screenText, {
      priorAgent,
      priorSessionId,
      unexpectedExit,
      bannerOnly,
    })
    this.probedSig.set(addr, effectiveSig)
    if (!parsed) return

    // Re-enrich missing sessionId from prior validated identity if engine matches.
    let sessionId = parsed.sessionId
    let command = parsed.command
    if (
      !sessionId &&
      priorSessionId &&
      priorAgent === parsed.agent &&
      isValidDisconnectedSessionId(parsed.agent, priorSessionId)
    ) {
      sessionId = priorSessionId
      command = formatCanonicalResumeCommand(parsed.agent, priorSessionId)
    }

    const info: HerdrDisconnectedInfo = {
      agent: parsed.agent,
      ...(sessionId ? { sessionId } : {}),
      ...(command ? { command } : {}),
      reason: parsed.reason,
      detectedAtMs: this.now(),
    }
    this.items.set(addr, info)
    this.publish()
  }

  private isTerminalSleepingOrBusy(address: string): boolean {
    return Boolean(
      this.opts.lifecycle?.isSleepingOrBusy(address) ||
        this.opts.isSleepingOrBusy?.(address),
    )
  }

  private async runReconnect(
    address: string,
  ): Promise<HerdrReconnectDisconnectedResult> {
    const snapshot = this.opts.client.getSnapshot()
    const current = await resolveTerminalSnapshotOrGet(
      this.opts.client,
      address,
      { preferLiveGet: true, snapshot },
    )
    if (!current) return { reconnected: false, reason: 'not_found' }

    if (
      snapshot.sleeping?.[address] ||
      this.isTerminalSleepingOrBusy(address)
    ) {
      const wakeTerminal =
        this.opts.wakeSleepingTerminal ??
        (this.opts.lifecycle
          ? (addr: string) => this.opts.lifecycle!.wake(addr)
          : undefined)
      if (wakeTerminal) {
        const woken = await wakeTerminal(address)
        if (woken.woken) {
          this.clearEntry(address)
          return {
            reconnected: true,
            terminal: woken.terminal,
            mode: woken.terminal.address === address ? 'in-place' : 'relaunch',
          }
        }
        return { reconnected: false, reason: woken.reason }
      }
      return { reconnected: false, reason: 'sleeping' }
    }

    if (current.state !== 'live') {
      if (this.opts.resumeFinishedTerminal) {
        const res = await this.opts.resumeFinishedTerminal(address)
        if (res.resumed) {
          this.clearEntry(address)
          return {
            reconnected: true,
            terminal: res.terminal,
            mode: res.reused ? 'reused' : 'relaunch',
          }
        }
        return { reconnected: false, reason: res.reason }
      }
      return { reconnected: false, reason: 'not_live' }
    }

    if (!isShellForegroundTerminal(current)) {
      this.clearEntry(address)
      return { reconnected: true, terminal: current, mode: 'reused' }
    }

    const target = await resolveDisconnectedReconnectTarget({
      address,
      terminal: current,
      remembered: this.lastKnownAgent.get(address),
      detected: this.items.get(address),
      client: this.opts.client,
      resolveActiveBinding: this.opts.resolveActiveBinding,
      getCachedBinding: this.opts.getCachedBinding,
      now: this.now,
    })
    if (!target.ok) return { reconnected: false, reason: target.reason }

    const { engine, sessionId, piPath, allowedFlags, sourceArgv } = target
    const safePiPath =
      engine === 'pi' && current.machine === null
        ? validateSafeLocalPiPath(piPath, this.homeDir)
        : undefined
    const resumeArgv = buildResumedEngineArgv(
      engine,
      sessionId,
      allowedFlags,
      safePiPath,
    )

    const desiredLabel = formatVelaSessionLabel(engine, sessionId)
    if (current.labels['vela.session'] !== desiredLabel) {
      await this.opts.client
        .label?.(address, { 'vela.session': desiredLabel })
        .catch(() => {})
    }

    const canInPlace = await canResumeDisconnectedInPlace({
      address,
      terminal: current,
      resumeArgv,
      platform: this.platform,
      client: this.opts.client,
      psRunner: this.opts.psRunner,
    })
    if (canInPlace) {
      const result = await executeDisconnectedInPlaceResume({
        address,
        current,
        resumeArgv,
        reconnectTimeoutMs: this.reconnectTimeoutMs,
        pollMs: this.pollMs,
        isDisposed: () => this.disposed,
        sleepFn: this.sleepFn,
        client: this.opts.client,
      })
      if (result.reconnected) {
        this.lastKnownAgent.set(address, {
          agent: engine,
          argv: [...resumeArgv],
          sessionId,
          seenAtMs: this.now(),
        })
        this.reconnectedGraceUntil.set(address, this.now() + 2_500)
        this.clearEntry(address)
      }
      return result
    }

    const spawned = await executeDisconnectedRelaunch({
      address,
      terminal: current,
      snapshot: this.opts.client.getSnapshot(),
      engine,
      sessionId,
      resumeArgv,
      sourceArgv,
      safePiPath,
      settings: this.opts.getSettings?.(),
      lifecycle: this.opts.lifecycle,
      launchTerminal: this.opts.launchTerminal,
    })
    this.clearProbeRetry(address)
    if (spawned.address !== address) {
      this.lastKnownAgent.delete(address)
      this.relaunchedSuppressed.add(address)
    }
    this.clearEntry(address)
    if (!this.opts.lifecycle && spawned.address !== address) {
      this.opts.onRelaunched?.(address, spawned.address)
    }
    return { reconnected: true, terminal: spawned, mode: 'relaunch' }
  }

  private clearEntry(address: string): void {
    this.probedSig.delete(address)
    if (this.items.delete(address)) this.publish()
  }

  private publish(): void {
    if (this.disposed) return
    this.publishing = true
    try {
      publishTerminalFacet('disconnected', this.getSnapshot(), {
        lifecycle: this.opts.lifecycle,
        setOverlays: this.opts.client.setOverlays?.bind(this.opts.client),
        legacySetter: this.opts.client.setDisconnected?.bind(this.opts.client),
      })
    } finally {
      this.publishing = false
    }
  }
}
