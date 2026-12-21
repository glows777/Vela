/**
 * Pure mappers and helpers for Open Artifacts paths, artifact hydration/sanitization,
 * shell open validation, status construction, and wake routing.
 */

import path from 'node:path'
import {
  type ArtifactReport,
  api,
  type Harness,
  type HarnessOptions,
  type OpenRequest,
  type WakeAnswer,
} from '@openartifactsai/harness-kit'
import {
  buildVelaHostHello,
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsArtifactCard,
  type OpenArtifactsArtifactReport,
  type OpenArtifactsConnectionState,
  type OpenArtifactsEvent,
  type OpenArtifactsListFilter,
  type OpenArtifactsSessionCaller,
  type OpenArtifactsSessionStatus,
  type OpenArtifactsShellEvent,
  type OpenArtifactsStatus,
  type OpenArtifactsTheme,
  type OpenArtifactsViewResult,
  type ParsedOpenArtifactsSession,
  parseOpenArtifactsSession,
} from '../../shared/open-artifacts.ts'
import {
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

const LIBRARY_ARTIFACTS_ROUTE = 'artifacts'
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

function normalizeWorkspacePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '/' || trimmed === '\\') return trimmed
  return trimmed.replace(/[\\/]+$/, '')
}

function workspaceMatches(
  candidate: string | null,
  filterWorkspace: string,
): boolean {
  if (!candidate) return false
  const normCandidate = normalizeWorkspacePath(candidate)
  const normFilter = normalizeWorkspacePath(filterWorkspace)
  if (!normCandidate || !normFilter) return false
  if (normCandidate === normFilter) return true
  return (
    normCandidate.startsWith(`${normFilter}/`) ||
    normCandidate.startsWith(`${normFilter}\\`)
  )
}

export function resolveClientHome(options: {
  home?: string
  env?: Record<string, string | undefined>
}): string | undefined {
  if (options.home?.trim()) return options.home.trim()
  if (options.env !== undefined) {
    const explicit =
      options.env.OPEN_ARTIFACTS_HOME?.trim() ||
      options.env.OPEN_ARTIFACT_HOME?.trim()
    if (explicit) return explicit
    const homeDir = options.env.HOME?.trim() || options.env.USERPROFILE?.trim()
    if (homeDir) return path.join(homeDir, '.agents', 'open-artifacts')
  }
  return undefined
}

export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function buildOpenArtifactsStatus(
  state: OpenArtifactsConnectionState,
  version: string | null,
  daemonUrl: string | null,
  features: readonly string[],
  embedOrigins: readonly string[],
  error?: string,
  canStart?: boolean,
): OpenArtifactsStatus {
  return {
    state,
    version,
    daemonUrl,
    features: [...features],
    embedOrigins: [...embedOrigins],
    ...(canStart !== undefined ? { canStart } : {}),
    ...(error ? { error } : {}),
  }
}

function parseHydratedArtifactCards(
  response: unknown,
  sanitizeShellUrl: (raw: string | null | undefined) => string | null,
): OpenArtifactsArtifactCard[] {
  const list = Array.isArray(response)
    ? response
    : response &&
        typeof response === 'object' &&
        'artifacts' in response &&
        Array.isArray((response as { artifacts?: unknown }).artifacts)
      ? (response as { artifacts: unknown[] }).artifacts
      : []

  const cards: OpenArtifactsArtifactCard[] = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    if (
      typeof rec.id !== 'string' ||
      typeof rec.url !== 'string' ||
      typeof rec.title !== 'string' ||
      typeof rec.type !== 'string' ||
      typeof rec.updatedAt !== 'string'
    ) {
      continue
    }
    const owner =
      rec.owner && typeof rec.owner === 'object'
        ? (rec.owner as Record<string, unknown>)
        : null
    const ownSession =
      owner &&
      owner.harness === OPEN_ARTIFACTS_HARNESS_NAME &&
      typeof owner.session === 'string'
        ? owner.session
        : null
    const ownWorkspace =
      owner && typeof owner.workspace === 'string'
        ? owner.workspace
        : typeof rec.project === 'string'
          ? rec.project
          : null
    const remoteObj =
      rec.remote && typeof rec.remote === 'object'
        ? (rec.remote as Record<string, unknown>)
        : null
    const rawPublicUrl =
      typeof remoteObj?.url === 'string' ? remoteObj.url : null
    cards.push({
      id: rec.id,
      url: rec.url,
      title: rec.title,
      type: rec.type,
      viewUrl: sanitizeShellUrl(
        typeof rec.view_url === 'string' ? rec.view_url : null,
      ),
      publicUrl:
        rawPublicUrl && isSafeExternalHttpUrl(rawPublicUrl)
          ? rawPublicUrl
          : null,
      thumbnail: sanitizeShellUrl(
        typeof rec.thumbnail === 'string' ? rec.thumbnail : null,
      ),
      updatedAt: rec.updatedAt,
      session: ownSession,
      workspace: ownWorkspace,
    })
  }
  return cards
}

