/**
 * Pure mappers and helpers for Open Artifacts paths, artifact hydration/sanitization,
 * shell open validation, status construction, and wake routing.
 */

import type {
  Harness,
  HarnessOptions,
  OpenRequest,
  WakeAnswer,
} from '@openartifactsai/harness-kit'
import type { HerdrSendResult, HerdrSnapshot } from '../../shared/herdr.ts'
import {
  buildVelaHostHello,
  formatHerdrOpenArtifactsSession,
  type OpenArtifactsEvent,
  type OpenArtifactsSessionCaller,
  type OpenArtifactsSessionStatus,
  type OpenArtifactsShellEvent,
  type OpenArtifactsTheme,
  type OpenArtifactsViewResult,
  type ParsedOpenArtifactsSession,
  parseOpenArtifactsSession,
} from '../../shared/open-artifacts.ts'
import { normalizeWorkspacePath } from './open-artifacts-catalog.ts'
import { errorMessageOf } from './open-artifacts-runtime.ts'
import {
  isAllowedShellUrl,
  isLoopbackDaemonOrigin,
  isSafeExternalHttpUrl,
  type OpenArtifactsEmbedOrigins,
  type OpenArtifactsWakeAnswer,
  type OpenArtifactsWakeRoute,
  validateWakeText,
} from './open-artifacts-security.ts'

export type HarnessWakeParams = Parameters<
  NonNullable<HarnessOptions['wake']>
>[0]
export type HarnessHostToShell = Parameters<Harness['shellCommand']>[1]
export type HarnessShellEvent = {
  view: string
  session: string | null
  event: unknown
}

type WakeDeliverStatus = Exclude<WakeAnswer, { status: string }>

const VALID_WAKE_STATUSES = new Set<WakeDeliverStatus>([
  'delivered',
  'resumed',
  'queued',
  'drafted',
  'held',
  'failed',
])

export type TrackedOpenArtifactsSession = {
  session: string | null
  workspace: string | null
  title?: string
  status?: OpenArtifactsSessionStatus
}

export function sessionMapKey(caller: OpenArtifactsSessionCaller): string {
  return caller.session ? `s:${caller.session}` : `w:${caller.workspace ?? ''}`
}

export function stripCallerNativeBinding(
  caller?: OpenArtifactsSessionCaller,
): { session?: string | null; workspace?: string | null } | undefined {
  if (!caller) return undefined
  return {
    ...(caller.session !== undefined ? { session: caller.session } : {}),
    ...(caller.workspace !== undefined ? { workspace: caller.workspace } : {}),
  }
}

export async function broadcastThemeToActiveViews(
  harness: Harness,
  activeViews: Map<string, { url: string; session: string | null }>,
  theme: OpenArtifactsTheme,
  isStillConnected: () => boolean,
): Promise<void> {
  if (activeViews.size === 0) return
  const cmd = buildVelaHostHello(theme)
  const views = [...activeViews.keys()]
  const results = await Promise.allSettled(
    views.map((view) => harness.shellCommand(view, cmd as HarnessHostToShell)),
  )
  if (!isStillConnected()) return
  results.forEach((result, idx) => {
    if (result.status === 'rejected') {
      activeViews.delete(views[idx]!)
    }
  })
}

export function daemonOriginOf(harness: Harness): string | null {
  const raw = harness.client.state?.url
  if (!raw) return null
  try {
    const origin = new URL(raw).origin
    return isLoopbackDaemonOrigin(origin) ? origin : null
  } catch {
    return null
  }
}

/** Fetches embed origins from the daemon (falling back to the loopback daemon origin when unsupported). */
export async function fetchHarnessEmbedOrigins(
  harness: Harness,
  log: (line: string) => void,
): Promise<OpenArtifactsEmbedOrigins | null | undefined> {
  if (!harness.connected) return undefined
  if (!harness.features.includes('embed.origins')) {
    const origin = daemonOriginOf(harness)
    return origin
      ? {
          origins: [origin],
          entries: [{ origin, kind: 'daemon', remote: false }],
        }
      : null
  }
  try {
    return await harness.embedOrigins()
  } catch (error) {
    log(`open-artifacts embed.origins: ${errorMessageOf(error)}`)
    return undefined
  }
}

