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

export type HerdrSettings = {
  suppressWhenHerdrFrontmost: boolean
  bypassPermissionsByDefault: boolean
  notifyOnTurnComplete: boolean
  /** Qualified terminal addresses whose notifications are muted. */
  mutedTerminals: string[]
  /** Space keys (`<machineKey>::<spaceId>`) whose notifications are muted. */
  mutedSpaces: string[]
}

export const DEFAULT_HERDR_SETTINGS: HerdrSettings = {
  suppressWhenHerdrFrontmost: true,
  bypassPermissionsByDefault: true,
  notifyOnTurnComplete: true,
  mutedTerminals: [],
  mutedSpaces: [],
}
