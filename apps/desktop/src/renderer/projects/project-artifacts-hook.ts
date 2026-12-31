/**
 * Cohesive Artifacts & Intelligent UI hooks for Vela Projects v3:
 * - `useProjectMessageArtifacts`: unifies `discoverProjectMessageArtifacts`
 *   (inline fenced artifacts + previewable Library `attachedOutputs` + `2A`
 *   local-only Open Artifacts) with optional extra Library previews, feedback
 *   routing, and `vela.artifacts.revokeScope` cleanup.
 * - `useThreadDrilldownSessionArtifacts` & `useThreadDrilldownIntelligentUi`:
 *   wires `SessionArtifactsContext` (delegating to Thread Split Modal) and
 *   interactive `IntelligentUiContext` (`steerProjectThread` + scope disposal)
 *   for `ThreadDrilldown` `Session` mode.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptBinding,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  formatHerdrOpenArtifactsSession,
  type OpenArtifactsArtifactCard,
  type OpenArtifactsNativeBinding,
  type OpenArtifactsViewResult,
} from '../../shared/open-artifacts.ts'
import type { ProjectMessage } from '../../shared/projects.ts'
import {
  isBridgeTerminalAddress,
  type ProjectKey,
} from '../../shared/remote-hosts.ts'
import type { ArtifactFeedbackOutcome } from '../artifacts/artifact-context.tsx'
import {
  setSelectedArtifactForScope,
  useSelectedArtifactForScope,
} from '../artifacts/artifact-selection-store.ts'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import {
  isRemoteHerdrAddress,
  resolveHerdrNativeOpenArtifactsBinding,
} from '../artifacts/herdr-artifacts-hook.ts'
import {
  resolveOpenArtifactsHostId,
  useOpenArtifactsSession,
} from '../artifacts/open-artifacts-store.ts'
import {
  discoverProjectMessageArtifacts,
  type ProjectWorkspaceScope,
} from '../artifacts/project-message-artifacts.ts'
import {
  type SessionArtifactsState,
  useBuildSessionArtifactsContext,
  useSessionArtifacts,
} from '../artifacts/use-session-artifacts.ts'
import {
  type IntelligentUiContextValue,
  useIntelligentUiScopeCleanup,
} from '../intelligent-ui/index.ts'
import {
  boundIntelligentUiId,
  getClipboardCopyFn,
} from '../intelligent-ui/intelligent-ui-lifecycle.ts'
import { vela } from '../vela.ts'
import {
  getProjectMessageDraft,
  sendProjectMessageV3,
  setProjectMessageDraft,
} from './project-messages-store.ts'
import { steerProjectThread } from './projects-actions.ts'
import { shallowEqual, useProjectsSelector } from './projects-store.ts'

/** Merges extra Library artifacts without duplicating items already discovered in the stream. */
export function mergeProjectArtifactsWithExtras(
  discovered: readonly SessionArtifactItem[],
  extras?: readonly SessionArtifactItem[],
): SessionArtifactItem[] {
  if (!extras || extras.length === 0) return [...discovered]
  const seenIds = new Set(discovered.map((item) => item.id))
  const seenGroups = new Set(discovered.map((item) => item.groupKey))
  const merged = [...discovered]
  for (const extra of extras) {
    if (seenIds.has(extra.id) || seenGroups.has(extra.groupKey)) continue
    seenIds.add(extra.id)
    seenGroups.add(extra.groupKey)
    merged.push(extra)
  }
  return merged
}

/**
 * Resolves the active artifact ID within `artifacts`, preferring an exact ID match,
 * then matching an `extra` item's `groupKey` (latest revision), then falling back
 * to `fallbackId` or the latest artifact.
 */
