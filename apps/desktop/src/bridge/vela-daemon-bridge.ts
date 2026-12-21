/**
 * Optional read-only adapter from the Vela Host Bridge to a running local
 * `vela daemon` (`~/.vela/vela-ipc.sock`). Never auto-starts the daemon;
 * smoothly degrades when `vela daemon` is absent so the other 4 engines and
 * remote `vela` terminals stay unaffected.
 */

import {
  type PassiveVelaSessionHost,
  type PassiveVelaSessionHostOptions,
  VelaSessionHost,
} from '../main/session-host.ts'

export type VelaDaemonBridgeOptions = PassiveVelaSessionHostOptions
export type VelaDaemonBridge = PassiveVelaSessionHost

export function createVelaDaemonBridge(
  options: VelaDaemonBridgeOptions = {},
): VelaDaemonBridge {
  return VelaSessionHost.connectPassive(options)
}
