import { join } from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import { dialog, ipcMain } from 'electron'
import { pickNativeDialogPaths } from '../src/main/context-menu.ts'
import { pickAttachments } from '../src/main/runtime-attachments.ts'
import {
  DesktopClientIdTracker,
  deleteDesktopSession,
  submitDesktopMessage,
} from '../src/main/runtime-bridge.ts'

// Only the dialog result and the runtime sinks are synthetic. Files live inside the test profile.
dialog.showOpenDialog = async () => ({
  canceled: false,
  filePaths: [join(process.env.TMPDIR!, 'picked.png')],
})
ipcMain.handle('choose-files', async () =>
  pickAttachments(await pickNativeDialogPaths(['openFile', 'multiSelections'])),
)
const tracker = new DesktopClientIdTracker()
const events: unknown[] = []
let gate: ReturnType<typeof Promise.withResolvers<string>> | undefined
let mode = 'prompt'
const runtime = {
  sessions: {
    get: async (id: string) => ({
      id,
      kind: 'work',
      projectId: null,
      driver: mode === 'codex' ? 'codex' : 'vela',
    }),
    status: async () => ({
      activeRunId: mode === 'prompt' ? undefined : 'active',
    }),
    delete: async (id: string) => {
      events.push(['delete', id])
      return true
    },
  },
  bindings: { list: async () => [] },
  blobs: {
    storeInbound: async ({
      bytes,
      filename,
    }: {
      bytes: Buffer
      filename: string
    }) => {
      events.push(['store', filename, bytes.toString('base64')])
      if (gate && filename === 'red.png') {
        const result = await gate.promise
        gate = undefined
        if (result) throw Error(result)
      }
      return { id: `id-${filename}`, filename }
    },
  },
  prompt: async (id: string, input: unknown) => {
    events.push(['prompt', id, input])
    return { inserted: false, eventId: 'sent' }
  },
  steer: async (id: string, text: string, images: unknown) => {
    events.push(['steer', id, { text, images }])
  },
} as unknown as VelaRuntime
ipcMain.handle('image-test', (_, action, input) => {
  switch (action) {
    case 'reset':
      events.length = 0
      mode = input ?? 'prompt'
      gate = input ? undefined : Promise.withResolvers<string>()
      return
    case 'release':
      return gate!.resolve(input)
    case 'events':
      return events
    case 'delete':
      return deleteDesktopSession(runtime, input)
    case 'submit':
      return submitDesktopMessage(runtime, false, tracker, {
        method: 'submit',
        channel: 'local',
        message: input,
      })
    default:
      throw Error('Unexpected image fixture action')
  }
})
