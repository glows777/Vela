import { useEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import styles from './branching.module.css'
import { useSessionBranches } from './use-session-branches.ts'

function BookmarkInput({
  text,
  savedLabel,
  disabled,
  onSave,
}: {
  text: string
  savedLabel: string | undefined
  disabled: boolean
  onSave: (label: string | undefined) => Promise<boolean>
}) {
  const [value, setValue] = useState(savedLabel ?? '')
  useEffect(() => {
    setValue(savedLabel ?? '')
  }, [savedLabel])
  return (
    <input
      aria-label={`Bookmark for ${text}`}
      placeholder="Bookmark"
      value={value}
      disabled={disabled}
      onChange={(event) => setValue(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
      onBlur={() => {
        const trimmed = value.trim()
        if (trimmed === (savedLabel ?? '')) {
          setValue(savedLabel ?? '')
          return
        }
        void onSave(trimmed || undefined).then((ok) => {
          if (!ok) setValue(savedLabel ?? '')
        })
      }}
    />
  )
}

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
  const [acting, setActing] = useState(false)
  const actLock = useRef(false)
  const depth = new Map<string, number>()
  if (!info) return <p role="status">{error ?? 'Loading branches…'}</p>
  if (!info.native) return <p>This engine keeps its own session history.</p>
  if (!info.entries.length) return <p>No messages in this session yet.</p>
  const act = async (task: () => Promise<unknown>) => {
    if (actLock.current) return false
    actLock.current = true
    setActing(true)
    try {
      setNotice('')
      await task()
      await refresh()
      return true
    } catch (cause) {
      setNotice(errorMessage(cause))
      return false
    } finally {
      actLock.current = false
      setActing(false)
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
                disabled={blocked || acting}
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
              <BookmarkInput
                text={entry.text}
                savedLabel={entry.label}
                disabled={blocked || acting}
                onSave={(label) =>
                  act(() =>
                    vela.branchAction(session.sessionId, {
                      kind: 'label',
                      entryId: entry.id,
                      label,
                    }),
                  )
                }
              />
            </li>
          )
        })}
      </ul>
    </div>
  )
}
