/** Serializable Herdr machine, space-rename, and notification-preference types. */

export type HerdrMachineAddInput = {
  /** SSH target (`vps`, `user@host`, `user@host:2222`, or `~/.ssh/config` Host). */
  target?: string
  /** Custom transport command instead of SSH (requires `name`). */
  via?: string
  /** Optional local alias for the machine (required when `via` is provided). */
  name?: string
  /** Optional `herdr-core` session name on the remote host. */
  session?: string
  /** Marks a short-lived sandbox machine. */
  temporary?: boolean
}

export type HerdrMachineRenameInput = {
  machine: string
  newName: string
}

export type HerdrSpaceRenameInput = {
  /** Qualified space ID (`<spaceId>` local, `<machine>/<spaceId>` remote). */
  spaceId: string
  /** New display name (`""` restores automatic folder naming). */
  name: string
}

type HerdrAgyHostContextHookState =
  | 'absent'
  | 'installed'
  | 'outdated'
  | 'unmanaged'

export type HerdrAgyHostContextHookAction = 'install' | 'update' | 'remove'

export type HerdrAgyHostContextHookStatus = {
  state: HerdrAgyHostContextHookState
  path: string
  pluginVersion: string
  installedVersion: string | null
  detail?: string
}

export type HerdrAgyHostContextHookResult = {
  ok: boolean
  status: HerdrAgyHostContextHookStatus
  error?: string
}

export type HerdrSettings = {
  suppressWhenHerdrFrontmost: boolean
  bypassPermissionsByDefault: boolean
  /** Opt-in (default false): pass Vela Desktop host context to new Claude/Codex/pi/Vela launches. */
  injectHostContext: boolean
  notifyOnTurnComplete: boolean
  /** Idle minutes before local idle Herdr agents auto-sleep (`0` disables auto-sleep). */
  autoSleepMinutes?: number
  /** Automatically retry active Herdr turns stopped on transient transport/5xx errors. */
  autoRetryTransport?: boolean
  /** Optional default Herdr engine/template for 1-keystroke `Cmd+N` direct launch (`null` = show Fast Launcher). */
  defaultAgent?: string | null
  /** Qualified terminal addresses whose notifications are muted. */
  mutedTerminals: string[]
  /** Space keys (`<machineKey>::<spaceId>`) whose notifications are muted. */
  mutedSpaces: string[]
}

export const DEFAULT_HERDR_SETTINGS: HerdrSettings = {
  suppressWhenHerdrFrontmost: true,
  bypassPermissionsByDefault: false,
  injectHostContext: false,
  notifyOnTurnComplete: true,
  autoSleepMinutes: 30,
  autoRetryTransport: true,
  defaultAgent: null,
  mutedTerminals: [],
  mutedSpaces: [],
}