export type OpenArtifactsDaemonBroadcast = {
  type: string
  origins?: string[]
  entries?: OpenArtifactsEmbedOrigins['entries']
  url?: string
  id?: string
  at?: string
}

export function mapDaemonBroadcastEvent(
  event: OpenArtifactsDaemonBroadcast,
):
  | { kind: 'embed_origins'; embedOrigins: OpenArtifactsEmbedOrigins }
  | { kind: 'view_context'; event: OpenArtifactsEvent }
  | null {
  if (
    event.type === 'embed/origins' &&
    Array.isArray(event.origins) &&
    Array.isArray(event.entries)
  ) {
    return {
      kind: 'embed_origins',
      embedOrigins: {
        origins: [...event.origins],
        entries: [...event.entries],
      },
    }
  }
  if (
    event.type === 'view/context' &&
    typeof event.url === 'string' &&
    typeof event.id === 'string' &&
    typeof event.at === 'string'
  ) {
    return {
      kind: 'view_context',
      event: {
        type: 'view_context',
        url: event.url,
        id: event.id,
        at: event.at,
      },
    }
  }
  return null
}

export async function validateOpenArtifactsOpenRequest(
  request: OpenRequest,
  approvedRemoteOrigins: ReadonlySet<string>,
  verifyAllowedShellUrl: (rawUrl: string) => Promise<boolean>,
): Promise<OpenArtifactsViewResult | null> {
  if (request.remote) {
    if (
      request.remote.origins.length === 0 ||
      request.remote.origins.some((o) => !approvedRemoteOrigins.has(o))
    ) {
      return null
    }
  }
  if (!(await verifyAllowedShellUrl(request.embedUrl))) return null
  if (!(await verifyAllowedShellUrl(request.viewUrl))) return null
  return {
    session: request.session,
    url: request.url,
    viewUrl: request.viewUrl,
    embedUrl: request.embedUrl,
    ...(request.view !== undefined ? { view: request.view } : {}),
    ...(request.title !== undefined ? { title: request.title } : {}),
    ...(request.remote
      ? {
          remote: {
            type: request.remote.type,
            origins: [...request.remote.origins],
          },
        }
      : {}),
  }
}

export function buildWakeRoute(
  params: HarnessWakeParams,
): OpenArtifactsWakeRoute {
  const source = params.source as
    | Partial<HarnessWakeParams['source']>
    | undefined
  const rawText = typeof params.text === 'string' ? params.text : ''
  const rawFrom = source?.from
  let from: OpenArtifactsWakeRoute['from']
  if (rawFrom?.kind === 'collaborator') {
    from = {
      kind: 'collaborator',
      name: rawFrom.name,
      role: rawFrom.role,
    }
  } else if (rawFrom?.kind === 'system') {
    from = { kind: 'system' }
  } else if (rawFrom?.kind === 'owner') {
    from = { kind: 'owner' }
  } else if (/^From: .+\(.+, not the owner\)$/m.test(rawText)) {
    from = { kind: 'collaborator', name: 'someone', role: 'commenter' }
  } else if (rawText.includes('[Artifact task finished]')) {
    from = { kind: 'system' }
  } else {
    from = { kind: 'owner' }
  }
  const rawReason = source?.reason
  const reason: OpenArtifactsWakeRoute['reason'] =
    rawReason === 'comment' ||
    rawReason === 'request' ||
    rawReason === 'task' ||
    rawReason === 'mixed'
      ? rawReason
      : rawText.includes('[Artifact task finished]')
        ? 'task'
        : rawText.includes('[Artifact edit request sent to agent]')
          ? 'request'
          : 'comment'
  return {
    rawSession: params.session,
    workspace: params.workspace,
    artifact: params.artifact,
    artifactId: params.artifactId,
    title: typeof source?.title === 'string' ? source.title : '',
    viewUrl: typeof source?.viewUrl === 'string' ? source.viewUrl : '',
    reason,
    from,
    summary: typeof source?.summary === 'string' ? source.summary : '',
    isOwner: from.kind === 'owner',
  }
}