export type HydratedArtifactsResult =
  | { kind: 'ok'; cards: OpenArtifactsArtifactCard[] }
  | { kind: 'unsupported' }

export type LibraryArtifactsFetcher = (harness: Harness) => Promise<unknown>

function isFakeDaemonUnsupportedResponse(response: unknown): boolean {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return false
  }
  const rec = response as { code?: unknown; message?: unknown }
  return (
    rec.code === 'not_found' &&
    typeof rec.message === 'string' &&
    rec.message.startsWith('Not served by the fake daemon:')
  )
}

function assertLibraryArtifactsResponse(response: unknown): void {
  if (Array.isArray(response)) return
  if (
    response &&
    typeof response === 'object' &&
    'artifacts' in response &&
    Array.isArray((response as { artifacts?: unknown }).artifacts)
  ) {
    return
  }
  if (response && typeof response === 'object') {
    const rec = response as { code?: unknown; message?: unknown }
    if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
      throw new Error(rec.message)
    }
    if (typeof rec.code === 'string' && rec.code.trim().length > 0) {
      throw new Error(`Daemon returned error code "${rec.code}"`)
    }
  }
  throw new Error('Malformed Open Artifacts library response')
}

export async function fetchHydratedArtifactCards(
  harness: Harness,
  sanitizeShellUrl: (raw: string | null | undefined) => string | null,
  fetcher?: LibraryArtifactsFetcher,
): Promise<HydratedArtifactsResult> {
  const state = harness.client.state
  if (!state || !harness.connected) {
    throw new Error('Open Artifacts daemon is not connected')
  }
  const response = fetcher
    ? await fetcher(harness)
    : await api<unknown>(state, LIBRARY_ARTIFACTS_ROUTE)
  if (isFakeDaemonUnsupportedResponse(response)) {
    return { kind: 'unsupported' }
  }
  assertLibraryArtifactsResponse(response)
  return {
    kind: 'ok',
    cards: parseHydratedArtifactCards(response, sanitizeShellUrl),
  }
}

/**
 * Reconciles an authoritative hydrated library snapshot into the local cache:
 * updates modified cards, removes cards deleted while disconnected, and
 * preserves any live `artifacts/changed` events received after `hydrationStartSeq`.
 */
export function reconcileHydratedArtifacts(
  cache: Map<string, OpenArtifactsArtifactCard>,
  snapshot: readonly OpenArtifactsArtifactCard[],
  eventSeqById: Map<string, number>,
  hydrationStartSeq: number,
): void {
  const snapshotIds = new Set<string>()
  for (const card of snapshot) {
    snapshotIds.add(card.id)
    const lastSeq = eventSeqById.get(card.id) ?? 0
    if (lastSeq > hydrationStartSeq) continue
    cache.set(card.id, card)
  }
  for (const id of [...cache.keys()]) {
    if (snapshotIds.has(id)) continue
    const lastSeq = eventSeqById.get(id) ?? 0
    if (lastSeq > hydrationStartSeq) continue
    cache.delete(id)
  }
  for (const [id, seq] of [...eventSeqById.entries()]) {
    if (seq <= hydrationStartSeq && !cache.has(id)) {
      eventSeqById.delete(id)
    }
  }
}

