/**
 * Pure Open Artifacts library catalog parsing, live report enrichment,
 * hydration reconciliation, and cache filtering helpers.
 */

import {
  type ArtifactReport,
  api,
  type Harness,
} from '@openartifactsai/harness-kit'
import {
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsArtifactCard,
  type OpenArtifactsArtifactReport,
  type OpenArtifactsListFilter,
} from '../../shared/open-artifacts.ts'
import { isSafeExternalHttpUrl } from './open-artifacts-security.ts'

const LIBRARY_ARTIFACTS_ROUTE = 'artifacts'
const LIBRARY_ARTIFACT_ROUTE = 'artifact'
const ENRICH_LOOKUP_TIMEOUT_MS = 3_000

type HydratedArtifactsResult =
  | { kind: 'ok'; cards: OpenArtifactsArtifactCard[] }
  | { kind: 'unsupported' }

export type LibraryArtifactsFetcher = (harness: Harness) => Promise<unknown>
export type ArtifactRecordFetcher = (
  harness: Harness,
  id: string,
) => Promise<unknown>

type ArtifactEnrichmentResult = {
  report: OpenArtifactsArtifactReport
  error: string | null
}

export function normalizeWorkspacePath(raw: string): string {
  const clean = raw.replaceAll('\\', '/').trim()
  if (!clean) return ''
  if (/^\/+$/.test(clean)) return '/'
  return clean.replace(/\/+$/, '')
}

function workspaceMatches(
  candidate: string | null | undefined,
  filterWorkspace: string,
): boolean {
  if (!candidate) return false
  const normCandidate = normalizeWorkspacePath(candidate)
  const normFilter = normalizeWorkspacePath(filterWorkspace)
  if (!normCandidate || !normFilter) return false
  if (normCandidate === normFilter) return true
  if (normFilter === '/') return normCandidate.startsWith('/')
  return normCandidate.startsWith(`${normFilter}/`)
}

function parseDaemonArtifactRecord(
  raw: unknown,
  sanitizeShellUrl: (raw: string | null | undefined) => string | null,
): OpenArtifactsArtifactCard | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.id !== 'string' ||
    typeof rec.url !== 'string' ||
    typeof rec.title !== 'string' ||
    typeof rec.type !== 'string' ||
    typeof rec.updatedAt !== 'string'
  ) {
    return null
  }
  const owner =
    rec.owner && typeof rec.owner === 'object'
      ? (rec.owner as Record<string, unknown>)
      : null
  const ownerHarness =
    owner && typeof owner.harness === 'string' && owner.harness.trim()
      ? owner.harness.trim()
      : null
  const ownerSession =
    owner &&
    typeof owner.session === 'string' &&
    owner.session.trim().length > 0
      ? owner.session.trim()
      : null
  const ownerWorkspace =
    owner && typeof owner.workspace === 'string' && owner.workspace.trim()
      ? owner.workspace.trim()
      : null
  const projectWorkspace =
    typeof rec.project === 'string' && rec.project.trim()
      ? rec.project.trim()
      : null
  const ownWorkspace = ownerWorkspace ?? projectWorkspace
  const root =
    typeof rec.root === 'string' && rec.root.trim().length > 0
      ? rec.root.trim()
      : null
  const remoteObj =
    rec.remote && typeof rec.remote === 'object'
      ? (rec.remote as Record<string, unknown>)
      : null
  const rawPublicUrl = typeof remoteObj?.url === 'string' ? remoteObj.url : null
  return {
    id: rec.id,
    url: rec.url,
    title: rec.title,
    type: rec.type,
    viewUrl: sanitizeShellUrl(
      typeof rec.view_url === 'string' ? rec.view_url : null,
    ),
    publicUrl:
      rawPublicUrl && isSafeExternalHttpUrl(rawPublicUrl) ? rawPublicUrl : null,
    thumbnail: sanitizeShellUrl(
      typeof rec.thumbnail === 'string' ? rec.thumbnail : null,
    ),
    updatedAt: rec.updatedAt,
    ...(root ? { root } : {}),
    ...(ownerHarness ? { ownerHarness } : {}),
    session: ownerSession,
    workspace: ownWorkspace,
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
    const parsed = parseDaemonArtifactRecord(raw, sanitizeShellUrl)
    if (parsed) cards.push(parsed)
  }
  return cards
}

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

