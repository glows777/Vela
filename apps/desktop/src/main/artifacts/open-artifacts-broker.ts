/**
 * Lazy per-engine native Open Artifacts harness broker for local Herdr terminals
 * (`claude-code`, `codex`, `antigravity`, `pi`, and `vela` CLI) plus a bounded
 * live-wake deduplication ledger preventing duplicate Ask-pane `comment_summon`
 * deliveries.
 *
 * Security invariants:
 * - Secondary external-engine adapters NEVER set `caps.wake.resume: true` and
 *   strictly refuse any `wake` or `host.open` whose `(harness, session)` is not
 *   explicitly attached by Vela Desktop, so standalone terminals outside Vela
 *   are never hijacked.
 * - Secondary adapters never spawn the daemon (`autoStart: false`, no `runtime`)
 *   and close immediately once their last local terminal detaches.
 */

import {
  createHarness,
  type Harness,
  type OpenRequest,
  type WakeAnswer,
} from '@openartifactsai/harness-kit'
import {
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsExternalHarness,
  type OpenArtifactsNativeHarness,
  type OpenArtifactsRemoteRequest,
  type OpenArtifactsSessionCaller,
  type OpenArtifactsSessionMeta,
  type OpenArtifactsSessionStatus,
  parseOpenArtifactsSession,
} from '../../shared/open-artifacts.ts'
import {
  buildWakeRoute,
  detachSessionsWithTimeout,
  errorCodeOf,
  errorMessageOf,
  type HarnessWakeParams,
  normalizeWakeAnswer,
  type TrackedOpenArtifactsSession,
} from './open-artifacts-mappers.ts'
import { isOfflineOpenArtifactsErrorCode } from './open-artifacts-runtime.ts'
import {
  type OpenArtifactsWakeAnswer,
  type OpenArtifactsWakeRoute,
  validateWakeText,
} from './open-artifacts-security.ts'

const RECENT_WAKE_TTL_MS = 15_000
const RECENT_WAKE_MAX_ENTRIES = 64

type RecentWakeEntry = {
  artifact: string
  text: string
  expiresAt: number
}

/**
 * Bounded short-TTL ledger recording successful live `wake.deliver` deliveries
 * so a follow-up Ask-pane `comment_summon` for the same artifact + user text
 * is suppressed instead of double-sending into chat.
 */
export class RecentWakeLedger {
  private readonly entries: RecentWakeEntry[] = []

  record(artifactUrl: string, deliveredText: string, now = Date.now()): void {
    const artifact = artifactUrl.trim()
    const text = deliveredText.trim()
    if (!artifact || !text) return
    this.prune(now)
    this.entries.push({ artifact, text, expiresAt: now + RECENT_WAKE_TTL_MS })
    while (this.entries.length > RECENT_WAKE_MAX_ENTRIES) {
      this.entries.shift()
    }
  }

  consumeCommentSummon(
    artifactUrl: string | null | undefined,
    rawText: string,
    now = Date.now(),
  ): boolean {
    this.prune(now)
    const artifact = artifactUrl?.trim()
    const needle = rawText.trim()
    if (!artifact || !needle) return false
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!
      if (entry.artifact === artifact && entry.text.includes(needle)) {
        this.entries.splice(i, 1)
        return true
      }
    }
    return false
  }

  clear(): void {
    this.entries.length = 0
  }

  private prune(now: number): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.expiresAt <= now) {
        this.entries.splice(i, 1)
      }
    }
  }
}

function isDeliveredWakeStatus(answer: WakeAnswer): boolean {
  const status = typeof answer === 'string' ? answer : answer?.status
  return (
    status === 'delivered' ||
    status === 'resumed' ||
    status === 'queued' ||
    status === 'drafted'
  )
}

type TrackedNativeBinding = {
  harness: OpenArtifactsNativeHarness
  sessionId: string
  herdrSession: string
  address: string
  workspace: string | null
  title?: string
  status?: OpenArtifactsSessionStatus
}

function nativeBindingKey(
  harness: OpenArtifactsNativeHarness,
  sessionId: string,
): string {
  return `${harness}:${sessionId}`
}

