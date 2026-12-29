/**
 * Lazy per-engine native Open Artifacts harness broker for local Herdr terminals
 * (`claude-code`, `codex`, `antigravity`, `pi`, and `vela` CLI) plus a bounded
 * live-wake deduplication ledger preventing duplicate Ask-pane `comment_summon`
 * deliveries.
 *
 * Security invariants:
 * - Secondary external-engine connections use raw `HarnessClient` directly and
 *   deliberately OMIT `hello.profile` so the daemon never writes or overwrites
 *   `<OPEN_ARTIFACTS_HOME>/harnesses/<engine>.json` on disk (preserving shipped
 *   profiles for standalone external terminals).
 * - Secondary external-engine adapters NEVER set `caps.wake.resume: true` and
 *   strictly refuse any `wake` or `host.open` whose `(harness, session)` is not
 *   explicitly attached by Vela Desktop, so standalone terminals outside Vela
 *   are never hijacked.
 * - Secondary connections never spawn the daemon (`autoStart: false`) and close
 *   immediately once their last local terminal detaches.
 */

import {
  type Harness,
  HarnessClient,
  KIT,
  type OpenRequest,
  remoteGate,
} from '@openartifactsai/harness-kit'
import { terminalMachineOf } from '../../shared/herdr.ts'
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
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import {
  buildWakeRoute,
  detachSessionsWithTimeout,
  extractWakeRequestTexts,
  type HarnessWakeParams,
  isDeliveredWakeStatus,
  normalizeWakeAnswer,
  type TrackedOpenArtifactsSession,
  type WakeDeliverResultObject,
} from './open-artifacts-mappers.ts'
import { detachQuietly, errorMessageOf } from './open-artifacts-runtime.ts'
import {
  type OpenArtifactsWakeAnswer,
  type OpenArtifactsWakeRoute,
  validateWakeText,
} from './open-artifacts-security.ts'

const RECENT_WAKE_TTL_MS = 15_000
const RECENT_WAKE_MAX_ENTRIES = 64

type RecentWakeEntry = {
  artifact: string
  requestTexts: readonly string[]
  expiresAt: number
}

function normalizeRequestLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Bounded short-TTL ledger recording successful live Ask-pane `wake.deliver`
 * deliveries (exact request texts only) so a follow-up `comment_summon` for
 * the same artifact + user text is suppressed instead of double-sending.
 */
export class RecentWakeLedger {
  private readonly entries: RecentWakeEntry[] = []