export function resolveProjectActiveArtifactId(
  artifacts: readonly SessionArtifactItem[],
  requestedId: string | null | undefined,
  extra?: SessionArtifactItem | null,
  fallbackId?: string | null,
): string | null {
  if (artifacts.length === 0) return null
  if (requestedId && artifacts.some((item) => item.id === requestedId)) {
    return requestedId
  }
  if (extra) {
    const byGroup = [...artifacts]
      .reverse()
      .find((item) => item.groupKey === extra.groupKey)
    if (byGroup) return byGroup.id
  }
  if (fallbackId && artifacts.some((item) => item.id === fallbackId)) {
    return fallbackId
  }
  return artifacts.at(-1)?.id ?? null
}

/** True ONLY when Open Artifacts may safely attach to a local host Project terminal. */
export function isLocalOpenArtifactsEligible(
  isRemote: boolean,
  terminal: Pick<HerdrTerminal, 'address' | 'machine'> | undefined,
): terminal is Pick<HerdrTerminal, 'address' | 'machine'> {
  return Boolean(
    !isRemote &&
      terminal &&
      terminal.machine === null &&
      !isBridgeTerminalAddress(terminal.address) &&
      !isRemoteHerdrAddress(terminal.address),
  )
}

function useLocalProjectOpenArtifactsIdentity(
  isRemote: boolean,
  terminal: HerdrTerminal | undefined,
  binding: HerdrTranscriptBinding | undefined,
): {
  canUseLocalOa: boolean
  oaSessionKey: string | undefined
  nativeBinding: OpenArtifactsNativeBinding | undefined
} {
  const canUseLocalOa = isLocalOpenArtifactsEligible(isRemote, terminal)
  const oaSessionKey =
    canUseLocalOa && terminal
      ? formatHerdrOpenArtifactsSession(terminal.address)
      : undefined
  const resolvedBinding =
    canUseLocalOa && terminal
      ? resolveHerdrNativeOpenArtifactsBinding(
          binding,
          binding?.engine ?? terminal.engine,
        )
      : undefined
  const bindingHarness = resolvedBinding?.harness
  const bindingSessionId = resolvedBinding?.sessionId
  const nativeBinding = useMemo<OpenArtifactsNativeBinding | undefined>(
    () =>
      bindingHarness && bindingSessionId
        ? { harness: bindingHarness, sessionId: bindingSessionId }
        : undefined,
    [bindingHarness, bindingSessionId],
  )
  return { canUseLocalOa, oaSessionKey, nativeBinding }
}

/** Sends Artifact feedback directly to a Project Channel or Thread, drafting on offline/failure. */
export function createProjectMessageFeedbackSender(opts: {
  projectKey: ProjectKey
  target: 'channel' | string
  disabled: boolean
}): (
  text: string,
  mode?: 'send' | 'draft',
) => Promise<ArtifactFeedbackOutcome> {
  return async (text, mode = 'send') => {
    const body = text.trim()
    if (!body) return 'drafted'
    const draftKey = `${opts.projectKey}:${opts.target}`
    if (mode === 'send' && !opts.disabled) {
      try {
        await sendProjectMessageV3(opts.projectKey, opts.target, body)
        return 'sent'
      } catch {
        // Fall through to composer draft when messaging runtime is offline or unavailable.
      }
    }
    const existing = getProjectMessageDraft(draftKey)
    setProjectMessageDraft(draftKey, existing ? `${existing}\n\n${body}` : body)
    return 'drafted'
  }
}

function revokeArtifactScopeSafe(scope: string): void {
  const revokeScope =
    (typeof window !== 'undefined'
      ? window.vela?.artifacts?.revokeScope
      : undefined) ?? vela?.artifacts?.revokeScope
  if (typeof revokeScope === 'function') {
    void revokeScope(scope).catch(() => {})
  }
}

export type ProjectMessageArtifactsState = SessionArtifactsState & {
  /** Count of artifacts discovered from the conversation stream (excluding transient Library extras). */
  discoveredCount: number
}