export type OpenArtifactsNativeBrokerDeps = {
  resolvedHome: string | undefined
  env: Record<string, string | undefined>
  reconnect?: { minMs?: number; maxMs?: number }
  allowRemote: (request: OpenArtifactsRemoteRequest) => Promise<boolean>
  onHostOpen: (request: OpenRequest) => Promise<boolean>
  onWakeHerdrTerminal?: (
    address: string,
    text: string,
    route: OpenArtifactsWakeRoute,
  ) => OpenArtifactsWakeAnswer | Promise<OpenArtifactsWakeAnswer>
  recentWakes: RecentWakeLedger
  log: (line: string) => void
}

export class OpenArtifactsNativeBroker {
  private readonly bindingsByKey = new Map<string, TrackedNativeBinding>()
  private readonly externalHarnesses = new Map<
    OpenArtifactsExternalHarness,
    Harness
  >()
  private readonly externalInitPromises = new Map<
    OpenArtifactsExternalHarness,
    Promise<Harness | null>
  >()
  private disposed = false

  constructor(private readonly deps: OpenArtifactsNativeBrokerDeps) {}

  /** Resolves a Vela CLI session key (`vela:<id>`) attached by a local Herdr terminal to its address. */
  resolveVelaHerdrAddress(sessionKey: string): string | null {
    return (
      this.bindingsByKey.get(
        nativeBindingKey(OPEN_ARTIFACTS_HARNESS_NAME, sessionKey),
      )?.address ?? null
    )
  }

  async attach(
    caller: OpenArtifactsSessionCaller,
    meta: OpenArtifactsSessionMeta | undefined,
    primaryHarness: Harness | null,
  ): Promise<void> {
    if (this.disposed || !caller.nativeBinding || !caller.session) return
    const parsed = parseOpenArtifactsSession(caller.session)
    if (parsed?.kind !== 'herdr') return

    const { harness, sessionId } = caller.nativeBinding
    const key = nativeBindingKey(harness, sessionId)
    const binding: TrackedNativeBinding = {
      harness,
      sessionId,
      herdrSession: caller.session,
      address: parsed.address,
      workspace: caller.workspace ?? null,
      ...(meta?.title !== undefined ? { title: meta.title } : {}),
      ...(meta?.status !== undefined ? { status: meta.status } : {}),
    }
    this.bindingsByKey.set(key, binding)

    const attachParams = {
      session: binding.sessionId,
      workspace: binding.workspace,
      ...(binding.title !== undefined ? { title: binding.title } : {}),
      ...(binding.status !== undefined ? { status: binding.status } : {}),
    }

    if (harness === OPEN_ARTIFACTS_HARNESS_NAME) {
      if (primaryHarness?.connected) {
        await primaryHarness.attach(attachParams).catch((error) => {
          this.deps.log(
            `open-artifacts native vela attach ${sessionId}: ${errorMessageOf(error)}`,
          )
        })
      }
      return
    }

    const ext = await this.ensureExternalHarness(harness)
    if (this.disposed || !this.bindingsByKey.has(key)) {
      this.closeIfUnused(harness)
      return
    }
    if (ext?.connected) {
      await ext.attach(attachParams).catch((error) => {
        this.deps.log(
          `open-artifacts native ${harness} attach ${sessionId}: ${errorMessageOf(error)}`,
        )
      })
    }
  }

  async setStatus(
    caller: OpenArtifactsSessionCaller,
    status: OpenArtifactsSessionStatus,
    primaryHarness: Harness | null,
  ): Promise<void> {
    if (this.disposed || !caller.nativeBinding) return
    const { harness, sessionId } = caller.nativeBinding
    const key = nativeBindingKey(harness, sessionId)
    const existing = this.bindingsByKey.get(key)
    if (existing) existing.status = status
    const target = { session: sessionId, workspace: caller.workspace ?? null }
    if (harness === OPEN_ARTIFACTS_HARNESS_NAME) {
      if (primaryHarness?.connected) {
        await primaryHarness.status(target, status).catch(() => {})
      }
      return
    }
    const ext = this.externalHarnesses.get(harness)
    if (ext?.connected) {
      await ext.status(target, status).catch(() => {})
    }
  }