export function isDeliveredWakeStatus(answer: WakeAnswer): boolean {
  const status = typeof answer === 'string' ? answer : answer?.status
  return (
    status === 'delivered' ||
    status === 'resumed' ||
    status === 'queued' ||
    status === 'drafted'
  )
}

const REQUEST_HEADER = '[Artifact edit request sent to agent]'

/**
 * Extracts exact user-typed Ask-pane request texts from a daemon wake payload
 * (preferring structured `source.requests` and falling back strictly to the
 * non-footer body of `[Artifact edit request sent to agent]` blocks). Returns
 * an empty array for pure inline comment wakes so Ask-pane dedup never touches
 * unrelated comments or daemon footer boilerplate.
 */
export function extractWakeRequestTexts(params: HarnessWakeParams): string[] {
  const out: string[] = []
  const rawRequests = (
    params.source as
      | { requests?: ReadonlyArray<{ text?: unknown; userText?: unknown }> }
      | undefined
  )?.requests
  if (Array.isArray(rawRequests) && rawRequests.length > 0) {
    for (const req of rawRequests) {
      for (const candidate of [req?.userText, req?.text]) {
        if (typeof candidate === 'string' && candidate.trim()) {
          out.push(candidate.trim())
        }
      }
    }
    return out
  }
  const text = typeof params.text === 'string' ? params.text : ''
  if (!text.includes(REQUEST_HEADER)) return out
  const withoutFooter = text.split(/\r?\n---\r?\n/, 1)[0] ?? text
  const parts = withoutFooter.split(REQUEST_HEADER).slice(1)
  for (const part of parts) {
    const trimmedPart = part.trim()
    if (!trimmedPart) continue
    const blankBreak = trimmedPart.indexOf('\n\n')
    const body =
      blankBreak >= 0
        ? trimmedPart.slice(blankBreak + 2).trim()
        : trimmedPart
            .replace(
              /^(?:Artifact|Request|From|Label|Comment|Place|Location|Selection|Attachments):.*\n?/gim,
              '',
            )
            .trim()
    if (body) out.push(body)
  }
  return out
}

/**
 * Resolves a primary-harness `host.open` session: keeps directly attached
 * Vela/Herdr sessions as-is, translates attached Herdr `vela` CLI native
 * sessions to `herdr:<address>`, and returns `null` (refuse open -> browser
 * fallback) when the session belongs to an unattached external `vela` CLI.
 */
export function resolvePrimaryHostOpenRequest(
  request: OpenRequest,
  attachedSessions: ReadonlyMap<string, TrackedOpenArtifactsSession>,
  resolveVelaHerdrAddress: (sessionKey: string) => string | null,
): OpenRequest | null {
  if (!request.session) return request
  if (attachedSessions.has(sessionMapKey({ session: request.session }))) {
    return request
  }
  const herdrAddr = resolveVelaHerdrAddress(request.session)
  if (herdrAddr) {
    return {
      ...request,
      session: formatHerdrOpenArtifactsSession(herdrAddr),
    }
  }
  return null
}

