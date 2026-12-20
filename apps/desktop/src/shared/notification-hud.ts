/** Serializable contract for desktop notification style preferences and the floating Alert HUD window. */

const NOTIFICATION_STYLES = ['hud', 'native', 'off'] as const
export type NotificationStyle = (typeof NOTIFICATION_STYLES)[number]

export function isNotificationStyle(
  value: unknown,
): value is NotificationStyle {
  return NOTIFICATION_STYLES.some((style) => style === value)
}

export type NotificationHudEngine =
  | 'agy'
  | 'claude'
  | 'codex'
  | 'pi'
  | 'vela'
  | 'shell'

export type NotificationHudState = 'done' | 'blocked' | 'error'

export type NotificationHudCardPayload = {
  id: string
  engine: NotificationHudEngine
  title: string
  body: string
  subtitle: string
  state: NotificationHudState
  stateLabel: string
  durationMs: number
  remainingMs: number
  paused: boolean
  createdAtMs: number
}

export type NotificationHudThemeVars = Readonly<Record<string, string>>

export type NotificationHudIcons = Readonly<
  Record<Exclude<NotificationHudEngine, 'shell'>, string>
>

export type NotificationHudRenderState = {
  themeMode: 'light' | 'dark' | 'high-contrast'
  themeVars: NotificationHudThemeVars
  icons: NotificationHudIcons
  cards: NotificationHudCardPayload[]
}

export type NotificationHudAction =
  | { type: 'ready' }
  | { type: 'click'; id: string }
  | { type: 'dismiss'; id: string }
  | { type: 'hover'; id: string; hovered: boolean }
  | { type: 'resize'; height: number }

export interface NotificationHudBridge {
  onState(listener: (state: NotificationHudRenderState) => void): () => void
  clickCard(id: string): void
  dismissCard(id: string): void
  setHovered(id: string, hovered: boolean): void
  reportHeight(height: number): void
  notifyReady(): void
}

export const NOTIFICATION_HUD_STATE = 'vela:notification-hud-state'
export const NOTIFICATION_HUD_ACTION = 'vela:notification-hud-action'
