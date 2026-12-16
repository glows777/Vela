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
  once() {
    return this
  }
  show() {}
  close() {}
}

mock.module('electron', () => ({ Notification: FakeNotification }))

const { createDesktopNotificationController } = await import(
  '../../src/main/notifications.ts'
)

const controller = createDesktopNotificationController({
  onNavigateSession: () => {},
})

const session: Session = {
  channel: 'local',
  sessionId: 'sess-1',
  chatId: 'proj-1',
  chatKind: 'direct',
  projectId: 'proj-1',
  task: 'Verify replay',
  state: 'done',
  requester: { id: 'local-user', name: 'You' },
  updatedAt: '2026-12-16T00:00:00.000Z',
}

const finished: RuntimeEvent = {
  version: 1,
  seq: 1,
  sessionId: 'sess-1',
  runId: 'run-1',
  timestamp: '2026-12-16T00:00:00.000Z',
  type: 'run_finished',
  status: 'completed',
}

const approval: RuntimeEvent = {
  version: 1,
  seq: 2,
  sessionId: 'sess-1',
  runId: 'run-1',
  timestamp: '2026-12-16T00:00:01.000Z',
  type: 'approval_requested',
  approvalId: 'apr-1',
  toolCallId: 'tc-1',
  toolName: 'wait_for_input',
  summary: 'Approve deploy?',
  input: {},
}

controller.notifyRuntimeEvent({
  event: finished,
  session,
  windowFocused: false,
  replayed: true,
})
controller.notifyRuntimeEvent({
  event: approval,
  session,
  windowFocused: false,
  replayed: true,
})
controller.notifyRuntimeEvent({
  event: finished,
  session,
  windowFocused: false,
  replayed: false,
})
controller.notifyRuntimeEvent({
  event: approval,
  session,
  windowFocused: false,
  replayed: false,
})
controller.dispose()

console.log(JSON.stringify(emitted))