export type UseProjectMessageArtifactsOptions = {
  scope: string
  projectKey: ProjectKey
  isRemote: boolean
  messages: readonly ProjectMessage[]
  terminal?: HerdrTerminal
  herdrTerminals?: readonly HerdrTerminal[]
  worktreePath?: string
  transcript?: HerdrTranscriptState<Message> | null
  workspaceCwd?: string
  title?: string
  attachOpenArtifacts?: boolean
  ownsScopeLifecycle?: boolean
  extraArtifacts?: readonly SessionArtifactItem[]
  panelOpen: boolean
  onOpenArtifact: (artifactId: string) => void
  onClosePanel: () => void
  onSendFeedback: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
}

/**
 * Builds a full `SessionArtifactsContextValue` for Project Main (`channel`) or
 * Project Thread (`<threadId>`) `Messages` streams, combining inline fenced
 * artifacts, previewable Library `attachedOutputs`, and `2A` local Open Artifacts.
 */
export function useProjectMessageArtifacts({
  scope,
  projectKey,
  isRemote,
  messages,
  terminal,
  herdrTerminals,
  worktreePath,
  transcript,
  workspaceCwd,
  title,
  attachOpenArtifacts = true,
  ownsScopeLifecycle = true,
  extraArtifacts,
  panelOpen,
  onOpenArtifact,
  onClosePanel,
  onSendFeedback,
}: UseProjectMessageArtifactsOptions): ProjectMessageArtifactsState {
  const { canUseLocalOa, oaSessionKey, nativeBinding } =
    useLocalProjectOpenArtifactsIdentity(
      isRemote,
      terminal,
      transcript?.binding,
    )

  const openArtifact = useCallback(
    (artifactId: string) => {
      if (artifactId) setSelectedArtifactForScope(scope, artifactId)
      onOpenArtifact(artifactId)
    },
    [scope, onOpenArtifact],
  )

  const openArtifactsRef = useRef<readonly OpenArtifactsArtifactCard[]>([])
  const handleHostOpen = useCallback(
    (request: OpenArtifactsViewResult) => {
      const resolvedId = resolveOpenArtifactsHostId(
        request.url,
        openArtifactsRef.current,
      )
      openArtifact(resolvedId ?? '')
    },
    [openArtifact],
  )

  const openArtifacts = useOpenArtifactsSession({
    oaSessionKey,
    nativeBinding,
    workspaceCwd,
    title,
    running: Boolean(
      terminal?.state === 'live' && terminal.status?.state === 'working',
    ),
    attachLifecycle: Boolean(
      canUseLocalOa && attachOpenArtifacts && terminal?.state === 'live',
    ),
    onHostOpen:
      canUseLocalOa && attachOpenArtifacts ? handleHostOpen : undefined,
  })
  openArtifactsRef.current = openArtifacts

  const projectScope = useProjectsSelector((snap) => {
    const detail = snap.detailsByKey[projectKey]
    return {
      repos: detail?.project.repos,
      threads: detail?.threads,
      libraryRootPath: detail?.libraryRootPath,
      linkedFolders: detail?.linkedFolders,
    }
  }, shallowEqual)

  const terminalWorkspaceTarget = useMemo(
    () =>
      terminal
        ? { kind: 'herdr' as const, address: terminal.address }
        : undefined,
    [terminal],
  )
  const effectiveTerminalCwd = useMemo(
    () =>
      (terminal?.foreground?.cwd || terminal?.cwd || '').trim() || undefined,
    [terminal?.foreground?.cwd, terminal?.cwd],
  )
  const worktreePaths = useMemo(() => {
    const list: Array<{ path: string; machine?: string | null }> = []
    for (const thread of projectScope.threads ?? []) {
      if (thread.worktreePath?.trim()) {
        list.push({ path: thread.worktreePath, machine: thread.machine })
      }
    }
    return list
  }, [projectScope.threads])
  const workspaceScopes = useMemo<ProjectWorkspaceScope[]>(() => {
    const scopes: ProjectWorkspaceScope[] = []
    if (terminal && effectiveTerminalCwd) {
      scopes.push({
        rootPath: effectiveTerminalCwd,
        target: { kind: 'herdr', address: terminal.address },
        machine: terminal.machine,
      })
    }
    if (projectScope.threads?.length) {
      const byAddr = new Map<string, HerdrTerminal>()
      for (const item of herdrTerminals ?? []) {
        byAddr.set(item.address, item)
      }
      for (const thread of projectScope.threads) {
        const live = byAddr.get(thread.terminalAddress)
        const root = (
          live?.foreground?.cwd ||
          live?.cwd ||
          thread.worktreePath ||
          thread.cwd ||
          ''
        ).trim()
        if (!root) continue
        scopes.push({
          rootPath: root,
          target: { kind: 'herdr', address: thread.terminalAddress },
          machine: live ? live.machine : thread.machine,
        })
      }
    }
    return scopes
  }, [terminal, effectiveTerminalCwd, projectScope.threads, herdrTerminals])

  const discovered = useMemo(
    () =>
      discoverProjectMessageArtifacts(messages, {
        projectKey,
        isRemote,
        libraryRootPath: projectScope.libraryRootPath,
        linkedFolders: projectScope.linkedFolders,
        repos: projectScope.repos,
        worktreePath,
        worktreePaths,
        workspaceTarget: terminalWorkspaceTarget,
        workspaceCwd: effectiveTerminalCwd ?? workspaceCwd,
        workspaceScopes,
        openArtifacts: canUseLocalOa ? openArtifacts : [],
        openArtifactsSessionKey: oaSessionKey,
        openArtifactsNativeBinding: nativeBinding,
        sessionMessages: canUseLocalOa ? transcript?.messages : undefined,
      }),
    [
      messages,
      projectKey,
      isRemote,
      projectScope.libraryRootPath,
      projectScope.linkedFolders,
      projectScope.repos,
      worktreePath,
      worktreePaths,
      terminalWorkspaceTarget,
      effectiveTerminalCwd,
      workspaceCwd,
      workspaceScopes,
      canUseLocalOa,
      openArtifacts,
      oaSessionKey,
      nativeBinding,
      transcript?.messages,
    ],
  )

  const artifacts = useMemo(
    () => mergeProjectArtifactsWithExtras(discovered, extraArtifacts),
    [discovered, extraArtifacts],
  )

  const storedActiveId = useSelectedArtifactForScope(scope)
  const activeArtifactId = useMemo(
    () =>
      resolveProjectActiveArtifactId(
        artifacts,
        storedActiveId,
        extraArtifacts?.[0],
      ),
    [artifacts, storedActiveId, extraArtifacts],
  )

  useEffect(() => {
    if (!ownsScopeLifecycle) return
    return () => {
      revokeArtifactScopeSafe(scope)
    }
  }, [scope, ownsScopeLifecycle])

  const { selectArtifact, contextValue } = useBuildSessionArtifactsContext({
    scope,
    artifacts,
    activeArtifactId,
    workspaceCwd,
    isLocalWorkspace: !isRemote,
    panelOpen,
    openArtifact,
    onClosePanel,
    onSendFeedback,
    includeNonInlineMermaidCards: true,
  })

  return {
    artifacts,
    count: artifacts.length,
    discoveredCount: discovered.length,
    activeArtifactId,
    selectArtifact,
    contextValue,
  }
}

