import type {
  Session,
  TraySnapshot,
  TrayStatus,
  TrayWaitingItem,
} from '../shared/bridge.ts'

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
}): TraySnapshot {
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
        (session.channel === 'lark' ? 'Lark session' : 'Untitled session')
      const subtitle =
        session.pendingApproval?.question ||
        session.pendingApproval?.summary ||
        session.waitingReason ||
        'Waiting for your response'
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
    ? 'Daemon offline (reconnecting…)'
    : larkFailure
      ? `Lark error: ${truncateLabel(input.larkError!, 48)}`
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
export function formatTrayStatusText(snapshot: TraySnapshot): string {
  if (snapshot.disconnected) return 'Vela · Offline (reconnecting…)'
  switch (snapshot.status) {
    case 'waiting':
      return `Vela · ${snapshot.waitingCount} waiting on you`
    case 'running':
      return `Vela · ${snapshot.runningCount} running`
    case 'error':
      if (snapshot.errorSummary) return `Vela · ${snapshot.errorSummary}`
      return snapshot.errorCount === 1
        ? 'Vela · 1 session stopped with error'
        : `Vela · ${snapshot.errorCount} sessions stopped with error`
    case 'idle':
      return 'Vela · Idle'
  }
}

/** Builds platform-agnostic native tray menu entries from a tray snapshot. */
export function buildTrayMenuEntries(
  snapshot: TraySnapshot,
  windowVisible: boolean,
): TrayMenuDescriptor[] {
  const entries: TrayMenuDescriptor[] = [
    { type: 'header', label: formatTrayStatusText(snapshot) },
  ]

  if (snapshot.waitingItems.length > 0) {
    entries.push({ type: 'separator' })
    entries.push({ type: 'header', label: 'Waiting on you' })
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
      entries.push({ type: 'header', label: `+ ${overflow} more waiting…` })
    }
  }

  entries.push({ type: 'separator' })
  entries.push({
    type: 'toggle_lark',
    label: snapshot.larkEnabled
      ? snapshot.larkConnected
        ? 'Lark · On'
        : snapshot.errorSummary
          ? 'Lark · Error'
          : 'Lark · Connecting…'
      : 'Lark · Off',
    checked: snapshot.larkEnabled,
    enabled: true,
  })
  entries.push({ type: 'separator' })
  entries.push({
    type: 'toggle_window',
    label: windowVisible ? 'Hide Vela' : 'Show Vela',
  })
  entries.push({ type: 'quit', label: 'Quit Vela' })
  return entries
}
