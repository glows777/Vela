import {
  getMainResetClient,
  type MainResetClient,
} from '../runtime/main-reset.ts'
import { updateControls } from '../runtime/update-admission.ts'
import type { VelaRuntime } from '../runtime-sdk-types.ts'

type DesktopMainSessionClient = MainResetClient

/** Private daemon-client WeakMap for Desktop Main-session restart and read-only previous history. */
export const desktopMainSessionClients = new WeakMap<
  VelaRuntime,
  DesktopMainSessionClient
>()

export function desktopMainSession(
  runtime: VelaRuntime,
): DesktopMainSessionClient {
  const remote = desktopMainSessionClients.get(runtime)
  if (remote) return remote
  const control = updateControls.get(runtime)
  const local = control && getMainResetClient(control)
  if (local) return local
  throw new Error('Main session control is unavailable for this runtime')
}