function resolveWakeTarget(
  params: HarnessWakeParams,
  attachedSessions: Iterable<TrackedOpenArtifactsSession>,
  resolveVelaHerdrAddress?: (sessionKey: string) => string | null,
): { target: ParsedOpenArtifactsSession; matchedRawSession?: string } | null {
  const direct = parseOpenArtifactsSession(params.session)
  if (direct) {
    if (direct.kind === 'vela' && params.session && resolveVelaHerdrAddress) {
      let hasVelaProjectAttach = false
      for (const entry of attachedSessions) {
        if (entry.session === params.session) {
          hasVelaProjectAttach = true
          break
        }
      }
      if (!hasVelaProjectAttach) {
        const herdrAddr = resolveVelaHerdrAddress(params.session)
        if (herdrAddr) {
          return { target: { kind: 'herdr', address: herdrAddr } }
        }
      }
    }
    return { target: direct }
  }
  // Reject malformed Vela/Herdr session tokens fail-closed; allow null or external CLI session IDs to fall back by exact workspace only.
  if (
    typeof params.session === 'string' &&
    (params.session.startsWith('vela:') || params.session.startsWith('herdr:'))
  ) {
    return null
  }
  if (!params.workspace) return null

  const wanted = normalizeWorkspacePath(params.workspace)
  if (!wanted) return null
  const exactMatches: TrackedOpenArtifactsSession[] = []
  for (const entry of attachedSessions) {
    if (!entry.session || !entry.workspace) continue
    const normEntry = normalizeWorkspacePath(entry.workspace)
    if (normEntry && normEntry === wanted) {
      exactMatches.push(entry)
    }
  }
  if (exactMatches.length !== 1 || !exactMatches[0]!.session) return null
  const candidate = parseOpenArtifactsSession(exactMatches[0]!.session)
  return candidate
    ? { target: candidate, matchedRawSession: exactMatches[0]!.session }
    : null
}

export type WakeDeliverResultObject = {
  status: WakeDeliverStatus
  session?: string
}

export function normalizeWakeAnswer(
  answer: OpenArtifactsWakeAnswer,
  fallbackSession?: string,
): WakeDeliverResultObject {
  const status = typeof answer === 'string' ? answer : answer?.status
  if (!status || !VALID_WAKE_STATUSES.has(status)) {
    return { status: 'failed' }
  }
  const explicitSession =
    typeof answer === 'object' && answer !== null ? answer.session : undefined
  const session = explicitSession || fallbackSession
  return session ? { status, session } : { status }
}

export async function dispatchOpenArtifactsWake(
  params: HarnessWakeParams,
  deps: {
    attachedSessions: Iterable<TrackedOpenArtifactsSession>
    resolveVelaHerdrAddress?: (sessionKey: string) => string | null
    onWakeDelivered?: (
      artifactUrl: string,
      requestTexts: readonly string[],
    ) => void
    onWakeVelaSession?: (
      sessionId: string,
      text: string,
      route: OpenArtifactsWakeRoute,
    ) => OpenArtifactsWakeAnswer | Promise<OpenArtifactsWakeAnswer>
    onWakeHerdrTerminal?: (
      address: string,
      text: string,
      route: OpenArtifactsWakeRoute,
    ) => OpenArtifactsWakeAnswer | Promise<OpenArtifactsWakeAnswer>
    log: (line: string) => void
  },
): Promise<WakeAnswer> {
  const safeText = validateWakeText(params.text)
  if (!safeText) {
    deps.log('open-artifacts rejected invalid or control-bearing wake text')
    return { status: 'failed' }
  }
  const route = buildWakeRoute(params)
  const resolved = resolveWakeTarget(
    params,
    deps.attachedSessions,
    deps.resolveVelaHerdrAddress,
  )
  if (!resolved) return { status: 'failed' }

  try {
    const answer =
      resolved.target.kind === 'vela'
        ? deps.onWakeVelaSession
          ? await deps.onWakeVelaSession(
              resolved.target.sessionId,
              safeText,
              route,
            )
          : 'failed'
        : deps.onWakeHerdrTerminal
          ? await deps.onWakeHerdrTerminal(
              resolved.target.address,
              safeText,
              route,
            )
          : 'failed'
    const normalized = normalizeWakeAnswer(answer, resolved.matchedRawSession)
    if (isDeliveredWakeStatus(normalized)) {
      const requestTexts = extractWakeRequestTexts(params)
      if (requestTexts.length > 0) {
        deps.onWakeDelivered?.(params.artifact, requestTexts)
      }
    }
    return normalized
  } catch (error) {
    deps.log(`open-artifacts wake: ${errorMessageOf(error)}`)
    return { status: 'failed' }
  }
}

