import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import type { NotificationStyle, Session } from '../shared/bridge.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../shared/i18n/index.ts'
import type { MdxPreviewRenderer } from '../shared/intelligent-ui/mdx-preview.ts'
import type {
  NotificationHudEngine,
  NotificationHudState,
} from '../shared/notification-hud.ts'
import {
  extractLatestAssistantPreviewAsync,
  formatEvaluatedNotificationPreview,
  formatNotificationPreview,
  HUD_PREVIEW_TIMEOUT_MS,
  observeRuntimeAssistantPreview,
  resolveHudEngine,
  resolveWithTimeout,
} from './notification-hud-model.ts'
import { extractMessageText } from './runtime-session-history.ts'

export type DesktopNotificationPayload = {
  title: string
  cardTitle: string
  body: string
  subtitle: string
  engine: NotificationHudEngine
  state: NotificationHudState
  sessionId: string
  channel: string
}

type DesktopNotificationPresentInput = {
  engine: NotificationHudEngine
  title: string
  nativeTitle: string
  body: string
  subtitle: string
  state: NotificationHudState
  silent: boolean
}

export type DesktopNotificationPresenter = (
  input: DesktopNotificationPresentInput,
  handlers: { onClick: () => void; onClose: () => void },
) => (() => void) | undefined

export interface DesktopNotificationController {
  setActiveSessions(sessionIds: readonly string[]): void
  notifyWindowFocused(): void
  observeEvent(event: RuntimeEvent): void
  evictSession(sessionId: string): void
  clearPreviews(): void
  notifyRuntimeEvent(input: {
    event: RuntimeEvent
    session: Session
    windowFocused: boolean
    replayed?: boolean
  }): void
  dispose(): void
}

export function shouldSuppressNotifications(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.VELA_DESKTOP_DISABLE_NOTIFICATIONS === '1'
}

export function buildNotificationOptions(
  payload: Pick<DesktopNotificationPayload, 'title' | 'body'>,
  muted = false,
): { title: string; body: string; silent: boolean } {
  return {
    title: payload.title,
    body: payload.body,
    silent: muted === true,
  }
}

function isProjectAlertSession(session: Session): boolean {
  return (
    !session.archived &&
    session.chatKind !== 'quick' &&
    (session.channel === 'lark'
      ? Boolean(session.chatId ?? session.projectId)
      : session.projectId !== null)
  )
}

function includesSessionId(
  active: ReadonlySet<string> | readonly string[] | null,
  sessionId: string,
): boolean {
  if (!active) return false
  return 'has' in active ? active.has(sessionId) : active.includes(sessionId)
}

/** Pure resolver deciding whether an incoming runtime event merits a desktop alert. */
export function resolveNotificationPayload(input: {
  event: RuntimeEvent
  session: Session
  windowFocused: boolean
  /**
   * Sessions simultaneously visible in the active Vela window (e.g. `[hubId, drawerThreadId]`
   * in split view, `[]` outside Projects). Takes precedence over `activeSessionId`.
   */
  activeSessionIds?: ReadonlySet<string> | readonly string[] | null
  /**
   * Single session currently viewed in the active Vela window (`null` when viewing Home,
   * Settings, or a Herdr agent). When both active fields are omitted, any focused window suppresses.
   */
  activeSessionId?: string | null
  assistantPreview?: string
  suppressed?: boolean
  locale?: SupportedLocale
}): DesktopNotificationPayload | undefined {
  if (!isProjectAlertSession(input.session)) return undefined
  const viewingTargetSession =
    input.windowFocused &&
    (input.activeSessionIds !== undefined
      ? includesSessionId(input.activeSessionIds, input.session.sessionId)
      : input.activeSessionId === undefined ||
        input.activeSessionId === input.session.sessionId)
  if (input.suppressed || viewingTargetSession) return undefined

  const t = createTranslator(input.locale ?? DEFAULT_LOCALE)
  const titleBase =
    input.session.task.trim() ||
    (input.session.channel === 'lark' ? t('main.notify.larkSession') : 'Vela')
  const driverEngine = input.session.engine?.driver
    ? resolveHudEngine(input.session.engine.driver)
    : 'vela'
  const engine: NotificationHudEngine =
    driverEngine === 'shell' ? 'vela' : driverEngine
  const subtitle =
    input.session.channel === 'lark'
      ? t('main.notify.projectLark')
      : t('main.notify.projectLocal')

  if (input.event.type === 'approval_requested') {
    const body =
      formatNotificationPreview(
        input.session.pendingApproval?.question || input.event.summary || '',
      ) || t('main.notify.approvalFallback')
    return {
      title: t('main.notify.waitingTitle', { title: titleBase }),
      cardTitle: titleBase,
      body,
      subtitle,
      engine,
      state: 'blocked',
      sessionId: input.session.sessionId,
      channel: input.session.channel,
    }
  }

  if (input.event.type === 'run_finished') {
    if (input.event.silent) return undefined
    if (input.event.status === 'completed') {
      const preview = formatNotificationPreview(input.assistantPreview ?? '')
      return {
        title: titleBase,
        cardTitle: titleBase,
        body: preview || t('main.notify.completedFallback'),
        subtitle,
        engine,
        state: 'done',
        sessionId: input.session.sessionId,
        channel: input.session.channel,
      }
    }
    if (input.event.status === 'failed') {
      const body =
        formatNotificationPreview(
          input.event.error || input.session.lastFailure?.message || '',
        ) || t('main.notify.failedFallback')
      return {
        title: t('main.notify.failedTitle', { title: titleBase }),
        cardTitle: titleBase,
        body,
        subtitle,
        engine,
        state: 'error',
        sessionId: input.session.sessionId,
        channel: input.session.channel,
      }
    }
  }

  return undefined
}

