import type { VelaDatabase } from '../db/index.ts'
import { isChannelEnabledInDb } from './channel-ingress.ts'
import type { ChannelBinding } from './channels.ts'
import type { ChannelBindingStore, SessionRecord } from './domain.ts'

export const CHANNEL_CURSOR_PREFIX = 'ch:'
export const DB_CURSOR_PREFIX = 'db:'

function isRootGroupDisabled(
  bindings: ChannelBindingStore,
  binding: ChannelBinding,
): boolean {
  if (!binding.threadId) return false
  const root = bindings.findByExternal(binding.channel, binding.externalId)
  return Boolean(root && !root.enabled)
}

export function isBindingActive(
  db: VelaDatabase,
  bindings: ChannelBindingStore,
  binding: ChannelBinding,
): boolean {
  return (
    binding.enabled &&
    isChannelEnabledInDb(db, binding.channel) &&
    !isRootGroupDisabled(bindings, binding)
  )
}

export function encodeChannelCursor(
  binding: ChannelBinding,
  cursor: string,
): string {
  return `${CHANNEL_CURSOR_PREFIX}${encodeURIComponent(binding.channel)}:${encodeURIComponent(binding.id)}:${cursor}`
}

export function decodeChannelCursor(
  binding: ChannelBinding,
  cursor: string | undefined,
): string | undefined {
  if (!cursor?.startsWith(CHANNEL_CURSOR_PREFIX)) return cursor
  const rest = cursor.slice(CHANNEL_CURSOR_PREFIX.length)
  const firstSep = rest.indexOf(':')
  const secondSep = firstSep === -1 ? -1 : rest.indexOf(':', firstSep + 1)
  if (firstSep === -1 || secondSep === -1) {
    throw new Error(
      'Invalid channel pagination cursor; restart pagination from the beginning',
    )
  }
  const cursorChannel = decodeURIComponent(rest.slice(0, firstSep))
  const cursorBindingId = decodeURIComponent(
    rest.slice(firstSep + 1, secondSep),
  )
  if (cursorChannel !== binding.channel || cursorBindingId !== binding.id) {
    throw new Error(
      'Pagination cursor belongs to a different channel binding; restart pagination from the beginning',
    )
  }
  return rest.slice(secondSep + 1)
}

export function resolveSessionChannelBinding(
  db: VelaDatabase,
  bindings: ChannelBindingStore,
  session: SessionRecord,
  matches: (binding: ChannelBinding) => boolean = () => true,
): ChannelBinding | undefined {
  const directRows = db.all<{ id: string }>(
    `SELECT id FROM channel_bindings
     WHERE session_id = ?
     ORDER BY enabled DESC, created_at ASC, rowid ASC`,
    session.id,
  )
  for (const row of directRows) {
    const binding = bindings.get(row.id)
    if (binding && matches(binding)) return binding
  }
  if (session.projectId) {
    const project = db.get<{ hub_session_id: string | null }>(
      'SELECT hub_session_id FROM projects WHERE id = ?',
      session.projectId,
    )
    const isProjectHub = project?.hub_session_id
      ? project.hub_session_id === session.id
      : session.kind === 'hub'
    if (isProjectHub) {
      const rootRows = db.all<{ id: string }>(
        `SELECT id FROM channel_bindings
         WHERE project_id = ? AND thread_id IS NULL
         ORDER BY enabled DESC, created_at ASC, rowid ASC`,
        session.projectId,
      )
      for (const row of rootRows) {
        const binding = bindings.get(row.id)
        if (binding && matches(binding)) return binding
      }
    }
  }
  return undefined
}
