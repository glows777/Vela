import type {
  ComposerAttachment,
  LarkSubmit,
  Message,
  Project,
  Session,
  SubmitReceipt,
} from '../shared/bridge.ts'
import { firstMessageTitle } from '../shared/local-submit.ts'
import { composerDraft } from './components/composer-drafts.ts'
import { errorMessage } from './errors.ts'
import { hasSessionDraft } from './session/branch-drafts.ts'
import {
  draftImages,
  type LocalSendOutcome,
  type Snapshot,
  submitLocalFlow,
} from './store-state.ts'
import { vela } from './vela.ts'

const topicTitle = (text: string) =>
  text
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim() ?? text.trim()

const larkNotice = (result: SubmitReceipt, place: string) => {
  const reason = result.error
    ? ` ${result.error.trim().replace(/\.$/, '')}.`
    : ''
  if (result.outcome === 'posted') {
    return `Vela posted it in the ${place}, but the rest of the submission failed.${reason} It did not send it again; check the ${place}.`
  }
  return `It may have been posted.${reason} Vela did not send it again; check the ${place} before sending.`
}

const larkPlaceOf = (
  projects: readonly Project[],
  sessionId: string | undefined,
) =>
  sessionId !== undefined &&
  projects.some(
    (project) => project.channel === 'lark' && project.sessionId === sessionId,
  )
    ? 'group'
    : 'topic'

async function submitLarkFlow(params: {
  input: LarkSubmit
  projects: readonly Project[]
  sessions: Record<string, Session>
  submit: Window['vela']['submit']
  fetchLarkSessions: (chatId: string) => Promise<Session[]>
  loadGroupPage: (
    project: Extract<Project, { channel: 'lark' }>,
  ) => Promise<string | undefined>
  loadTopicMessages: (sessionId: string) => Promise<string | undefined>
  mergeSessions: (sessions: Session[]) => void
  onAccepted?: (notice: string) => void
  report: (notice: string) => void
  formatError: (cause: unknown) => string
}): Promise<boolean> {
  const { input } = params
  try {
    const result = await params.submit('lark', input)
    if (result.outcome === 'not-sent') {
      params.report(result.error ?? 'Lark did not accept the message.')
      return false
    }
    const project = params.projects.find(
      (item): item is Extract<Project, { channel: 'lark' }> =>
        item.channel === 'lark' && item.id === input.chatId,
    )
    let refreshError: string | undefined
    if (project) {
      refreshError = await params.loadGroupPage(project)
      if ('sessionId' in input && params.sessions[input.sessionId]?.topic) {
        refreshError =
          (await params.loadTopicMessages(input.sessionId)) ?? refreshError
      }
      try {
        params.mergeSessions(await params.fetchLarkSessions(input.chatId))
      } catch (cause) {
        refreshError ??= params.formatError(cause)
      }
    }
    const notice = result.error
      ? larkNotice(
          result,
          'newTopic' in input
            ? 'group'
            : larkPlaceOf(params.projects, input.sessionId),
        )
      : (refreshError ?? '')
    if (params.onAccepted) params.onAccepted(notice)
    else params.report(notice)
    return true
  } catch (cause) {
    params.report(params.formatError(cause))
    return false
  }
}

type SendPayloadOptions = {
  emptyDraftKey?: string
  expectedLeafId?: string | null
  worktree?: boolean
  driver?: string
  attachments?: ComposerAttachment[]
  model?: string | null
  thinkingLevel?: string | null
}

type SubmitActionsDeps = {
  getSnapshot: () => Snapshot
  getViewGeneration: () => number
  pageError: (view?: string) => (notice: string) => void
  publish: (change: Partial<Snapshot>) => void
  mergeMessages: (sessionId: string, incoming: Message[]) => void
  mergeSessions: (sessions: Session[]) => void
  onUnknownLocal: (sessionId: string) => void
  loadLarkGroupPage: (
    project: Extract<Project, { channel: 'lark' }>,
  ) => Promise<string | undefined>
  loadLarkTopicMessages: (sessionId: string) => Promise<string | undefined>
  createSession: (
    projectId: string | null,
    opts?: {
      name?: string
      driver?: string
      cwd?: string
      model?: string | null
      thinkingLevel?: string | null
    },
  ) => Promise<Session>
  deleteSession: (
    sessionId: string,
    report?: (notice: string) => void,
  ) => Promise<boolean>
}

