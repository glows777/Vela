import type { VelaRuntime } from '@glows777/vela'
import { desktopMainSession } from '@glows777/vela/internal/daemon/desktop-main-session'
import type { MainSessionRequest } from '../shared/main-session.ts'
import {
  handleMainSessionRequest,
  isMainSessionRequest,
} from './main-session.ts'
import { evictSessionEventHistory } from './runtime-session-history.ts'

export { isMainSessionRequest }

export function dispatch(
  rt: VelaRuntime,
  request: MainSessionRequest,
  invalidate: (sessionId: string) => void,
) {
  return handleMainSessionRequest(
    rt,
    request,
    desktopMainSession(rt),
    (sid) => {
      evictSessionEventHistory(rt, sid)
      invalidate(sid)
    },
  )
}
