import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { errorMessage } from '../store.ts'
import { vela } from '../vela.ts'
import styles from './changes-view.module.css'

type Load = { key: string; result?: SessionDiff; error?: string }
function useDiff(
  sessionId: string,
  scope: SessionDiffOptions['scope'],
  refresh: number,
  path?: string,
  enabled = true,
) {
  const [load, setLoad] = useState<Load>()
  const key = JSON.stringify([sessionId, scope, refresh, path])
  useEffect(() => {
    if (!enabled) return
    let active = true
    void vela.sessionDiff(sessionId, { scope, path }).then(
      (result) => {
        if (active) setLoad({ key, result })
      },
      (cause) => {
        if (active) setLoad({ key, error: errorMessage(cause) })
      },
    )
    return () => {
      active = false
    }
  }, [sessionId, scope, path, key, enabled])
  return enabled && load?.key === key ? load : undefined
}

export function ChangesView({ session }: { session: Session }) {
  const [scope, setScope] = useState<SessionDiffOptions['scope']>(
    session.worktreeId ? 'branch' : 'working',
  )
  const [selection, select] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const list = useDiff(session.sessionId, scope, refresh)
  const files = list?.result?.files
  const file = files?.find((item) => item.path === selection) ?? files?.[0]
  const detail = useDiff(
    session.sessionId,
    scope,
    refresh,
    file?.path,
    Boolean(file && !file.binary),
  )
  const patch = detail?.result?.patch
  return (
    <section className={styles.changes} aria-label="Checkout changes">
      <div className={styles.tools}>
        {session.worktreeId ? (
          <select
            aria-label="Diff scope"
            value={scope}
            onChange={(e) =>
              setScope(e.target.value as SessionDiffOptions['scope'])
            }
          >
            <option value="branch">Branch changes</option>
            <option value="working">Working changes</option>
          </select>
        ) : (
          <strong>Working changes</strong>
        )}
        <button
          type="button"
          aria-label="Refresh changes"
          title="Refresh changes"
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      {list?.error ? (
        <p role="alert">{list.error}</p>
      ) : !files ? (
        <p role="status">Loading changes…</p>
      ) : !files.length ? (
        <p>No changed files.</p>
      ) : (
        <>
          <ul className={styles.files} aria-label="Changed files">
            {files.map((item) => (
              <li key={item.path}>
                <button
                  type="button"
                  aria-pressed={item.path === file?.path}
                  onClick={() => select(item.path)}
                >
                  <span className={styles.path} title={item.path}>
                    {item.path}
                  </span>
                  {item.binary ? (
                    <span>Binary</span>
                  ) : (
                    <span className={styles.stats}>
                      <span>+{item.additions}</span>{' '}
                      <span>−{item.deletions}</span>
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
          {file && (
            <section className={styles.detail} aria-label="File diff">
              <strong className={styles.fileName}>{file.path}</strong>
              {file.binary || patch?.binary ? (
                <p>Binary file</p>
              ) : detail?.error ? (
                <p role="alert">{detail.error}</p>
              ) : !patch ? (
                <p role="status">Loading diff…</p>
              ) : (
                <>
                  {patch.truncated && (
                    <p role="status">Showing a truncated diff.</p>
                  )}
                  <pre className={styles.patch}>
                    <code>{patch.text}</code>
                  </pre>
                </>
              )}
            </section>
          )}
        </>
      )}
    </section>
  )
}