export type DesktopWakeHandlerDeps = {
  submitVelaSession?: (
    sessionId: string,
    text: string,
  ) => Promise<'delivered' | 'resumed'>
  getHerdrClient?: () =>
    | {
        getSnapshot(): HerdrSnapshot
        send(terminal: string, text: string): Promise<HerdrSendResult>
      }
    | undefined
}

/**
 * Builds Vela Desktop's production wake callbacks for both Vela Project sessions
 * and Herdr terminals. Enforces the Open Artifacts trust boundary: non-owner wakes
 * (`collaborator`, `system`) are never auto-submitted as user prompts, and blocked
 * or exited Herdr terminals fail cleanly so the daemon retains the wake in its inbox.
 */
export function createDesktopWakeHandlers(deps: DesktopWakeHandlerDeps): {
  onWakeVelaSession: (
    sessionId: string,
    text: string,
    route: OpenArtifactsWakeRoute,
  ) => Promise<OpenArtifactsWakeAnswer>
  onWakeHerdrTerminal: (
    address: string,
    text: string,
    route: OpenArtifactsWakeRoute,
  ) => Promise<OpenArtifactsWakeAnswer>
} {
  return {
    async onWakeVelaSession(sessionId, text, route) {
      if (!route.isOwner || !deps.submitVelaSession) return 'failed'
      const safeText = validateWakeText(text)
      if (!safeText) return 'failed'
      try {
        return await deps.submitVelaSession(sessionId, safeText)
      } catch {
        return 'failed'
      }
    },
    async onWakeHerdrTerminal(address, text, route) {
      if (!route.isOwner) return 'failed'
      const safeText = validateWakeText(text)
      if (!safeText) return 'failed'
      const herdr = deps.getHerdrClient?.()
      if (!herdr) return 'failed'
      const snapshot = herdr.getSnapshot()
      if (snapshot.connection !== 'connected') return 'failed'
      const terminal = snapshot.terminals.find((t) => t.address === address)
      if (
        terminal?.state !== 'live' ||
        terminal.machine != null ||
        terminal.finished_ms !== null ||
        terminal.status?.state === 'blocked'
      ) {
        return 'failed'
      }
      try {
        // Omit `{ force: true }` so herdr-core's `draft_wait` and `blocked` guards stay active.
        const res = await herdr.send(address, safeText)
        return res.started === true ? 'resumed' : 'delivered'
      } catch {
        return 'failed'
      }
    },
  }
}

