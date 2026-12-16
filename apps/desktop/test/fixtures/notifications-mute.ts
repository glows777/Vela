import { mock } from 'bun:test'
import type { RuntimeEvent } from '@glows777/vela'
import type { Session } from '../../src/shared/bridge.ts'

const emitted: { title: string; body: string; silent?: boolean }[] = []

class FakeNotification {
  static isSupported() {
    return true
  }
  constructor(options: { title: string; body: string; silent?: boolean }) {
    emitted.push(options)
  }
  once(_event: string, _listener: () => void) {
    return this
  }
  show() {}
  close() {}
}

mock.module('electron', () => ({ Notification: FakeNotification }))

const { createDesktopNotificationController } = await import(
  '../../src/main/notifications.ts'
)

let muted = false
const controller = createDesktopNotificationController({
  onNavigateSession: () => {},
  isMuted: () => muted,
})

const session: Session = {
  channel: 'local',
  sessionId: 'sess-1',
  chatId: 'proj-1',
  chatKind: 'direct',
  projectId: 'proj-1',
  task: 'Verify notifications',
  state: 'done',
  requester: { id: 'local-user', name: 'You' },
  updatedAt: '2026-12-16T00:00:00.000Z',
}

const event: RuntimeEvent = {
  version: 1,
  seq: 1,
  sessionId: 'sess-1',
  runId: 'run-1',
  timestamp: '2026-12-16T00:00:00.000Z',
  type: 'run_finished',
  status: 'completed',
}

controller.notifyRuntimeEvent({ event, session, windowFocused: false })
muted = true
controller.notifyRuntimeEvent({ event, session, windowFocused: false })
controller.dispose()

console.log(JSON.stringify(emitted))
