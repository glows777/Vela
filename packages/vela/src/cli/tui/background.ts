import { randomUUID } from 'node:crypto'
import type { Container } from '@earendil-works/pi-tui'
import type { CliSessionClient } from '../runtime-client.ts'
import type { ChatLog } from './chat-log.ts'
import { errorMessage } from './components.ts'

export async function runUserBashInTui(params: {
  session: CliSessionClient | undefined
  command: string
  excludeFromContext: boolean
  log: ChatLog
  pendingBash: Container
  bashOutputListeners: Map<string, (chunk: string) => void>
  requestRender(): void
  addNotice(text: string, level?: 'error'): void
}): Promise<void> {
  const { session, command, excludeFromContext, log, pendingBash } = params
  if (!session) return
  const running = session.isRunning
  const block = log.addBash(
    command,
    excludeFromContext,
    running ? pendingBash : log.container,
  )
  if (!running) log.endTurn()
  params.requestRender()
  const bashId = randomUUID()
  let output = ''
  params.bashOutputListeners.set(bashId, (chunk) => {
    output += chunk
    block.update(output)
    params.requestRender()
  })
  try {
    const result = await session.execBash(command, {
      excludeFromContext,
      id: bashId,
    })
    block.setResult(result)
  } catch (error) {
    block.setFailed()
    params.addNotice(`Shell command failed: ${errorMessage(error)}`, 'error')
  } finally {
    params.bashOutputListeners.delete(bashId)
  }
  params.requestRender()
}

/**
 * Ctrl+B: moves every shell command the session runs in the foreground to the background, the
 * model's `bash` call and your own `!` command alike.
 */
export async function backgroundRunning(
  session: CliSessionClient,
  notice: (text: string, level: 'dim' | 'error') => void,
): Promise<void> {
  try {
    const ids = await session.runtime.jobs.promoteForeground(session.id)
    if (!ids.length) notice('No foreground command to background', 'dim')
    else await session.refresh().catch(() => {})
  } catch (error) {
    notice(errorMessage(error), 'error')
  }
}
