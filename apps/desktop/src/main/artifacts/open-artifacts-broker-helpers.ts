/**
 * Pure broker payload mappers and bounded live-wake deduplication ledger
 * shared by `open-artifacts-broker.ts` and `open-artifacts-client.ts`.
 */

import type { HarnessClient, OpenRequest } from '@openartifactsai/harness-kit'
import type { OpenArtifactsNativeHarness } from '../../shared/open-artifacts.ts'
import type { HarnessWakeParams } from './open-artifacts-mappers.ts'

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

export function nativeBindingKey(
  harness: OpenArtifactsNativeHarness,
  sessionId: string,
): string {
  return `${harness}:${sessionId}`
}

export type RawHostOpenParams = {
  session?: string | null
  url?: string
  view_url?: string
  embed_url?: string
  view?: string
  title?: string
  remote?: { type?: unknown; origins?: unknown }
}

export function toBrokerOpenRequest(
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

export function parseBrokerRemote(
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

export type BrokerInbox = Awaited<ReturnType<HarnessClient['attach']>>['inbox']
export type BrokerInboxMessage = BrokerInbox[number]

export function toInboxWakeParams(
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