function readSessionAssistantPreview(
  runtime: VelaRuntime | undefined,
  sessionId: string,
  cache: ReadonlyMap<string, string>,
  rawMdxCache: ReadonlyMap<string, string>,
  renderMdx?: MdxPreviewRenderer,
): Promise<string | undefined> | string | undefined {
  const rawMdx = rawMdxCache.get(sessionId)
  if (rawMdx && renderMdx) {
    return formatEvaluatedNotificationPreview(rawMdx, renderMdx).then(
      (evaluated) => evaluated || cache.get(sessionId),
    )
  }
  const cached = cache.get(sessionId)
  if (cached) return cached
  if (!runtime) {
    return rawMdx ? formatNotificationPreview(rawMdx) : undefined
  }
  return runtime.sessions
    .messages({ sessionId, recent: true, limit: 6 })
    .then((page) =>
      extractLatestAssistantPreviewAsync(
        page.messages
          .filter((row) => !row.customType && row.display !== false)
          .map((row) => ({
            role:
              row.role === 'user' ||
              row.role === 'assistant' ||
              row.role === 'system'
                ? row.role
                : 'system',
            text: row.text || extractMessageText(row.content),
          })),
        renderMdx,
      ),
    )
    .catch(() => cache.get(sessionId))
}

export type NotificationLifecycleOptions = {
  onNavigateSession: (sessionId: string, channel: string) => void
  present: DesktopNotificationPresenter
  getStyle?: () => NotificationStyle
  getLocale?: () => SupportedLocale
  getRuntime?: () => VelaRuntime | undefined
  isWindowFocused?: () => boolean
  isMuted?: () => boolean
  renderMdxPreview?: MdxPreviewRenderer
  resolvePreview?: (
    session: Session,
    event: RuntimeEvent,
  ) => Promise<string | undefined> | string | undefined
  previewTimeoutMs?: number
  env?: Record<string, string | undefined>
}