/**
 * Provides `SessionArtifactsContext` for `ThreadDrilldown` `Session` mode so
 * clicking any Artifact card, Mermaid `Open`, or Open Artifacts card launches
 * the unified Thread Split Modal instead of degrading to raw code or no-ops.
 */
export function useThreadDrilldownSessionArtifacts({
  projectSlug,
  threadId,
  threadTitle,
  isRemote,
  terminal,
  effectiveTerminal,
  transcriptState,
  attachOpenArtifacts,
  onOpenArtifact,
  onSendFeedback,
}: {
  projectSlug: string
  threadId: string
  threadTitle: string
  isRemote: boolean
  terminal?: HerdrTerminal
  effectiveTerminal: HerdrTerminal
  transcriptState: HerdrTranscriptState<Message>
  attachOpenArtifacts: boolean
  onOpenArtifact: (artifactId: string, item?: SessionArtifactItem) => void
  onSendFeedback: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
}): SessionArtifactsState {
  const { canUseLocalOa, oaSessionKey, nativeBinding } =
    useLocalProjectOpenArtifactsIdentity(
      isRemote,
      terminal,
      transcriptState.binding,
    )
  const workspaceTarget = useMemo(
    () => ({ kind: 'herdr' as const, address: effectiveTerminal.address }),
    [effectiveTerminal.address],
  )

  const artifactsRef = useRef<readonly SessionArtifactItem[]>([])
  const handleOpenPanel = useCallback(
    (artifactId?: string) => {
      const targetId = artifactId || artifactsRef.current.at(-1)?.id || ''
      const matched = targetId
        ? artifactsRef.current.find((item) => item.id === targetId)
        : undefined
      onOpenArtifact(targetId, matched)
    },
    [onOpenArtifact],
  )
  const noopClose = useCallback(() => {}, [])

  const state = useSessionArtifacts({
    scope: `project-thread-session:${projectSlug}:${threadId}`,
    messages: transcriptState.messages,
    workspaceTarget,
    workspaceCwd: effectiveTerminal.cwd,
    isLocalWorkspace: canUseLocalOa,
    openArtifactsSessionKey: oaSessionKey,
    openArtifactsNativeBinding: nativeBinding,
    openArtifactsTitle: threadTitle,
    openArtifactsRunning: Boolean(
      terminal?.state === 'live' && terminal.status?.state === 'working',
    ),
    attachOpenArtifacts: Boolean(
      canUseLocalOa && attachOpenArtifacts && terminal?.state === 'live',
    ),
    ownsScopeLifecycle: false,
    panelOpen: false,
    onOpenPanel: handleOpenPanel,
    onClosePanel: noopClose,
    onSendFeedback,
  })
  artifactsRef.current = state.artifacts
  return state
}

