/**
 * Lazy shared renderer store and React hooks for `window.vela.openArtifacts`.
 *
 * Design invariants:
 * - Zero IPC/errors when `window.vela.openArtifacts` is absent, offline, or disabled.
 * - Single shared event subscription across active chats and Settings › Artifacts.
 * - Session attach/detach lifecycle bound strictly to the owning session mount.
 * - Turn-time `prependActiveOpenArtifactContext` is bounded (800ms), fails open to raw
 *   user text, and injects ONLY into the user turn message (never the system prompt).
 */

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  type OpenArtifactsArtifactCard,
  type OpenArtifactsBridge,
  type OpenArtifactsEvent,
  type OpenArtifactsSessionCaller,
  type OpenArtifactsShellEvent,
  type OpenArtifactsStatus,
  type OpenArtifactsViewResult,
  parseOpenArtifactsSession,
} from '../../shared/open-artifacts.ts'
import { vela } from '../vela.ts'

const CONTEXT_TIMEOUT_MS = 800

const DEFAULT_STATUS: OpenArtifactsStatus = {
  state: 'offline',
  version: null,
  daemonUrl: null,
  features: [],
  embedOrigins: [],
}

type OpenArtifactsStoreSnapshot = {
  status: OpenArtifactsStatus
  cards: readonly OpenArtifactsArtifactCard[]
  initialized: boolean
}

type ShellEventListener = (view: string, event: OpenArtifactsShellEvent) => void
type HostOpenListener = (request: OpenArtifactsViewResult) => void

let snapshot: OpenArtifactsStoreSnapshot = {
  status: DEFAULT_STATUS,
  cards: [],
  initialized: false,
}
let started = false
let unsubscribeIpc: (() => void) | null = null
let activeBridge: OpenArtifactsBridge | null = null
let refreshGeneration = 0

const storeListeners = new Set<() => void>()
const shellListeners = new Set<ShellEventListener>()
const hostOpenListeners = new Set<HostOpenListener>()
const activeUrlByScope = new Map<string, string>()

function getBridge(): OpenArtifactsBridge | null {
  const candidate = (vela as { openArtifacts?: OpenArtifactsBridge } | null)
    ?.openArtifacts
  if (
    !candidate ||
    typeof candidate.getStatus !== 'function' ||
    typeof candidate.listArtifacts !== 'function' ||
    typeof candidate.onEvent !== 'function'
  ) {
    return null
  }
  return candidate
}

function emit(): void {
  for (const listener of storeListeners) listener()
}

