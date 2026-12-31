/**
 * Cohesive Artifacts & Intelligent UI hooks for Vela Projects v3:
 * - `useProjectMessageArtifacts`: inline fenced artifacts + previewable
 *   Library `attachedOutputs` + `2A` local Open Artifacts + scope cleanup.
 * - `resolveDualModeArtifactsStage` & `useProjectDualArtifactsState`: unified
 *   Messages/Session artifact panel/modal bridge shared by `ProjectMainPane`
 *   and `ThreadFullscreenDialog`.
 * - `useThreadDrilldownSessionArtifacts` & `useThreadDrilldownIntelligentUi`:
 *   drawer `Session` mode Artifact & IUI bindings.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import type {
  ArtifactFeedbackOutcome,
  SessionArtifactsContextValue,
} from '../artifacts/artifact-context.tsx'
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
  if (!extras?.length) return [...discovered]
  const seenIds = new Set(discovered.map((i) => i.id))
  const seenGroups = new Set(discovered.map((i) => i.groupKey))
  const merged = [...discovered]
  for (const extra of extras) {
    if (seenIds.has(extra.id) || seenGroups.has(extra.groupKey)) continue
    seenIds.add(extra.id)
    seenGroups.add(extra.groupKey)
    merged.push(extra)
  }
  return merged
}

/** Resolves the active artifact ID: exact match -> extra groupKey -> fallback -> latest. */
export function resolveProjectActiveArtifactId(
  artifacts: readonly SessionArtifactItem[],
  requestedId: string | null | undefined,
  extra?: SessionArtifactItem | null,
  fallbackId?: string | null,
): string | null {
  if (!artifacts.length) return null
  if (requestedId && artifacts.some((i) => i.id === requestedId)) {
    return requestedId
  }
  if (extra) {
    const byGroup = [...artifacts]
      .reverse()
      .find((i) => i.groupKey === extra.groupKey)
    if (byGroup) return byGroup.id
  }
  if (fallbackId && artifacts.some((i) => i.id === fallbackId)) {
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
) {
  const canUseLocalOa = isLocalOpenArtifactsEligible(isRemote, terminal)
  const oaSessionKey =
    canUseLocalOa && terminal
      ? formatHerdrOpenArtifactsSession(terminal.address)
      : undefined
  const resolved =
    canUseLocalOa && terminal
      ? resolveHerdrNativeOpenArtifactsBinding(
          binding,
          binding?.engine ?? terminal.engine,
        )
      : undefined
  const nativeBinding = useMemo<OpenArtifactsNativeBinding | undefined>(
    () =>
      resolved?.harness && resolved.sessionId
        ? { harness: resolved.harness, sessionId: resolved.sessionId }
        : undefined,
    [resolved?.harness, resolved?.sessionId],
  )
  const isRunning = Boolean(
    terminal?.state === 'live' && terminal.status?.state === 'working',
  )
  return { canUseLocalOa, oaSessionKey, nativeBinding, isRunning }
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

export type ProjectMessageArtifactsState = SessionArtifactsState & {
  discoveredCount: number
}

export function useProjectMessageArtifacts(opts: {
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
}): ProjectMessageArtifactsState {
  const { scope, projectKey, isRemote, terminal, onOpenArtifact } = opts
  const attachOa = opts.attachOpenArtifacts ?? true
  const ownsScope = opts.ownsScopeLifecycle ?? true
  const { canUseLocalOa, oaSessionKey, nativeBinding, isRunning } =
    useLocalProjectOpenArtifactsIdentity(
      isRemote,
      terminal,
      opts.transcript?.binding,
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
    (req: OpenArtifactsViewResult) => {
      openArtifact(
        resolveOpenArtifactsHostId(req.url, openArtifactsRef.current) ?? '',
      )
    },
    [openArtifact],
  )

  const openArtifacts = useOpenArtifactsSession({
    oaSessionKey,
    nativeBinding,
    workspaceCwd: opts.workspaceCwd,
    title: opts.title,
    running: isRunning,
    attachLifecycle: Boolean(
      canUseLocalOa && attachOa && terminal?.state === 'live',
    ),
    onHostOpen: canUseLocalOa && attachOa ? handleHostOpen : undefined,
  })
  openArtifactsRef.current = openArtifacts

  const projectScope = useProjectsSelector((snap) => {
    const d = snap.detailsByKey[projectKey]
    return {
      repos: d?.project.repos,
      threads: d?.threads,
      libraryRootPath: d?.libraryRootPath,
      linkedFolders: d?.linkedFolders,
    }
  }, shallowEqual)

  const terminalWorkspaceTarget = useMemo(
    () =>
      terminal
        ? { kind: 'herdr' as const, address: terminal.address }
        : undefined,
    [terminal],
  )
  const effectiveTerminalCwd =
    (terminal?.foreground?.cwd || terminal?.cwd || '').trim() || undefined

  const { worktreePaths, workspaceScopes } = useMemo(() => {
    const wtList: Array<{ path: string; machine?: string | null }> = []
    const scopes: ProjectWorkspaceScope[] = []
    if (terminal && effectiveTerminalCwd) {
      scopes.push({
        rootPath: effectiveTerminalCwd,
        target: { kind: 'herdr', address: terminal.address },
        machine: terminal.machine,
      })
    }
    const byAddr = new Map(
      (opts.herdrTerminals ?? []).map((item) => [item.address, item]),
    )
    for (const thread of projectScope.threads ?? []) {
      if (thread.worktreePath?.trim()) {
        wtList.push({ path: thread.worktreePath, machine: thread.machine })
      }
      const live = byAddr.get(thread.terminalAddress)
      const root = (
        live?.foreground?.cwd ||
        live?.cwd ||
        thread.worktreePath ||
        thread.cwd ||
        ''
      ).trim()
      if (root) {
        scopes.push({
          rootPath: root,
          target: { kind: 'herdr', address: thread.terminalAddress },
          machine: live ? live.machine : thread.machine,
        })
      }
    }
    return { worktreePaths: wtList, workspaceScopes: scopes }
  }, [
    terminal,
    effectiveTerminalCwd,
    projectScope.threads,
    opts.herdrTerminals,
  ])

  const discovered = useMemo(
    () =>
      discoverProjectMessageArtifacts(opts.messages, {
        projectKey,
        isRemote,
        libraryRootPath: projectScope.libraryRootPath,
        linkedFolders: projectScope.linkedFolders,
        repos: projectScope.repos,
        worktreePath: opts.worktreePath,
        worktreePaths,
        workspaceTarget: terminalWorkspaceTarget,
        workspaceCwd: effectiveTerminalCwd ?? opts.workspaceCwd,
        workspaceScopes,
        openArtifacts: canUseLocalOa ? openArtifacts : [],
        openArtifactsSessionKey: oaSessionKey,
        openArtifactsNativeBinding: nativeBinding,
        sessionMessages: canUseLocalOa ? opts.transcript?.messages : undefined,
      }),
    [
      opts.messages,
      projectKey,
      isRemote,
      projectScope,
      opts.worktreePath,
      worktreePaths,
      terminalWorkspaceTarget,
      effectiveTerminalCwd,
      opts.workspaceCwd,
      workspaceScopes,
      canUseLocalOa,
      openArtifacts,
      oaSessionKey,
      nativeBinding,
      opts.transcript?.messages,
    ],
  )

  const artifacts = useMemo(
    () => mergeProjectArtifactsWithExtras(discovered, opts.extraArtifacts),
    [discovered, opts.extraArtifacts],
  )
  const storedActiveId = useSelectedArtifactForScope(scope)
  const activeArtifactId = useMemo(
    () =>
      resolveProjectActiveArtifactId(
        artifacts,
        storedActiveId,
        opts.extraArtifacts?.[0],
      ),
    [artifacts, storedActiveId, opts.extraArtifacts],
  )

  useEffect(() => {
    if (!ownsScope) return
    return () => {
      const revoke =
        (typeof window !== 'undefined'
          ? window.vela?.artifacts?.revokeScope
          : undefined) ?? vela?.artifacts?.revokeScope
      if (typeof revoke === 'function') void revoke(scope).catch(() => {})
    }
  }, [scope, ownsScope])

  const { selectArtifact, contextValue } = useBuildSessionArtifactsContext({
    scope,
    artifacts,
    activeArtifactId,
    workspaceCwd: opts.workspaceCwd,
    isLocalWorkspace: !isRemote,
    panelOpen: opts.panelOpen,
    openArtifact,
    onClosePanel: opts.onClosePanel,
    onSendFeedback: opts.onSendFeedback,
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

/** Resolves unified Messages/Session artifact panel items, active ID, scope & feedback sender. */
export function resolveDualModeArtifactsStage(opts: {
  mode: 'messages' | 'session'
  panelOpen: boolean
  requestedArtifactId: string | null
  extraArtifact: SessionArtifactItem | null
  messagesArtifacts: {
    artifacts: readonly SessionArtifactItem[]
    activeArtifactId: string | null
    contextValue: SessionArtifactsContextValue
  }
  sessionArtifactsCtx: SessionArtifactsContextValue | null
  includeRequestedFromMessages?: boolean
}) {
  const { sessionArtifactsCtx: sessionCtx, messagesArtifacts: msgArt } = opts
  const useSession = opts.mode === 'session' && sessionCtx !== null
  const sessionExtras: SessionArtifactItem[] = opts.extraArtifact
    ? [opts.extraArtifact]
    : []
  if (
    useSession &&
    opts.includeRequestedFromMessages &&
    opts.requestedArtifactId
  ) {
    const fromMsg = msgArt.artifacts.find(
      (i) => i.id === opts.requestedArtifactId,
    )
    if (fromMsg) sessionExtras.push(fromMsg)
  }
  const artifacts = useSession
    ? mergeProjectArtifactsWithExtras(sessionCtx.artifacts, sessionExtras)
    : msgArt.artifacts
  const activeArtifactId = resolveProjectActiveArtifactId(
    artifacts,
    opts.requestedArtifactId,
    opts.extraArtifact,
    useSession ? sessionCtx.activeArtifactId : msgArt.activeArtifactId,
  )
  const activeItem = artifacts.find((i) => i.id === activeArtifactId) ?? null
  const useSessionScope = Boolean(
    useSession &&
      activeArtifactId &&
      (opts.includeRequestedFromMessages
        ? sessionCtx.artifacts.some((i) => i.id === activeArtifactId)
        : activeItem?.source.kind !== 'project-library'),
  )
  return {
    useSession,
    artifacts,
    activeArtifactId,
    effectiveOpen: opts.panelOpen && artifacts.length > 0,
    scope: useSessionScope ? sessionCtx!.scope : msgArt.contextValue.scope,
    onSendFeedback: useSession
      ? sessionCtx.sendFeedbackToChat
      : msgArt.contextValue.sendFeedbackToChat,
  }
}

/** Shared Messages/Session artifact panel state bridge for `ProjectMainPane` and `ThreadFullscreenDialog`. */
export function useProjectDualArtifactsState(opts?: {
  initialOpen?: boolean
  initialArtifactId?: string | null
  initialExtra?: SessionArtifactItem | null
  preserveSessionExtra?: boolean
}) {
  const preserveExtra = opts?.preserveSessionExtra ?? false
  const [panel, setPanel] = useState<{
    open: boolean
    requestedId: string | null
    extra: SessionArtifactItem | null
  }>({
    open: Boolean(opts?.initialOpen),
    requestedId: opts?.initialArtifactId ?? null,
    extra: opts?.initialExtra ?? null,
  })
  const [sessionArtifactsCtx, setSessionArtifactsCtx] =
    useState<SessionArtifactsContextValue | null>(null)
  const sessionCtxRef = useRef(sessionArtifactsCtx)
  sessionCtxRef.current = sessionArtifactsCtx

  const extraArtifacts = useMemo(
    () => (panel.extra ? [panel.extra] : undefined),
    [panel.extra],
  )
  const openPanel = useCallback(
    (requestedId: string | null = null, extra?: SessionArtifactItem | null) =>
      setPanel((prev) => ({
        open: true,
        requestedId,
        extra: extra !== undefined ? extra : prev.extra,
      })),
    [],
  )
  const setExtraArtifact = useCallback(
    (extra: SessionArtifactItem | null) =>
      setPanel((prev) => ({ ...prev, extra })),
    [],
  )
  const openMessagesArtifact = useCallback((id: string) => {
    setPanel((prev) => ({ ...prev, open: true, requestedId: id || null }))
  }, [])
  const openSessionArtifact = useCallback(
    (id: string) => {
      const ctx = sessionCtxRef.current
      if (id) ctx?.selectArtifact(id)
      const matched = preserveExtra
        ? ((id ? ctx?.artifacts.find((i) => i.id === id) : undefined) ??
          ctx?.artifacts.find((i) => i.id === ctx.activeArtifactId) ??
          ctx?.artifacts.at(-1) ??
          null)
        : null
      setPanel((prev) => ({
        open: true,
        requestedId: id || matched?.id || null,
        extra: matched ?? prev.extra,
      }))
    },
    [preserveExtra],
  )
  const closePanel = useCallback(
    () => setPanel({ open: false, requestedId: null, extra: null }),
    [],
  )
  const reset = useCallback(
    (next?: {
      open?: boolean
      artifactId?: string | null
      extra?: SessionArtifactItem | null
    }) => {
      setPanel({
        open: Boolean(next?.open),
        requestedId: next?.artifactId ?? null,
        extra: next?.extra ?? null,
      })
      setSessionArtifactsCtx(null)
    },
    [],
  )
  const selectArtifact = useCallback(
    (id: string, useSession: boolean, selectMessages: (id: string) => void) => {
      let nextExtra: SessionArtifactItem | undefined
      if (useSession && sessionCtxRef.current) {
        sessionCtxRef.current.selectArtifact(id)
        if (preserveExtra) {
          nextExtra = sessionCtxRef.current.artifacts.find((i) => i.id === id)
        }
      } else {
        selectMessages(id)
      }
      setPanel((prev) => ({
        ...prev,
        requestedId: id,
        ...(nextExtra ? { extra: nextExtra } : {}),
      }))
    },
    [preserveExtra],
  )

  return {
    panelOpen: panel.open,
    requestedId: panel.requestedId,
    extraArtifact: panel.extra,
    extraArtifacts,
    sessionArtifactsCtx,
    setSessionArtifactsCtx,
    openPanel,
    setExtraArtifact,
    openMessagesArtifact,
    openSessionArtifact,
    closePanel,
    reset,
    selectArtifact,
  }
}

export function useThreadDrilldownSessionArtifacts(opts: {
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
  const { canUseLocalOa, oaSessionKey, nativeBinding, isRunning } =
    useLocalProjectOpenArtifactsIdentity(
      opts.isRemote,
      opts.terminal,
      opts.transcriptState.binding,
    )
  const workspaceTarget = useMemo(
    () => ({ kind: 'herdr' as const, address: opts.effectiveTerminal.address }),
    [opts.effectiveTerminal.address],
  )
  const artifactsRef = useRef<readonly SessionArtifactItem[]>([])
  const onOpenArtifact = opts.onOpenArtifact
  const handleOpenPanel = useCallback(
    (id?: string) => {
      const targetId = id || artifactsRef.current.at(-1)?.id || ''
      onOpenArtifact(
        targetId,
        targetId
          ? artifactsRef.current.find((i) => i.id === targetId)
          : undefined,
      )
    },
    [onOpenArtifact],
  )
  const noopClose = useCallback(() => {}, [])
  const state = useSessionArtifacts({
    scope: `project-thread-session:${opts.projectSlug}:${opts.threadId}`,
    messages: opts.transcriptState.messages,
    workspaceTarget,
    workspaceCwd: opts.effectiveTerminal.cwd,
    isLocalWorkspace: canUseLocalOa,
    openArtifactsSessionKey: oaSessionKey,
    openArtifactsNativeBinding: nativeBinding,
    openArtifactsTitle: opts.threadTitle,
    openArtifactsRunning: isRunning,
    attachOpenArtifacts: Boolean(
      canUseLocalOa &&
        opts.attachOpenArtifacts &&
        opts.terminal?.state === 'live',
    ),
    ownsScopeLifecycle: false,
    panelOpen: false,
    onOpenPanel: handleOpenPanel,
    onClosePanel: noopClose,
    onSendFeedback: opts.onSendFeedback,
  })
  artifactsRef.current = state.artifacts
  return state
}

async function copyClipboardText(text: string): Promise<void> {
  const copy = getClipboardCopyFn()
  if (!copy) throw new Error('Clipboard bridge unavailable')
  await copy(text)
}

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