export async function detachSessionsWithTimeout(
  harness: {
    connected: boolean
    detach(params: {
      session: string | null
      workspace: string | null
    }): Promise<unknown>
  },
  tracked: readonly TrackedOpenArtifactsSession[],
  timeoutMs: number,
): Promise<void> {
  if (!harness.connected || tracked.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled(
        tracked.map((entry) =>
          harness.detach({
            session: entry.session,
            workspace: entry.workspace,
          }),
        ),
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function trackBoundedView(
  activeViews: Map<string, { url: string; session: string | null }>,
  view: string,
  meta: { url: string; session: string | null },
  maxActiveViews: number,
): void {
  activeViews.delete(view)
  activeViews.set(view, meta)
  while (activeViews.size > maxActiveViews) {
    const oldest = activeViews.keys().next().value
    if (oldest === undefined) break
    activeViews.delete(oldest)
  }
}

export async function verifyOrRefreshShellUrl(
  rawUrl: string,
  harness: Harness,
  getEmbedOrigins: () => OpenArtifactsEmbedOrigins | null,
  approvedRemoteOrigins: ReadonlySet<string>,
  refreshOrigins: () => Promise<void>,
): Promise<boolean> {
  const fallback = daemonOriginOf(harness)
  if (
    isAllowedShellUrl(
      rawUrl,
      getEmbedOrigins(),
      approvedRemoteOrigins,
      fallback,
    )
  ) {
    return true
  }
  await refreshOrigins()
  return isAllowedShellUrl(
    rawUrl,
    getEmbedOrigins(),
    approvedRemoteOrigins,
    fallback,
  )
}

export function resolveConnectedOrigins(
  cachedEmbedOrigins: OpenArtifactsEmbedOrigins | null,
  daemonUrl: string | null,
): string[] {
  if (cachedEmbedOrigins) return [...cachedEmbedOrigins.origins]
  return daemonUrl && isLoopbackDaemonOrigin(daemonUrl) ? [daemonUrl] : []
}

export async function routeOpenArtifactsShellEvent(
  harness: Harness,
  params: HarnessShellEvent,
  deps: {
    trackActiveView: (
      view: string,
      meta: { url: string; session: string | null },
    ) => void
    removeActiveView: (view: string) => void
    getTheme: () => OpenArtifactsTheme | undefined
    verifyAllowedShellUrl: (rawUrl: string) => Promise<boolean>
    shouldSuppressCommentSummon?: (view: string, text: string) => boolean
    emit: (event: OpenArtifactsEvent) => void
    onOpenBrowser?: (url: string) => void | Promise<void>
    onOpenExternal?: (url: string) => void | Promise<void>
    log: (line: string) => void
  },
): Promise<void> {
  const event = params.event as OpenArtifactsShellEvent
  if (!event || typeof event !== 'object') return

  if (event.openArtifacts === 'open_browser') {
    if (!(await deps.verifyAllowedShellUrl(event.url))) {
      deps.log(
        `open-artifacts rejected open_browser URL outside allowlist: ${event.url}`,
      )
      return
    }
    deps.emit({
      type: 'shell',
      view: params.view,
      session: params.session,
      event,
    })
    if (deps.onOpenBrowser) {
      await Promise.resolve(deps.onOpenBrowser(event.url)).catch((error) =>
        deps.log(`open-artifacts onOpenBrowser: ${errorMessageOf(error)}`),
      )
    }
    return
  }

  if (event.openArtifacts === 'open_external') {
    if (!isSafeExternalHttpUrl(event.url)) {
      deps.log(`open-artifacts rejected unsafe open_external URL: ${event.url}`)
      return
    }
    deps.emit({
      type: 'shell',
      view: params.view,
      session: params.session,
      event,
    })
    if (deps.onOpenExternal) {
      await Promise.resolve(deps.onOpenExternal(event.url)).catch((error) =>
        deps.log(`open-artifacts onOpenExternal: ${errorMessageOf(error)}`),
      )
    }
    return
  }

  if (event.openArtifacts === 'shell_hello') {
    deps.trackActiveView(params.view, {
      url: event.artifact,
      session: params.session,
    })
    deps.emit({
      type: 'shell',
      view: params.view,
      session: params.session,
      event,
    })
    if (harness.connected) {
      const hello = buildVelaHostHello(deps.getTheme())
      await harness
        .shellCommand(params.view, hello as HarnessHostToShell)
        .catch((error) =>
          deps.log(`open-artifacts host_hello: ${errorMessageOf(error)}`),
        )
    }
    return
  }

  if (
    event.openArtifacts === 'comment_summon' &&
    deps.shouldSuppressCommentSummon?.(params.view, event.text)
  ) {
    return
  }

  if (event.openArtifacts === 'close') deps.removeActiveView(params.view)
  deps.emit({
    type: 'shell',
    view: params.view,
    session: params.session,
    event,
  })
}