async function copyClipboardText(text: string): Promise<void> {
  const copy = getClipboardCopyFn()
  if (!copy) throw new Error('Clipboard bridge unavailable')
  await copy(text)
}

/**
 * Interactive `IntelligentUiContext` for `ThreadDrilldown` `Session` mode:
 * routes `sendToAgent` directly to `steerProjectThread` and cleans up its
 * QuickJS sandbox scope on switch or unmount via `useIntelligentUiScopeCleanup`.
 */
export function useThreadDrilldownIntelligentUi({
  projectSlug,
  threadId,
  disabled,
  onAfterSteer,
}: {
  projectSlug: string
  threadId: string
  disabled: boolean
  onAfterSteer?: () => void
}): IntelligentUiContextValue {
  const scope = useMemo(
    () =>
      boundIntelligentUiId(`project-thread-session:${projectSlug}:${threadId}`),
    [projectSlug, threadId],
  )
  useIntelligentUiScopeCleanup(scope)

  const inFlightRef = useRef(false)
  const onAfterSteerRef = useRef(onAfterSteer)
  onAfterSteerRef.current = onAfterSteer

  const sendToAgent = useCallback(
    async (text: string): Promise<void> => {
      if (disabled || inFlightRef.current) {
        throw new Error('Thread cannot accept steering messages right now')
      }
      const body = text.trim()
      if (!body) return
      inFlightRef.current = true
      try {
        await steerProjectThread(projectSlug, threadId, body)
        onAfterSteerRef.current?.()
      } finally {
        inFlightRef.current = false
      }
    },
    [projectSlug, threadId, disabled],
  )

  return useMemo<IntelligentUiContextValue>(
    () => ({
      scope,
      sendToAgent: disabled ? undefined : sendToAgent,
      copyText: copyClipboardText,
      disabled,
    }),
    [scope, disabled, sendToAgent],
  )
}