/** Pure Node notification controller supporting active-session suppression, live reply previews, and pluggable presenters. */
export function createNotificationLifecycleController(
  options: NotificationLifecycleOptions,
): DesktopNotificationController {
  const activeCleanups = new Set<() => void>()
  const cleanupsBySession = new Map<string, Set<() => void>>()
  const assistantPreviews = new Map<string, string>()
  const rawMdxPreviews = new Map<string, string>()
  let activeSessionIds = new Set<string>()
  let disposed = false

  const dismissSessionNotifications = (sessionId: string) => {
    const cleanups = cleanupsBySession.get(sessionId)
    if (!cleanups) return
    cleanupsBySession.delete(sessionId)
    for (const close of [...cleanups]) {
      activeCleanups.delete(close)
      try {
        close()
      } catch {
        // Best-effort cleanup during route auto-dismiss.
      }
    }
  }

  const dismissActiveSessions = () => {
    if (disposed || activeSessionIds.size === 0) return
    if (options.isWindowFocused && !options.isWindowFocused()) return
    for (const sessionId of activeSessionIds) {
      dismissSessionNotifications(sessionId)
    }
  }

  const deliver = (payload: DesktopNotificationPayload) => {
    if (disposed) return
    if (options.getStyle?.() === 'off') return
    const silent = options.isMuted?.() === true

    let cleanup: (() => void) | undefined
    const removeCleanup = () => {
      if (cleanup) {
        activeCleanups.delete(cleanup)
        const bucket = cleanupsBySession.get(payload.sessionId)
        if (bucket) {
          bucket.delete(cleanup)
          if (bucket.size === 0) cleanupsBySession.delete(payload.sessionId)
        }
        cleanup = undefined
      }
    }
    const onClick = () => {
      removeCleanup()
      if (!disposed) {
        options.onNavigateSession(payload.sessionId, payload.channel)
      }
    }

    cleanup = options.present(
      {
        engine: payload.engine,
        title: payload.cardTitle,
        nativeTitle: payload.title,
        body: payload.body,
        subtitle: payload.subtitle,
        state: payload.state,
        silent,
      },
      { onClick, onClose: removeCleanup },
    )
    if (cleanup) {
      activeCleanups.add(cleanup)
      let bucket = cleanupsBySession.get(payload.sessionId)
      if (!bucket) {
        bucket = new Set()
        cleanupsBySession.set(payload.sessionId, bucket)
      }
      bucket.add(cleanup)
    }
  }

  return {
    setActiveSessions(sessionIds) {
      activeSessionIds = new Set(
        sessionIds.map((id) => id.trim()).filter(Boolean),
      )
      dismissActiveSessions()
    },
    notifyWindowFocused() {
      dismissActiveSessions()
    },
    observeEvent(event) {
      observeRuntimeAssistantPreview(assistantPreviews, event, rawMdxPreviews)
    },
    evictSession(sessionId) {
      assistantPreviews.delete(sessionId)
      rawMdxPreviews.delete(sessionId)
    },
    clearPreviews() {
      assistantPreviews.clear()
      rawMdxPreviews.clear()
    },
    notifyRuntimeEvent({ event, session, windowFocused, replayed }) {
      if (disposed) return
      if (options.getStyle?.() === 'off') return
      const suppressed =
        replayed === true || shouldSuppressNotifications(options.env)
      const basePayload = resolveNotificationPayload({
        event,
        session,
        windowFocused,
        activeSessionIds,
        suppressed,
        locale: options.getLocale?.(),
      })
      if (!basePayload) return

      const previewResolver =
        options.resolvePreview ??
        (options.getRuntime || options.renderMdxPreview
          ? (target: Session) =>
              readSessionAssistantPreview(
                options.getRuntime?.(),
                target.sessionId,
                assistantPreviews,
                rawMdxPreviews,
                options.renderMdxPreview,
              )
          : undefined)
      const needsPreview =
        event.type === 'run_finished' &&
        event.status === 'completed' &&
        typeof previewResolver === 'function'
      if (!needsPreview) {
        deliver(basePayload)
        return
      }

      let previewResult: Promise<string | undefined> | string | undefined
      try {
        previewResult = previewResolver!(session, event)
      } catch {
        previewResult = undefined
      }

      if (typeof previewResult === 'string' || previewResult === undefined) {
        const cleaned = formatNotificationPreview(previewResult ?? '')
        deliver(cleaned ? { ...basePayload, body: cleaned } : basePayload)
        return
      }

      const syncFallback =
        assistantPreviews.get(session.sessionId) ||
        formatNotificationPreview(rawMdxPreviews.get(session.sessionId) ?? '')
      const timeoutMs = options.previewTimeoutMs ?? HUD_PREVIEW_TIMEOUT_MS
      void resolveWithTimeout(() => previewResult, timeoutMs).then(
        (resolved) => {
          if (disposed) return
          const focusedNow = options.isWindowFocused?.() ?? windowFocused
          if (focusedNow && activeSessionIds.has(session.sessionId)) return
          const cleaned = formatNotificationPreview(resolved ?? syncFallback)
          deliver(cleaned ? { ...basePayload, body: cleaned } : basePayload)
        },
      )
    },
    dispose() {
      if (disposed) return
      disposed = true
      assistantPreviews.clear()
      rawMdxPreviews.clear()
      for (const close of activeCleanups) {
        try {
          close()
        } catch {
          // Best-effort cleanup during app exit.
        }
      }
      activeCleanups.clear()
      cleanupsBySession.clear()
    },
  }
}