export function createSubmitActions(deps: SubmitActionsDeps) {
  // Another send can finish before the first attachment write, even before history arrives.
  const firstSends = new Set<string>()
  const sendLocal = (
    projectId: string | null,
    sessionId: string,
    text: string,
    report = deps.pageError(),
    options?: SendPayloadOptions,
  ): Promise<LocalSendOutcome> =>
    submitLocalFlow({
      expectedLeafId: options?.expectedLeafId,
      worktree: options?.worktree,
      projectId,
      sessionId,
      text,
      ...(options?.attachments?.length
        ? { attachments: options.attachments }
        : {}),
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.thinkingLevel
        ? { thinkingLevel: options.thinkingLevel }
        : {}),
      getSnapshot: deps.getSnapshot,
      publish: deps.publish,
      mergeMessages: deps.mergeMessages,
      onUnknown: deps.onUnknownLocal,
      submit: vela.submit,
      report,
      formatError: errorMessage,
    })

  const submitLark = async (
    input: LarkSubmit,
    opts?: {
      onAccepted?: (notice: string) => void
      report?: (notice: string) => void
    },
  ): Promise<boolean> => {
    const snapshot = deps.getSnapshot()
    const targetSessionId =
      'sessionId' in input
        ? input.sessionId
        : snapshot.projects.find(
            (item): item is Extract<Project, { channel: 'lark' }> =>
              item.channel === 'lark' && item.id === input.chatId,
          )?.sessionId
    const optimisticId = targetSessionId
      ? `optimistic-lark-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : undefined
    if (targetSessionId && optimisticId) {
      const existing = snapshot.messages[targetSessionId] ?? []
      const optimisticMsg: Message = {
        id: optimisticId,
        sessionId: targetSessionId,
        role: 'user',
        text: input.text,
        ...draftImages(input.attachments),
        createdAt: new Date().toISOString(),
      }
      deps.publish({
        messages: {
          ...snapshot.messages,
          [targetSessionId]: [...existing, optimisticMsg],
        },
      })
    }
    const ok = await submitLarkFlow({
      input,
      projects: snapshot.projects,
      sessions: snapshot.sessions,
      submit: vela.submit,
      fetchLarkSessions: (chatId) => vela.sessions('lark', chatId),
      loadGroupPage: deps.loadLarkGroupPage,
      loadTopicMessages: deps.loadLarkTopicMessages,
      mergeSessions: deps.mergeSessions,
      onAccepted: opts?.onAccepted,
      report: opts?.report ?? deps.pageError(),
      formatError: errorMessage,
    })
    if (targetSessionId && optimisticId) {
      const latest = deps.getSnapshot()
      const list = latest.messages[targetSessionId]
      if (list?.some((m) => m.id === optimisticId)) {
        deps.publish({
          messages: {
            ...latest.messages,
            [targetSessionId]: list.filter((m) => m.id !== optimisticId),
          },
        })
      }
    }
    return ok
  }

  const sendInProject = async (
    project: Extract<Project, { channel: 'lark' }>,
    text: string,
    options?: SendPayloadOptions,
  ) => {
    const body = text.trim()
    const attachments = options?.attachments
    if (!body && !attachments?.length) return false
    return submitLark({
      chatId: project.id,
      sessionId: project.sessionId,
      text: body,
      ...(attachments?.length ? { attachments } : {}),
    })
  }

  const sendInNewLocalSession = async (
    projectId: string | null,
    text: string,
    onCreated: (sessionId: string) => void,
    report = deps.pageError(),
    cwd?: string,
    options?: SendPayloadOptions,
  ) => {
    const body = text.trim()
    const attachments = options?.attachments
    if (!body && !attachments?.length) return false
    if (body.length > 100_000) {
      report('Message is too long (maximum 100,000 characters)')
      return false
    }
    const fallbackTitle = body || attachments?.[0]?.name || 'Attachment session'
    let created: Session
    try {
      created = await deps.createSession(projectId, {
        ...(projectId ? { name: firstMessageTitle(fallbackTitle) } : {}),
        ...(options?.driver ? { driver: options.driver } : {}),
        cwd,
        ...(options?.driver !== undefined
          ? {
              model: options.model ?? null,
              thinkingLevel: options.thinkingLevel ?? null,
            }
          : {
              ...(options?.model ? { model: options.model } : {}),
              ...(options?.thinkingLevel
                ? { thinkingLevel: options.thinkingLevel }
                : {}),
            }),
      })
    } catch (cause) {
      report(errorMessage(cause))
      return false
    }
    const id = created.sessionId
    firstSends.add(id)
    const emptyKey = options?.emptyDraftKey
    const initialDraft = emptyKey ? composerDraft(emptyKey) : undefined
    initialDraft?.rename(`session:${id}`)
    onCreated(id)
    const outcome = await sendLocal(projectId, id, body, report, options)
    const soleSend = firstSends.delete(id)
    if (outcome !== 'rejected') return true
    const { sessions, messages } = deps.getSnapshot()
    const session = sessions[id]
    const hasInput = initialDraft ? initialDraft.hasInput : hasSessionDraft(id)
    if (
      soleSend &&
      session &&
      !hasInput &&
      !messages[id]?.length &&
      !session.hasActivity &&
      session.blank !== false &&
      session.state === 'done' &&
      !session.worktreeId
    ) {
      if (emptyKey) initialDraft!.rename(emptyKey)
      await deps.deleteSession(id, (err) => {
        if (err) report(err)
      })
    }
    return false
  }

  const startSession = async (
    destination: Project | 'quick' | { workspaceCwd: string },
    text: string,
    openDestination: (sessionId?: string) => void,
    options?: SendPayloadOptions,
  ) => {
    const body = text.trim()
    const attachments = options?.attachments
    if (!body && !attachments?.length) return false
    const reportHome = deps.pageError('home')
    const generation = deps.getViewGeneration()
    if (
      destination === 'quick' ||
      'workspaceCwd' in destination ||
      destination.channel === 'local'
    ) {
      const projectId =
        destination === 'quick' || 'workspaceCwd' in destination
          ? null
          : destination.id
      const cwd =
        typeof destination === 'object' && 'workspaceCwd' in destination
          ? destination.workspaceCwd
          : undefined
      return sendInNewLocalSession(
        projectId,
        body,
        (sessionId) => {
          if (generation === deps.getViewGeneration())
            openDestination(sessionId)
        },
        reportHome,
        cwd,
        options,
      )
    }
    if (body.length > 100_000) {
      reportHome('Message is too long (maximum 100,000 characters)')
      return false
    }
    const fallbackTitle = body || attachments?.[0]?.name || 'New topic'
    return submitLark(
      {
        chatId: destination.id,
        newTopic: {
          title: topicTitle(fallbackTitle),
          ...(options?.driver
            ? {
                engine: {
                  driver: options.driver,
                  model: options.model ?? undefined,
                  thinkingLevel: options.thinkingLevel ?? undefined,
                },
              }
            : {}),
        },
        text: body,
        ...(attachments?.length ? { attachments } : {}),
      },
      {
        report: reportHome,
        onAccepted: (notice) => {
          if (generation !== deps.getViewGeneration()) return
          openDestination()
          if (notice) deps.pageError(`project:${destination.id}`)(notice)
        },
      },
    )
  }

  const sendInSession = async (
    project: Project | undefined,
    session: Session,
    text: string,
    report: (notice: string) => void,
    options?: SendPayloadOptions,
  ) => {
    const body = text.trim()
    const attachments = options?.attachments
    if (!body && !attachments?.length) return false
    if (session.channel === 'lark' && project?.channel === 'lark') {
      return submitLark(
        {
          chatId: project.id,
          sessionId: session.sessionId,
          text: body,
          ...(attachments?.length ? { attachments } : {}),
        },
        { report },
      )
    }
    firstSends.delete(session.sessionId)
    const outcome = await sendLocal(
      session.projectId,
      session.sessionId,
      body,
      report,
      options,
    )
    return outcome !== 'rejected'
  }

  return {
    sendInProject,
    startSession,
    sendInSession,
    sendInNewLocalSession,
  }
}
