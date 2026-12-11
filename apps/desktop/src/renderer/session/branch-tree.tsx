import { useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import styles from './branching.module.css'
import { useSessionBranches } from './use-session-branches.ts'

export function BranchTree({
  session,
  connected,
}: {
  session: Session
  connected: boolean
}) {
  const { info, blocked, refresh, error } = useSessionBranches(
    session,
    connected,
  )
  const [notice, setNotice] = useState('')
  const depth = new Map<string, number>()
  if (!info) return <p role="status">{error ?? 'Loading branches…'}</p>
  if (!info.native) return <p>This engine keeps its own session history.</p>
  if (!info.entries.length) return <p>No messages in this session yet.</p>
  const act = async (task: () => Promise<unknown>) => {
    try {
      setNotice('')
      await task()
      await refresh()
    } catch (cause) {
      setNotice(errorMessage(cause))
    }
  }
  return (
    <div className={styles.tree}>
      {notice && <p role="alert">{notice}</p>}
      <ul aria-label="Session branches">
        {info.entries.map((entry) => {
          const level = entry.parentId
            ? (depth.get(entry.parentId) ?? 0) + 1
            : 0
          depth.set(entry.id, level)
          return (
            <li
              key={entry.id}
              style={{ marginInlineStart: `${Math.min(level, 6) * 8}px` }}
            >
              <button
                type="button"
                className={styles.treeNode}
                disabled={blocked}
                aria-current={entry.active ? 'step' : undefined}
                onClick={() =>
                  void act(async () => {
                    const result = await vela.branchAction(session.sessionId, {
                      kind: 'navigate',
                      entryId: entry.id,
                      exact: true,
                      expectedLeafId: info.leafId,
                    })
                    if (result.cancelled) setNotice('Navigation cancelled.')
                  })
                }
              >
                <small>
                  {entry.role}
                  {entry.active ? ' · Active path' : ''}
                </small>
                {entry.text}
              </button>
              <input
                key={entry.label ?? ''}
                aria-label={`Bookmark for ${entry.text}`}
                placeholder="Bookmark"
                defaultValue={entry.label}
                disabled={blocked}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur()
                }}
                onBlur={(event) => {
                  const label = event.currentTarget.value.trim()
                  if (label !== (entry.label ?? ''))
                    void act(() =>
                      vela.branchAction(session.sessionId, {
                        kind: 'label',
                        entryId: entry.id,
                        label: label || undefined,
                      }),
                    )
                }}
              />
            </li>
          )
        })}
      </ul>
    </div>
  )
}