  async detach(
    caller: OpenArtifactsSessionCaller,
    primaryHarness: Harness | null,
  ): Promise<void> {
    if (!caller.nativeBinding) return
    const { harness, sessionId } = caller.nativeBinding
    const key = nativeBindingKey(harness, sessionId)
    const existing = this.bindingsByKey.get(key)
    this.bindingsByKey.delete(key)

    const target = {
      session: sessionId,
      workspace: existing?.workspace ?? caller.workspace ?? null,
    }
    if (harness === OPEN_ARTIFACTS_HARNESS_NAME) {
      if (primaryHarness?.connected) {
        await primaryHarness.detach(target).catch((error) => {
          const code = errorCodeOf(error)
          if (!isOfflineOpenArtifactsErrorCode(code)) {
            this.deps.log(
              `open-artifacts native vela detach ${sessionId}: ${errorMessageOf(error)}`,
            )
          }
        })
      }
      return
    }

    const ext = this.externalHarnesses.get(harness)
    if (ext?.connected) {
      await ext.detach(target).catch((error) => {
        const code = errorCodeOf(error)
        if (!isOfflineOpenArtifactsErrorCode(code)) {
          this.deps.log(
            `open-artifacts native ${harness} detach ${sessionId}: ${errorMessageOf(error)}`,
          )
        }
      })
    }
    this.closeIfUnused(harness)
  }

  /** Re-syncs native bindings after the primary daemon reconnects. */
  async syncOnPrimaryConnected(primaryHarness: Harness): Promise<void> {
    if (this.disposed || this.bindingsByKey.size === 0) return
    const snapshot = [...this.bindingsByKey.values()]
    await Promise.allSettled(
      snapshot.map(async (binding) => {
        const key = nativeBindingKey(binding.harness, binding.sessionId)
        if (this.disposed || !this.bindingsByKey.has(key)) return
        const params = {
          session: binding.sessionId,
          workspace: binding.workspace,
          ...(binding.title !== undefined ? { title: binding.title } : {}),
          ...(binding.status !== undefined ? { status: binding.status } : {}),
        }
        if (binding.harness === OPEN_ARTIFACTS_HARNESS_NAME) {
          if (primaryHarness.connected) await primaryHarness.attach(params)
          return
        }
        const ext = await this.ensureExternalHarness(binding.harness)
        if (this.disposed || !this.bindingsByKey.has(key)) {
          this.closeIfUnused(binding.harness)
          return
        }
        if (ext && !ext.connected) {
          await ext.ready().catch(() => {})
        }
        if (ext?.connected && !this.disposed && this.bindingsByKey.has(key)) {
          await ext.attach(params)
        }
      }),
    )
  }

  async dispose(
    primaryHarness: Harness | null,
    timeoutMs: number,
  ): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    const pendingInits = [...this.externalInitPromises.values()]
    this.externalInitPromises.clear()
    await Promise.allSettled(pendingInits)

    const velaTracked: TrackedOpenArtifactsSession[] = []
    const byExternal = new Map<
      OpenArtifactsExternalHarness,
      TrackedOpenArtifactsSession[]
    >()
    for (const binding of this.bindingsByKey.values()) {
      const entry: TrackedOpenArtifactsSession = {
        session: binding.sessionId,
        workspace: binding.workspace,
      }
      if (binding.harness === OPEN_ARTIFACTS_HARNESS_NAME) {
        velaTracked.push(entry)
      } else {
        const list = byExternal.get(binding.harness) ?? []
        list.push(entry)
        byExternal.set(binding.harness, list)
      }
    }
    this.bindingsByKey.clear()

    const detachTasks: Array<Promise<void>> = []
    if (primaryHarness && velaTracked.length > 0) {
      detachTasks.push(
        detachSessionsWithTimeout(primaryHarness, velaTracked, timeoutMs),
      )
    }
    for (const [engine, ext] of this.externalHarnesses.entries()) {
      const tracked = byExternal.get(engine) ?? []
      if (tracked.length > 0) {
        detachTasks.push(detachSessionsWithTimeout(ext, tracked, timeoutMs))
      }
    }
    await Promise.allSettled(detachTasks)