  record(
    artifactUrl: string,
    requestTexts: readonly string[],
    now = Date.now(),
  ): void {
    const artifact = artifactUrl.trim()
    const normalized = requestTexts
      .map(normalizeRequestLine)
      .filter((t) => t.length > 0)
    if (!artifact || normalized.length === 0) return
    this.prune(now)
    this.entries.push({
      artifact,
      requestTexts: normalized,
      expiresAt: now + RECENT_WAKE_TTL_MS,
    })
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
    const needle = normalizeRequestLine(rawText)
    if (!artifact || !needle) return false
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!
      if (entry.artifact === artifact && entry.requestTexts.includes(needle)) {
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

type RawHostOpenParams = {
  session?: string | null
  url?: string
  view_url?: string
  embed_url?: string
  view?: string
  title?: string
  remote?: { type?: unknown; origins?: unknown }
}

function toBrokerOpenRequest(
  params: RawHostOpenParams,
  remote?: { type: string; origins: string[] },
): OpenRequest | null {
  if (typeof params.url !== 'string' || typeof params.view_url !== 'string') {
    return null
  }
  return {
    session: typeof params.session === 'string' ? params.session : null,
    url: params.url,
    viewUrl: params.view_url,
    embedUrl:
      typeof params.embed_url === 'string' && params.embed_url
        ? params.embed_url
        : params.view_url,
    ...(typeof params.view === 'string' && params.view
      ? { view: params.view }
      : {}),
    ...(typeof params.title === 'string' ? { title: params.title } : {}),
    ...(remote?.origins.length ? { remote } : {}),
  }
}

function parseBrokerRemote(
  raw: RawHostOpenParams['remote'],
): { type: string; origins: string[] } | undefined {
  if (!raw || typeof raw.type !== 'string' || !Array.isArray(raw.origins)) {
    return undefined
  }
  const origins = raw.origins.filter(
    (item): item is string => typeof item === 'string',
  )
  return origins.length > 0 ? { type: raw.type, origins } : undefined
}

type BrokerInbox = Awaited<ReturnType<HarnessClient['attach']>>['inbox']
type BrokerInboxMessage = BrokerInbox[number]

function toInboxWakeParams(
  message: BrokerInboxMessage,
  ref: { session?: string | null; workspace?: string | null },
): HarnessWakeParams | null {
  const raw = message as unknown as Record<string, unknown>
  if (
    raw.kind !== 'wake' ||
    typeof raw.text !== 'string' ||
    !raw.text ||
    !raw.source ||
    typeof raw.source !== 'object'
  ) {
    return null
  }
  const source = raw.source as Record<string, unknown>
  return {
    session: ref.session ?? null,
    workspace: ref.workspace ?? null,
    artifact:
      typeof raw.artifact === 'string'
        ? raw.artifact
        : typeof source.url === 'string'
          ? source.url
          : '',
    artifactId:
      typeof raw.artifactId === 'string'
        ? raw.artifactId
        : typeof source.artifactId === 'string'
          ? source.artifactId
          : '',
    text: raw.text,
    source: raw.source as HarnessWakeParams['source'],
  }
}

export type OpenArtifactsNativeBrokerDeps = {
  resolvedHome: string | undefined
  env: Record<string, string | undefined>
  reconnect?: { minMs?: number; maxMs?: number }
  hasPrimaryDirectAttach: (sessionKey: string) => boolean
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
  private readonly externalClients = new Map<
    OpenArtifactsExternalHarness,
    HarnessClient
  >()
  private readonly externalInitPromises = new Map<
    OpenArtifactsExternalHarness,
    Promise<HarnessClient | null>
  >()
  private readonly attachedKeysByClient = new WeakMap<
    HarnessClient,
    Set<string>
  >()
  private readonly remoteOk: ReturnType<typeof remoteGate>
  private disposed = false

  constructor(private readonly deps: OpenArtifactsNativeBrokerDeps) {
    this.remoteOk = remoteGate('ask', (request) =>
      this.deps.allowRemote(request),
    )
  }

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
    if (
      isBridgeTerminalAddress(parsed.address) ||
      terminalMachineOf(parsed.address) !== null
    ) {
      return
    }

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

    const ext = await this.ensureExternalClient(harness)
    if (this.disposed || this.bindingsByKey.get(key) !== binding) {
      this.closeIfUnused(harness)
      return
    }
    if (!ext) return
    await this.attachExternalAndHandOver(harness, ext, key, attachParams)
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
    if (!existing || existing.herdrSession !== caller.session) return
    existing.status = status
    const target = { session: sessionId, workspace: caller.workspace ?? null }
    if (harness === OPEN_ARTIFACTS_HARNESS_NAME) {
      if (primaryHarness?.connected) {
        await primaryHarness.status(target, status).catch(() => {})
      }
      return
    }
    const ext = this.externalClients.get(harness)
    if (ext?.connected) {
      await ext.status({ ...target, status }).catch(() => {})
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
    if (
      existing &&
      caller.session &&
      existing.herdrSession !== caller.session
    ) {
      return
    }
    this.bindingsByKey.delete(key)

    const target = {
      session: sessionId,
      workspace: existing?.workspace ?? caller.workspace ?? null,
    }
    if (harness === OPEN_ARTIFACTS_HARNESS_NAME) {
      if (primaryHarness && !this.deps.hasPrimaryDirectAttach(sessionId)) {
        await detachQuietly(
          () => primaryHarness.detach(target),
          `open-artifacts native vela detach ${sessionId}`,
          this.deps.log,
        )
      }
      return
    }

    const ext = this.externalClients.get(harness)
    if (ext) {
      this.attachedKeysByClient.get(ext)?.delete(key)
      await detachQuietly(
        () => ext.detach(target),
        `open-artifacts native ${harness} detach ${sessionId}`,
        this.deps.log,
      )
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
        if (this.disposed || this.bindingsByKey.get(key) !== binding) return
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
        const ext = await this.ensureExternalClient(binding.harness)
        if (this.disposed || this.bindingsByKey.get(key) !== binding) {
          this.closeIfUnused(binding.harness)
          return
        }
        if (!ext) return
        if (!ext.connected) {
          await ext.connect().catch(() => {})
        }
        if (
          ext.connected &&
          !this.disposed &&
          this.bindingsByKey.get(key) === binding &&
          !this.attachedKeysByClient.get(ext)?.has(key)
        ) {
          await this.attachExternalAndHandOver(
            binding.harness,
            ext,
            key,
            params,
          )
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
        if (!this.deps.hasPrimaryDirectAttach(binding.sessionId)) {
          velaTracked.push(entry)
        }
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
    for (const [engine, ext] of this.externalClients.entries()) {
      const tracked = byExternal.get(engine) ?? []
      if (tracked.length > 0) {
        detachTasks.push(detachSessionsWithTimeout(ext, tracked, timeoutMs))
      }
    }
    await Promise.allSettled(detachTasks)

    for (const ext of this.externalClients.values()) {
      ext.close()
    }
    this.externalClients.clear()
  }

  private hasBindingsFor(harness: OpenArtifactsExternalHarness): boolean {
    for (const binding of this.bindingsByKey.values()) {
      if (binding.harness === harness) return true
    }
    return false
  }

  private closeIfUnused(harness: OpenArtifactsExternalHarness): void {
    if (this.hasBindingsFor(harness)) return
    const ext = this.externalClients.get(harness)
    if (!ext) return
    this.externalClients.delete(harness)
    ext.close()
  }

  private async syncExternalHarnessBindings(
    harnessName: OpenArtifactsExternalHarness,
    client: HarnessClient,
  ): Promise<void> {
    if (this.disposed || this.externalClients.get(harnessName) !== client) {
      return
    }
    const registered = this.attachedKeysByClient.get(client)
    const bindings = [...this.bindingsByKey.values()].filter(
      (item) => item.harness === harnessName,
    )
    await Promise.allSettled(
      bindings.map(async (binding) => {
        const key = nativeBindingKey(harnessName, binding.sessionId)
        if (
          this.disposed ||
          !client.connected ||
          this.bindingsByKey.get(key) !== binding ||
          registered?.has(key)
        ) {
          return
        }
        await this.attachExternalAndHandOver(harnessName, client, key, {
          session: binding.sessionId,
          workspace: binding.workspace,
          ...(binding.title !== undefined ? { title: binding.title } : {}),
          ...(binding.status !== undefined ? { status: binding.status } : {}),
        })
      }),
    )
  }

  private async attachExternalAndHandOver(
    harnessName: OpenArtifactsExternalHarness,
    client: HarnessClient,
    key: string,
    params: {
      session: string
      workspace: string | null
      title?: string
      status?: OpenArtifactsSessionStatus
    },
  ): Promise<void> {
    let registered = this.attachedKeysByClient.get(client)
    if (!registered) {
      registered = new Set<string>()
      this.attachedKeysByClient.set(client, registered)
    }
    registered.add(key)
    try {
      const result = await client.attach(params)
      await this.handOverExternalInbox(
        harnessName,
        client,
        params,
        result.inbox,
      )
    } catch (error) {
      this.deps.log(
        `open-artifacts native ${harnessName} attach ${params.session}: ${errorMessageOf(error)}`,
      )
      if (
        !client.connected &&
        !this.disposed &&
        this.hasBindingsFor(harnessName)
      ) {
        client.reconnect()
      }
    }
  }

  private async handOverExternalInbox(
    harnessName: OpenArtifactsExternalHarness,
    client: HarnessClient,
    ref: { session?: string | null; workspace?: string | null },
    inbox: BrokerInbox | undefined,
  ): Promise<void> {
    if (!inbox?.length) return
    const untaken: BrokerInboxMessage[] = []
    for (const message of inbox) {
      const wakeParams = toInboxWakeParams(message, ref)
      if (!wakeParams) {
        untaken.push(message)
        continue
      }
      const answer = await this.handleExternalWake(harnessName, wakeParams)
      if (answer.status === 'failed' || answer.status === 'held') {
        untaken.push(message)
      }
    }
    if (
      untaken.length > 0 &&
      !this.disposed &&
      client.connected &&
      client.features.includes('inbox.return')
    ) {
      await client
        .request('inbox.return', {
          session: ref.session ?? null,
          workspace: ref.workspace ?? null,
          messages: untaken,
        })
        .catch((error) => {
          this.deps.log(
            `open-artifacts native ${harnessName} inbox.return: ${errorMessageOf(error)}`,
          )
        })
    }
  }

  private async ensureExternalClient(
    harnessName: OpenArtifactsExternalHarness,
  ): Promise<HarnessClient | null> {
    if (this.disposed) return null
    const existing = this.externalClients.get(harnessName)
    if (existing) return existing
    const inFlight = this.externalInitPromises.get(harnessName)
    if (inFlight) return inFlight

    const creating = (async (): Promise<HarnessClient | null> => {
      const client = new HarnessClient({
        harness: harnessName,
        autoStart: false,
        daemon: {
          ...(this.deps.resolvedHome ? { home: this.deps.resolvedHome } : {}),
          ...(this.deps.env !== undefined
            ? { env: this.deps.env as NodeJS.ProcessEnv }
            : {}),
        },
        reconnect: {
          minMs: this.deps.reconnect?.minMs ?? 1000,
          maxMs: this.deps.reconnect?.maxMs ?? 30_000,
        },
        // Deliberately omit `resume: true` AND omit `hello.profile` so the
        // daemon never persists an adapter profile file over shipped engine
        // profiles and never routes standalone sessions outside Vela here.
        caps: {
          wake: { resume: false, mode: 'auto' },
          open: { embed: 'view', origins: [], remote: 'ask' },
        },
        hello: { kit: { ...KIT } },
        log: this.deps.log,
        onState: (state) => {
          if (state === 'connected') {
            void this.syncExternalHarnessBindings(harnessName, client)
          }
        },
        onReattach: async (params, result) => {
          await this.handOverExternalInbox(
            harnessName,
            client,
            params,
            result.inbox,
          )
        },
        handlers: {
          'wake.deliver': (params) =>
            this.handleExternalWake(harnessName, params as HarnessWakeParams),
          'host.open': (params) =>
            this.handleExternalHostOpen(
              harnessName,
              params as RawHostOpenParams,
            ),
        },
      })

      if (this.disposed || !this.hasBindingsFor(harnessName)) {
        client.close()
        return null
      }
      this.externalClients.set(harnessName, client)
      await client.connect().catch((error) => {
        this.deps.log(
          `open-artifacts broker ${harnessName}: ${errorMessageOf(error)}`,
        )
        if (!this.disposed && this.hasBindingsFor(harnessName)) {
          client.reconnect()
        }
      })
      if (this.disposed || !this.hasBindingsFor(harnessName)) {
        this.closeIfUnused(harnessName)
        return null
      }
      return client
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

  private async handleExternalHostOpen(
    harnessName: OpenArtifactsExternalHarness,
    params: RawHostOpenParams,
  ): Promise<{ opened: boolean }> {
    if (
      this.disposed ||
      typeof params.session !== 'string' ||
      !params.session
    ) {
      return { opened: false }
    }
    const binding = this.bindingsByKey.get(
      nativeBindingKey(harnessName, params.session),
    )
    if (!binding) return { opened: false }

    const remote = parseBrokerRemote(params.remote)
    if (remote) {
      try {
        if (!(await this.remoteOk(remote, params.title))) {
          return { opened: false }
        }
      } catch {
        return { opened: false }
      }
    }
    const request = toBrokerOpenRequest(params, remote)
    if (!request) return { opened: false }
    try {
      const opened = await this.deps.onHostOpen({
        ...request,
        session: binding.herdrSession,
      })
      return { opened: opened !== false }
    } catch {
      return { opened: false }
    }
  }

  private async handleExternalWake(
    harnessName: OpenArtifactsExternalHarness,
    params: HarnessWakeParams,
  ): Promise<WakeDeliverResultObject> {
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
        const requestTexts = extractWakeRequestTexts(params)
        if (requestTexts.length > 0) {
          this.deps.recentWakes.record(params.artifact, requestTexts)
        }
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
