import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VelaExtension } from '@glows777/vela'

export const quickChatFauxTraceFile = 'verify-quick-chat-faux.ndjson'

/** Records request positions without changing the faux queue or the model inputs. */
const traceFauxRequests: VelaExtension = (vela) => {
  const path = join(vela.dataDir, quickChatFauxTraceFile)
  const write = (sessionId: string, event: object) => {
    appendFileSync(path, `${JSON.stringify({ sessionId, ...event })}\n`)
  }
  vela.on('before_provider_request', ({ params }, { session }) => {
    const waitForInput = params.tools?.some(
      (tool) =>
        tool &&
        typeof tool === 'object' &&
        'name' in tool &&
        tool.name === 'wait_for_input',
    )
    write(session.id, { type: 'request', waitForInput: Boolean(waitForInput) })
  })
  vela.on('after_provider_response', ({ headers }, { session }) => {
    write(session.id, {
      type: 'response',
      fauxRequest: headers['x-faux-request'] ?? null,
    })
  })
}

export default traceFauxRequests