function sortCards(
  cards: readonly OpenArtifactsArtifactCard[],
): OpenArtifactsArtifactCard[] {
  return [...cards].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

function applyArtifactReport(
  cards: readonly OpenArtifactsArtifactCard[],
  report: Extract<OpenArtifactsEvent, { type: 'artifact' }>['report'],
): OpenArtifactsArtifactCard[] {
  if (report.change === 'removed') {
    return cards.filter(
      (item) =>
        item.id !== report.artifact.id && item.url !== report.artifact.url,
    )
  }
  const nextCard: OpenArtifactsArtifactCard = {
    ...report.artifact,
    session: report.session,
    workspace: report.workspace,
    ...(report.author ? { author: report.author } : {}),
    ...(report.paths ? { paths: [...report.paths] } : {}),
  }
  const filtered = cards.filter(
    (item) => item.id !== nextCard.id && item.url !== nextCard.url,
  )
  filtered.push(nextCard)
  return sortCards(filtered)
}

function refreshCards(bridge: OpenArtifactsBridge): void {
  const gen = ++refreshGeneration
  void bridge
    .listArtifacts()
    .then((listed) => {
      if (
        activeBridge !== bridge ||
        gen !== refreshGeneration ||
        snapshot.status.state !== 'connected'
      ) {
        return
      }
      snapshot = {
        ...snapshot,
        cards: sortCards(listed),
        initialized: true,
      }
      emit()
    })
    .catch(() => {
      // Keep last known card list on transient fetch failures.
    })
}

function handleEvent(bridge: OpenArtifactsBridge, event: OpenArtifactsEvent) {
  if (activeBridge !== bridge) return
  switch (event.type) {
    case 'status': {
      const prevStatus = snapshot.status
      const becameConnected =
        event.status.state === 'connected' && prevStatus.state !== 'connected'
      const recoveredFromError =
        event.status.state === 'connected' &&
        Boolean(prevStatus.error) &&
        !event.status.error
      if (event.status.state !== 'connected') refreshGeneration += 1
      snapshot = {
        ...snapshot,
        status: event.status,
        cards: event.status.state === 'connected' ? snapshot.cards : [],
        initialized: true,
      }
      emit()
      if (becameConnected || recoveredFromError) refreshCards(bridge)
      return
    }
    case 'artifact': {
      // Advance refreshGeneration so an older in-flight listArtifacts() cannot clobber a fresher live event.
      refreshGeneration += 1
      snapshot = {
        ...snapshot,
        cards: applyArtifactReport(snapshot.cards, event.report),
        initialized: true,
      }
      emit()
      return
    }
    case 'open': {
      const targetId = resolveOpenArtifactsHostId(
        event.request.url,
        snapshot.cards,
      )
      const known =
        targetId !== null &&
        snapshot.cards.some(
          (card) =>
            card.url === event.request.url || `oa:${card.id}` === targetId,
        )
      if (!known) refreshCards(bridge)
      for (const listener of hostOpenListeners) listener(event.request)
      return
    }
    case 'shell': {
      for (const listener of shellListeners) {
        listener(event.view, event.event)
      }
      return
    }
    case 'embed_origins': {
      snapshot = {
        ...snapshot,
        status: {
          ...snapshot.status,
          embedOrigins: [...event.origins],
        },
      }
      emit()
      return
    }
    case 'view_context':
      return
  }
}

function ensureStarted(): void {
  const bridge = getBridge()
  if (!bridge) {
    if (!snapshot.initialized) {
      snapshot = { status: DEFAULT_STATUS, cards: [], initialized: true }
    }
    return
  }
  if (started && activeBridge === bridge) return
  unsubscribeIpc?.()
  activeBridge = bridge
  started = true
  unsubscribeIpc = bridge.onEvent((event) => handleEvent(bridge, event))

  void bridge
    .getStatus()
    .then((status) => {
      if (activeBridge !== bridge) return
      snapshot = { ...snapshot, status, initialized: true }
      emit()
      if (status.state === 'connected') {
        refreshCards(bridge)
      }
    })
    .catch(() => {
      if (activeBridge !== bridge) return
      snapshot = { status: DEFAULT_STATUS, cards: [], initialized: true }
      emit()
    })
}

function subscribeStore(listener: () => void): () => void {
  ensureStarted()
  storeListeners.add(listener)
  return () => {
    storeListeners.delete(listener)
  }
}

function getSnapshot(): OpenArtifactsStoreSnapshot {
  return snapshot
}

/**
 * Triggers a manual daemon reconnect (or start) via `window.vela.openArtifacts.reconnect`,
 * updates store status immediately, and forces a card refresh whenever connected so
 * recovery from hydration errors refreshes cards even if `state` remained `'connected'`.
 */
export async function reconnectOpenArtifacts(
  start: boolean,
): Promise<OpenArtifactsStatus | undefined> {
  ensureStarted()
  const bridge = getBridge()
  if (!bridge || typeof bridge.reconnect !== 'function') return undefined
  const nextStatus = await bridge.reconnect(start ? { start: true } : undefined)
  if (activeBridge === bridge) {
    snapshot = {
      ...snapshot,
      status: nextStatus,
      cards: nextStatus.state === 'connected' ? snapshot.cards : [],
      initialized: true,
    }
    emit()
    if (nextStatus.state === 'connected') {
      refreshCards(bridge)
    }
  }
  return nextStatus
}

/**
 * Resolves a daemon `open` request URL (e.g. `open-artifacts://artifact/<id>?slide=2#top`)
 * to its unified `oa:<id>` artifact ID, matching exact known card URLs first and stripping
 * query/hash fragments before reading the trailing path segment.
 */
export function resolveOpenArtifactsHostId(
  requestUrl: string,
  cards: readonly OpenArtifactsArtifactCard[],
): string | null {
  const matched = cards.find((card) => card.url === requestUrl)
  if (matched) return `oa:${matched.id}`
  const withoutQueryOrHash = requestUrl.split(/[?#]/, 1)[0] ?? ''
  const idSegment = withoutQueryOrHash.split('/').filter(Boolean).at(-1)
  return idSegment ? `oa:${idSegment}` : null
}

/** Subscribes to live Open Artifacts daemon connection status and synced card count. */
export function useOpenArtifactsStatus(): OpenArtifactsStoreSnapshot {
  return useSyncExternalStore(subscribeStore, getSnapshot, getSnapshot)
}

/** Subscribes to Open Artifacts shell events for mounted embed views. */
export function subscribeOpenArtifactsShellEvents(
  listener: ShellEventListener,
): () => void {
  ensureStarted()
  shellListeners.add(listener)
  return () => {
    shellListeners.delete(listener)
  }
}

function normalizePath(raw?: string | null): string {
  if (!raw) return ''
  const clean = raw.replaceAll('\\', '/').trim()
  if (clean === '/') return '/'
  return clean.replace(/\/+$/, '')
}

function workspacePathMatches(
  candidate: string | null | undefined,
  workspaceCwd: string | undefined,
): boolean {
  const normCandidate = normalizePath(candidate)
  const normCwd = normalizePath(workspaceCwd)
  if (!normCandidate || !normCwd) return false
  if (normCandidate === normCwd) return true
  if (normCwd === '/') return normCandidate.startsWith('/')
  return normCandidate.startsWith(`${normCwd}/`)
}

export function matchesOpenArtifactsSessionFilter(
  card: OpenArtifactsArtifactCard,
  oaSessionKey?: string,
  workspaceCwd?: string,
): boolean {
  if (oaSessionKey && card.session === oaSessionKey) return true
  // Cards owned by a different Vela/Herdr session stay strictly isolated to that session.
  if (card.session && parseOpenArtifactsSession(card.session)) return false
  // Unowned cards and cards from external CLI harnesses (claude-code, codex, agy, cli)
  // match the active session when their workspace or artifact root lies inside `workspaceCwd`.
  return (
    workspacePathMatches(card.workspace, workspaceCwd) ||
    workspacePathMatches(card.root, workspaceCwd)
  )
}

/**
 * Attaches an active Herdr or Vela Project session to the local Open Artifacts
 * daemon when connected, tracks session status, routes daemon `open` events, and
 * returns session-scoped Open Artifact cards.
 */
export function useOpenArtifactsSession(options: {
  oaSessionKey?: string
  workspaceCwd?: string
  title?: string
  running?: boolean
  attachLifecycle: boolean
  onHostOpen?: (request: OpenArtifactsViewResult) => void
}): readonly OpenArtifactsArtifactCard[] {
  const {
    oaSessionKey,
    workspaceCwd,
    title,
    running = false,
    attachLifecycle,
    onHostOpen,
  } = options
  const state = useOpenArtifactsStatus()
  const isConnected = state.status.state === 'connected'
  const onHostOpenRef = useRef(onHostOpen)
  onHostOpenRef.current = onHostOpen
  const titleRef = useRef(title)
  titleRef.current = title
  const runningRef = useRef(running)
  runningRef.current = running

  // Attach when connected and detach cleanly on session switch / unmount.
  useEffect(() => {
    if (!attachLifecycle || !oaSessionKey || !isConnected) return
    const bridge = getBridge()
    if (!bridge || typeof bridge.attachSession !== 'function') return

    const caller: OpenArtifactsSessionCaller = {
      session: oaSessionKey,
      ...(workspaceCwd ? { workspace: workspaceCwd } : {}),
    }
    let active = true

    void bridge
      .attachSession(caller, {
        ...(titleRef.current ? { title: titleRef.current } : {}),
        status: runningRef.current ? 'running' : 'idle',
      })
      .then(() => {
        if (active) refreshCards(bridge)
      })
      .catch(() => {
        // Silent graceful degradation if daemon drops mid-attach.
      })

    return () => {
      active = false
      if (typeof bridge.detachSession === 'function') {
        void bridge.detachSession(caller).catch(() => {})
      }
    }
  }, [attachLifecycle, oaSessionKey, workspaceCwd, isConnected])

  // Sync running/idle status updates while attached.
  useEffect(() => {
    if (!attachLifecycle || !oaSessionKey || !isConnected) return
    const bridge = getBridge()
    if (!bridge || typeof bridge.setSessionStatus !== 'function') return
    const caller: OpenArtifactsSessionCaller = {
      session: oaSessionKey,
      ...(workspaceCwd ? { workspace: workspaceCwd } : {}),
    }
    void bridge
      .setSessionStatus(caller, running ? 'running' : 'idle')
      .catch(() => {})
  }, [attachLifecycle, oaSessionKey, workspaceCwd, isConnected, running])

  // Listen for daemon-initiated `open` requests targeting this session.
  useEffect(() => {
    if (!oaSessionKey) return
    const listener: HostOpenListener = (request) => {
      if (request.session && request.session !== oaSessionKey) return
      if (!request.session && !attachLifecycle) return
      onHostOpenRef.current?.(request)
    }
    hostOpenListeners.add(listener)
    return () => {
      hostOpenListeners.delete(listener)
    }
  }, [oaSessionKey, attachLifecycle])

  return useMemo(() => {
    if (!isConnected || !oaSessionKey || state.cards.length === 0) return []
    return state.cards.filter((card) =>
      matchesOpenArtifactsSessionFilter(card, oaSessionKey, workspaceCwd),
    )
  }, [isConnected, oaSessionKey, workspaceCwd, state.cards])
}

/** Records the currently displayed Open Artifact URL for a session scope so user turns can include its selection context. */
export function setActiveOpenArtifactForScope(
  scope: string,
  url: string | null,
): void {
  if (url) activeUrlByScope.set(scope, url)
  else activeUrlByScope.delete(scope)
}

/**
 * Queries `openArtifacts.getContext` for the active Open Artifact in `scope` and
 * prepends `promptBlock` to the user turn text (NEVER modifying system prompts).
 * Fails open to raw `text` immediately when offline or after 800ms.
 */
export async function prependActiveOpenArtifactContext(
  scope: string,
  text: string,
  caller: OpenArtifactsSessionCaller,
): Promise<string> {
  const activeUrl = activeUrlByScope.get(scope)
  if (!activeUrl || !text.trim()) return text
  const bridge = getBridge()
  if (
    !bridge ||
    snapshot.status.state !== 'connected' ||
    typeof bridge.getContext !== 'function'
  ) {
    return text
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      bridge.getContext(activeUrl, caller).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CONTEXT_TIMEOUT_MS)
      }),
    ])
    const block = result?.promptBlock?.trim()
    if (!block) return text
    return `${block}\n\n${text}`
  } catch {
    return text
  } finally {
    if (timer) clearTimeout(timer)
  }
}