export function filterAndSortArtifactCards(
  artifacts: ReadonlyMap<string, OpenArtifactsArtifactCard>,
  filter?: OpenArtifactsListFilter,
): OpenArtifactsArtifactCard[] {
  const cards: OpenArtifactsArtifactCard[] = []
  for (const card of artifacts.values()) {
    if (filter?.session && card.session !== filter.session) continue
    if (
      filter?.workspace &&
      !workspaceMatches(card.workspace, filter.workspace)
    ) {
      continue
    }
    cards.push({
      ...card,
      ...(card.paths ? { paths: [...card.paths] } : {}),
    })
  }
  cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return cards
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

export function applyArtifactReportToCache(
  artifacts: Map<string, OpenArtifactsArtifactCard>,
  report: OpenArtifactsArtifactReport,
): void {
  if (report.change === 'removed') {
    artifacts.delete(report.artifact.id)
    return
  }
  artifacts.set(report.artifact.id, {
    ...report.artifact,
    session: report.session,
    workspace: report.workspace,
    ...(report.author !== undefined ? { author: report.author } : {}),
    ...(report.paths ? { paths: [...report.paths] } : {}),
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

export function sanitizeArtifactReport(
  report: ArtifactReport,
  sanitizeShellUrl: (raw: string | null | undefined) => string | null,
): OpenArtifactsArtifactReport {
  return {
    session: report.session,
    workspace: report.workspace,
    artifact: {
      url: report.artifact.url,
      id: report.artifact.id,
      title: report.artifact.title,
      type: report.artifact.type,
      viewUrl: sanitizeShellUrl(report.artifact.viewUrl),
      publicUrl:
        report.artifact.publicUrl &&
        isSafeExternalHttpUrl(report.artifact.publicUrl)
          ? report.artifact.publicUrl
          : null,
      thumbnail: sanitizeShellUrl(report.artifact.thumbnail),
      updatedAt: report.artifact.updatedAt,
    },
    change: report.change,
    ...(report.author !== undefined ? { author: report.author } : {}),
    ...(report.paths ? { paths: [...report.paths] } : {}),
  }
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

function buildWakeRoute(params: HarnessWakeParams): OpenArtifactsWakeRoute {
  return {
    rawSession: params.session,
    workspace: params.workspace,
    artifact: params.artifact,
    artifactId: params.artifactId,
    title: params.source.title,
    viewUrl: params.source.viewUrl,
    reason: params.source.reason,
    from:
      params.source.from.kind === 'collaborator'
        ? {
            kind: 'collaborator',
            name: params.source.from.name,
            role: params.source.from.role,
          }
        : params.source.from.kind === 'system'
          ? { kind: 'system' }
          : { kind: 'owner' },
    summary: params.source.summary,
    isOwner: params.source.from.kind === 'owner',
  }
}

function resolveWakeTarget(
  params: HarnessWakeParams,
  attachedSessions: Iterable<TrackedOpenArtifactsSession>,
): { target: ParsedOpenArtifactsSession; matchedRawSession?: string } | null {
  const direct = parseOpenArtifactsSession(params.session)
  if (direct) return { target: direct }
  if (params.session !== null || !params.workspace) return null

  const wanted = normalizeWorkspacePath(params.workspace)
  const matches: TrackedOpenArtifactsSession[] = []
  for (const entry of attachedSessions) {
    if (
      entry.session &&
      entry.workspace &&
      normalizeWorkspacePath(entry.workspace) === wanted
    ) {
      matches.push(entry)
    }
  }
  if (matches.length !== 1 || !matches[0]!.session) return null
  const candidate = parseOpenArtifactsSession(matches[0]!.session)
  return candidate
    ? { target: candidate, matchedRawSession: matches[0]!.session }
    : null
}

function normalizeWakeAnswer(
  answer: OpenArtifactsWakeAnswer,
  fallbackSession?: string,
): WakeAnswer {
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
  const resolved = resolveWakeTarget(params, deps.attachedSessions)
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
    return normalizeWakeAnswer(answer, resolved.matchedRawSession)
  } catch (error) {
    deps.log(`open-artifacts wake: ${errorMessageOf(error)}`)
    return { status: 'failed' }
  }
}

export async function detachSessionsWithTimeout(
  harness: Harness,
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

  if (event.openArtifacts === 'close') deps.removeActiveView(params.view)
  deps.emit({
    type: 'shell',
    view: params.view,
    session: params.session,
    event,
  })
}