    for (const ext of this.externalHarnesses.values()) {
      ext.close()
    }
    this.externalHarnesses.clear()
  }

  private hasBindingsFor(harness: OpenArtifactsExternalHarness): boolean {
    for (const binding of this.bindingsByKey.values()) {
      if (binding.harness === harness) return true
    }
    return false
  }

  private closeIfUnused(harness: OpenArtifactsExternalHarness): void {
    if (this.hasBindingsFor(harness)) return
    const ext = this.externalHarnesses.get(harness)
    if (!ext) return
    this.externalHarnesses.delete(harness)
    ext.close()
  }

  private async ensureExternalHarness(
    harnessName: OpenArtifactsExternalHarness,
  ): Promise<Harness | null> {
    if (this.disposed) return null
    const existing = this.externalHarnesses.get(harnessName)
    if (existing) return existing
    const inFlight = this.externalInitPromises.get(harnessName)
    if (inFlight) return inFlight

    const creating = (async (): Promise<Harness | null> => {
      const created = await createHarness({
        harness: harnessName,
        autoStart: false,
        ...(this.deps.resolvedHome ? { home: this.deps.resolvedHome } : {}),
        ...(this.deps.env !== undefined
          ? { daemon: { env: this.deps.env as NodeJS.ProcessEnv } }
          : {}),
        ...(this.deps.reconnect ? { reconnect: this.deps.reconnect } : {}),
        embed: { origins: [], mode: 'view', remote: 'ask' },
        // Deliberately omit `resume: true` so the daemon never routes unattached
        // standalone sessions outside Vela Desktop to this adapter.
        caps: { wake: { resume: false, mode: 'auto' }, library: 'cards' },
        allowRemote: (request) => this.deps.allowRemote(request),
        open: (request) => this.handleExternalOpen(harnessName, request),
        wake: (params) => this.handleExternalWake(harnessName, params),
        log: this.deps.log,
      })
      if (this.disposed || !this.hasBindingsFor(harnessName)) {
        created.close()
        return null
      }
      this.externalHarnesses.set(harnessName, created)
      return created
    })()

    const settled = creating
      .catch((error) => {
        this.deps.log(
          `open-artifacts broker ${harnessName}: ${errorMessageOf(error)}`,
        )
        return null
      })
      .finally(() => {
        if (this.externalInitPromises.get(harnessName) === settled) {
          this.externalInitPromises.delete(harnessName)
        }
      })

    this.externalInitPromises.set(harnessName, settled)
    return settled
  }

  private async handleExternalOpen(
    harnessName: OpenArtifactsExternalHarness,
    request: OpenRequest,
  ): Promise<boolean> {
    if (this.disposed || !request.session) return false
    const binding = this.bindingsByKey.get(
      nativeBindingKey(harnessName, request.session),
    )
    if (!binding) return false
    return this.deps.onHostOpen({
      ...request,
      session: binding.herdrSession,
    })
  }

  private async handleExternalWake(
    harnessName: OpenArtifactsExternalHarness,
    params: HarnessWakeParams,
  ): Promise<WakeAnswer> {
    if (this.disposed || !params.session || !this.deps.onWakeHerdrTerminal) {
      return { status: 'failed' }
    }
    const binding = this.bindingsByKey.get(
      nativeBindingKey(harnessName, params.session),
    )
    if (!binding) return { status: 'failed' }

    const safeText = validateWakeText(params.text)
    if (!safeText) {
      this.deps.log(
        `open-artifacts broker ${harnessName} rejected invalid wake text`,
      )
      return { status: 'failed' }
    }
    const route = buildWakeRoute(params)
    try {
      const answer = await this.deps.onWakeHerdrTerminal(
        binding.address,
        safeText,
        route,
      )
      const normalized = normalizeWakeAnswer(answer)
      if (isDeliveredWakeStatus(normalized)) {
        this.deps.recentWakes.record(params.artifact, safeText)
      }
      return normalized
    } catch (error) {
      this.deps.log(
        `open-artifacts broker ${harnessName} wake: ${errorMessageOf(error)}`,
      )
      return { status: 'failed' }
    }
  }
}
