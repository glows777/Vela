import type {
  Session,
  TraySnapshot,
  TrayStatus,
  TrayWaitingItem,
} from '../shared/bridge.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../shared/i18n/index.ts'

const MAX_TRAY_WAITING_ITEMS = 6

export type TrayMenuDescriptor =
  | { type: 'separator' }
  | {
      type: 'header'
      label: string
    }
  | {
      type: 'waiting'
      id: string
      label: string
      sessionId: string
      channel: string
    }
  | {
      type: 'toggle_lark'
      label: string
      checked: boolean
      enabled: boolean
    }
  | {
      type: 'toggle_window'
      label: string
    }
  | {
      type: 'quit'
      label: string
    }

function truncateLabel(text: string, maxLength: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxLength) return singleLine
  return `${singleLine.slice(0, maxLength - 1)}…`
}

/** Derives the aggregate tray icon state using priority: waiting > running > error > idle. */
export function deriveTrayStatus(counts: {
  runningCount: number
  waitingCount: number
  errorCount: number
  disconnected?: boolean
}): TrayStatus {
  if (counts.disconnected) return 'error'
  if (counts.waitingCount > 0) return 'waiting'
  if (counts.runningCount > 0) return 'running'
  if (counts.errorCount > 0) return 'error'
  return 'idle'
}

/** Builds a serializable menu-bar tray snapshot from desktop-visible sessions and Lark status. */
export function buildTraySnapshot(input: {
  sessions: readonly Session[]
  larkEnabled: boolean
  larkConnected: boolean
  larkError?: string
  disconnected?: boolean
  locale?: SupportedLocale
}): TraySnapshot {
  const t = createTranslator(input.locale ?? DEFAULT_LOCALE)
  const activeSessions = input.sessions.filter(
    (session) =>
      !session.archived &&
      session.chatKind !== 'quick' &&
      (session.channel === 'lark'
        ? Boolean(session.chatId ?? session.projectId)
        : session.projectId !== null),
  )
  const runningCount = activeSessions.filter(
    (session) => session.state === 'running' || session.state === 'queued',
  ).length
  const waitingSessions = activeSessions
    .filter((session) => session.state === 'waiting')
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  const sessionErrors = activeSessions.filter(
    (session) => session.state === 'stopped' && Boolean(session.lastFailure),
  ).length
  const larkFailure =
    input.larkEnabled &&
    !input.larkConnected &&
    Boolean(input.larkError?.trim())
  const errorCount = sessionErrors + (larkFailure ? 1 : 0)

  const waitingItems: TrayWaitingItem[] = waitingSessions
    .slice(0, MAX_TRAY_WAITING_ITEMS)
    .map((session) => {
      const title =
        session.task.trim() ||
        (session.channel === 'lark'
          ? t('main.tray.larkSession')
          : t('main.tray.untitledSession'))
      const subtitle =
        session.pendingApproval?.question ||
        session.pendingApproval?.summary ||
        session.waitingReason ||
        t('main.tray.waitingFallback')
      return {
        sessionId: session.sessionId,
        channel: session.channel,
        title,
        subtitle,
        ...(session.pendingApproval?.id
          ? { approvalId: session.pendingApproval.id }
          : {}),
      }
    })

  const waitingCount = waitingSessions.length
  const errorSummary = input.disconnected
    ? t('main.tray.daemonOffline')
    : larkFailure
      ? t('main.tray.larkErrorDetail', {
          detail: truncateLabel(input.larkError!, 48),
        })
      : undefined
  return {
    status: deriveTrayStatus({
      runningCount,
      waitingCount,
      errorCount,
      disconnected: input.disconnected,
    }),
    runningCount,
    waitingCount,
    errorCount,
    larkEnabled: input.larkEnabled,
    larkConnected: input.larkEnabled && input.larkConnected,
    ...(input.disconnected ? { disconnected: true } : {}),
    ...(errorSummary ? { errorSummary } : {}),
    waitingItems,
  }
}

/** Formats concise status copy shared by tray tooltip and menu header. */
export function formatTrayStatusText(
  snapshot: TraySnapshot,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const t = createTranslator(locale)
  if (snapshot.disconnected) return t('main.tray.statusOffline')
  switch (snapshot.status) {
    case 'waiting':
      return t('main.tray.statusWaiting', { count: snapshot.waitingCount })
    case 'running':
      return t('main.tray.statusRunning', { count: snapshot.runningCount })
    case 'error':
      if (snapshot.errorSummary) return `Vela · ${snapshot.errorSummary}`
      return t('main.tray.statusErrorSessions', { count: snapshot.errorCount })
    case 'idle':
      return t('main.tray.statusIdle')
  }
}

/** Builds platform-agnostic native tray menu entries from a tray snapshot. */
export function buildTrayMenuEntries(
  snapshot: TraySnapshot,
  windowVisible: boolean,
  locale: SupportedLocale = DEFAULT_LOCALE,
): TrayMenuDescriptor[] {
  const t = createTranslator(locale)
  const entries: TrayMenuDescriptor[] = [
    { type: 'header', label: formatTrayStatusText(snapshot, locale) },
  ]

  if (snapshot.waitingItems.length > 0) {
    entries.push({ type: 'separator' })
    entries.push({ type: 'header', label: t('main.tray.waitingHeader') })
    for (const item of snapshot.waitingItems) {
      entries.push({
        type: 'waiting',
        id: item.sessionId,
        label: `${truncateLabel(item.title, 28)} — ${truncateLabel(item.subtitle, 36)}`,
        sessionId: item.sessionId,
        channel: item.channel,
      })
    }
    const overflow = snapshot.waitingCount - snapshot.waitingItems.length
    if (overflow > 0) {
      entries.push({
        type: 'header',
        label: t('main.tray.moreWaiting', { count: overflow }),
      })
    }
  }

  entries.push({ type: 'separator' })
  entries.push({
    type: 'toggle_lark',
    label: snapshot.larkEnabled
      ? snapshot.larkConnected
        ? t('main.tray.larkOn')
        : snapshot.errorSummary
          ? t('main.tray.larkError')
          : t('main.tray.larkConnecting')
      : t('main.tray.larkOff'),
    checked: snapshot.larkEnabled,
    enabled: true,
  })
  entries.push({ type: 'separator' })
  entries.push({
    type: 'toggle_window',
    label: windowVisible ? t('main.tray.hideVela') : t('main.tray.showVela'),
  })
  entries.push({ type: 'quit', label: t('main.tray.quitVela') })
  return entries
}