function extractDaemonEnvelopeError(response: unknown): string | null {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return null
  }
  const rec = response as { code?: unknown; message?: unknown }
  if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
    return rec.message.trim()
  }
  if (typeof rec.code === 'string' && rec.code.trim().length > 0) {
    return `Daemon returned error code "${rec.code.trim()}"`
  }
  return null
}

/**
 * Enriches a live `artifacts/changed` report with authoritative `workspace` and
 * `root` from the daemon record when `harness-kit` stripped owner metadata for
 * an external CLI harness (such as `claude-code`, `codex`, `antigravity`, or `cli`).
 * Surfaces real daemon lookup failures explicitly instead of silently swallowing them.
 */
async function enrichArtifactReportFromDaemon(
  harness: Harness,
  report: OpenArtifactsArtifactReport,
  sanitizeShellUrl: (raw: string | null | undefined) => string | null,
  fetcher?: ArtifactRecordFetcher,
): Promise<ArtifactEnrichmentResult> {
  if (report.change === 'removed') return { report, error: null }
  if (report.ownerHarness && report.workspace && report.artifact.root) {
    return { report, error: null }
  }
  const state = harness.client.state
  if (!state || !harness.connected) return { report, error: null }
  try {
    const raw = fetcher
      ? await fetcher(harness, report.artifact.id)
      : await api<unknown>(state, LIBRARY_ARTIFACT_ROUTE, undefined, {
          query: { id: report.artifact.id },
          signal: AbortSignal.timeout(ENRICH_LOOKUP_TIMEOUT_MS),
        })
    if (isFakeDaemonUnsupportedResponse(raw)) return { report, error: null }
    const parsed = parseDaemonArtifactRecord(raw, sanitizeShellUrl)
    if (!parsed || parsed.id !== report.artifact.id) {
      const envelopeErr = extractDaemonEnvelopeError(raw)
      return {
        report,
        error: envelopeErr
          ? `Artifact metadata lookup failed: ${envelopeErr}`
          : 'Artifact metadata lookup returned a malformed record',
      }
    }
    return {
      error: null,
      report: {
        ...report,
        ownerHarness: parsed.ownerHarness ?? report.ownerHarness ?? null,
        session: parsed.session ?? report.session,
        workspace: parsed.workspace ?? report.workspace,
        artifact: {
          ...report.artifact,
          ...(parsed.root
            ? { root: parsed.root }
            : report.artifact.root !== undefined
              ? { root: report.artifact.root }
              : {}),
        },
      },
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    return {
      report,
      error: `Artifact metadata lookup failed: ${detail}`,
    }
  }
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
  const envelopeErr = extractDaemonEnvelopeError(response)
  if (envelopeErr) throw new Error(envelopeErr)
  throw new Error('Malformed Open Artifacts library response')
}

/** Hydrates and reconciles the artifact library cache while guarding against stale connection generations. */
export async function hydrateOpenArtifactsLibrary(
  harness: Harness,
  ctx: {
    artifacts: Map<string, OpenArtifactsArtifactCard>
    eventSeqById: Map<string, number>
    getEventSeq: () => number
    isCurrent: () => boolean
    sanitizeShellUrl: (raw: string | null | undefined) => string | null
    fetcher?: LibraryArtifactsFetcher
    log: (line: string) => void
  },
): Promise<{ settled: boolean; hydrationError?: string }> {
  let hydrationError: string | undefined
  try {
    const startSeq = ctx.getEventSeq()
    const result = await fetchHydratedArtifactCards(
      harness,
      ctx.sanitizeShellUrl,
      ctx.fetcher,
    )
    if (!ctx.isCurrent()) return { settled: false }
    if (result.kind === 'ok') {
      reconcileHydratedArtifacts(
        ctx.artifacts,
        result.cards,
        ctx.eventSeqById,
        startSeq,
      )
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    hydrationError = `Artifact library hydration failed: ${msg}`
    ctx.log(`open-artifacts hydrate: ${hydrationError}`)
  }
  return { settled: ctx.isCurrent(), hydrationError }
}

async function fetchHydratedArtifactCards(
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
function reconcileHydratedArtifacts(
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
      !workspaceMatches(card.workspace, filter.workspace) &&
      !workspaceMatches(card.root, filter.workspace)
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

function applyArtifactReportToCache(
  artifacts: Map<string, OpenArtifactsArtifactCard>,
  report: OpenArtifactsArtifactReport,
): OpenArtifactsArtifactReport {
  if (report.change === 'removed') {
    artifacts.delete(report.artifact.id)
    return report
  }
  const prev = artifacts.get(report.artifact.id)
  const mergedOwnerHarness =
    report.ownerHarness !== undefined
      ? report.ownerHarness
      : (prev?.ownerHarness ?? null)
  const mergedSession =
    report.session !== null
      ? report.session
      : report.ownerHarness === undefined
        ? (prev?.session ?? null)
        : null
  const mergedWorkspace = report.workspace ?? prev?.workspace ?? null
  const mergedRoot =
    report.artifact.root !== undefined
      ? report.artifact.root
      : prev?.root !== undefined
        ? prev.root
        : undefined
  const mergedReport: OpenArtifactsArtifactReport = {
    ...report,
    ...(mergedOwnerHarness !== null
      ? { ownerHarness: mergedOwnerHarness }
      : report.ownerHarness === null
        ? { ownerHarness: null }
        : {}),
    session: mergedSession,
    workspace: mergedWorkspace,
    artifact: {
      ...report.artifact,
      ...(mergedRoot !== undefined ? { root: mergedRoot } : {}),
    },
  }
  artifacts.set(report.artifact.id, {
    ...mergedReport.artifact,
    ...(mergedOwnerHarness !== null
      ? { ownerHarness: mergedOwnerHarness }
      : { ownerHarness: null }),
    session: mergedReport.session,
    workspace: mergedReport.workspace,
    ...(mergedReport.author !== undefined
      ? { author: mergedReport.author }
      : {}),
    ...(mergedReport.paths ? { paths: [...mergedReport.paths] } : {}),
  })
  return mergedReport
}

function needsArtifactReportEnrichment(
  report: OpenArtifactsArtifactReport,
): boolean {
  return (
    report.change !== 'removed' &&
    (report.ownerHarness == null ||
      report.workspace === null ||
      report.artifact.root == null)
  )
}

export async function processLiveArtifactReport(
  harness: Harness,
  rawReport: ArtifactReport,
  ctx: {
    artifacts: Map<string, OpenArtifactsArtifactCard>
    eventSeqById: Map<string, number>
    nextSeq: () => number
    isCurrent: () => boolean
    sanitizeShellUrl: (raw: string | null | undefined) => string | null
    fetcher?: ArtifactRecordFetcher
    onEmit: (report: OpenArtifactsArtifactReport) => void
    onEnrichError: (artifactId: string, error: string) => void
    onEnrichRecovered: () => void
  },
): Promise<void> {
  const clean = sanitizeArtifactReport(rawReport, ctx.sanitizeShellUrl)
  const seq = ctx.nextSeq()
  ctx.eventSeqById.set(clean.artifact.id, seq)
  const cached = applyArtifactReportToCache(ctx.artifacts, clean)
  if (!needsArtifactReportEnrichment(clean)) {
    ctx.onEmit(cached)
    return
  }
  const { report: enriched, error } = await enrichArtifactReportFromDaemon(
    harness,
    clean,
    ctx.sanitizeShellUrl,
    ctx.fetcher,
  )
  if (!ctx.isCurrent() || ctx.eventSeqById.get(enriched.artifact.id) !== seq) {
    return
  }
  const finalReport = applyArtifactReportToCache(ctx.artifacts, enriched)
  if (error) ctx.onEnrichError(enriched.artifact.id, error)
  else ctx.onEnrichRecovered()
  ctx.onEmit(finalReport)
}

function sanitizeArtifactReport(
  report: ArtifactReport,
  sanitizeShellUrl: (raw: string | null | undefined) => string | null,
): OpenArtifactsArtifactReport {
  return {
    ...(report.session ? { ownerHarness: OPEN_ARTIFACTS_HARNESS_NAME } : {}),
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
