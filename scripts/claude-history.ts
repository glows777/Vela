import { isDeepStrictEqual } from 'node:util'
import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk'

// Run once in a child with its own CLAUDE_CONFIG_DIR. Only opaque identifiers
// cross stdout. The transcript stays in Claude's store.
async function history({
  id,
  dir,
  fork,
  entry,
}: {
  id: string
  dir: string
  fork: boolean
  entry?: string
}) {
  const messages = await getSessionMessages(id, { dir })
  if (!messages.length) return { found: false }
  if (messages.some((row) => row.session_id !== id))
    throw Error('Claude history returned a different session')
  if (!fork) return { found: true }

  let end = messages.length - 1
  if (entry !== undefined) {
    const [position, uuid, extra] = entry.split(':')
    const index = messages.findIndex((row) => row.uuid === uuid)
    if (position !== 'before' && position !== 'after')
      throw Error('Invalid Claude fork position')
    const role = position === 'before' ? 'user' : 'assistant'
    if (
      extra !== undefined ||
      index < 0 ||
      messages[index]?.type !== role ||
      messages.some((row, i) => i !== index && row.uuid === uuid)
    )
      throw Error('Claude fork point is missing or ambiguous')
    end = position === 'before' ? index - 1 : index
  }
  const point = messages[end]
  if (!point || messages.filter((row) => row.uuid === point.uuid).length !== 1)
    throw Error('Claude needs a unique preceding message to fork here')
  const { sessionId } = await forkSession(id, {
    dir,
    upToMessageId: point.uuid,
  })
  if (!sessionId || sessionId === id)
    throw Error('Invalid Claude child identity')
  const child = await getSessionMessages(sessionId, { dir })
  // Claude regenerates UUIDs when copying the prefix.
  if (
    child.length !== end + 1 ||
    child.some(
      (row, i) =>
        row.session_id !== sessionId ||
        row.type !== messages[i]?.type ||
        !isDeepStrictEqual(row.message, messages[i]?.message),
    )
  )
    throw Error('Claude fork does not match the selected history')
  return { found: true, sessionId }
}

try {
  let input = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk
  console.log(JSON.stringify(await history(JSON.parse(input))))
} catch {
  console.log(JSON.stringify({ error: 'history verification failed' }))
  process.exitCode = 1
}
