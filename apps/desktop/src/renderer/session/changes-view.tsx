import { RefreshCw } from 'lucide-react'
import { LayoutGroup } from 'motion/react'
import { Fragment, useEffect, useId, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { errorMessage } from '../store.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { NavPill } from '../ui/nav-pill.tsx'
import { vela } from '../vela.ts'
import { styles } from './changes-view-styles.ts'

export type DiffLoad = {
  target: string
  key: string
  result?: SessionDiff
  error?: string
}

/** Keeps the prior loaded diff visible during background refreshes of the same session/scope/path. */
export function selectVisibleDiff(
  load: DiffLoad | undefined,
  target: string,
  key: string,
  enabled: boolean,
): DiffLoad | undefined {
  if (!enabled || !load || load.target !== target) return undefined
  if (load.error && load.key !== key) return undefined
  return load
}

function useDiff(
  sessionId: string,
  scope: SessionDiffOptions['scope'],
  refresh: string,
  path?: string,
  enabled = true,
) {
  const [load, setLoad] = useState<DiffLoad>()
  const target = JSON.stringify([sessionId, scope, path])
  const key = JSON.stringify([sessionId, scope, refresh, path])
  useEffect(() => {
    if (!enabled) return
    let active = true
    void vela.sessionDiff(sessionId, { scope, path }).then(
      (result) => {
        if (active) setLoad({ target, key, result })
      },
      (cause) => {
        if (active) setLoad({ target, key, error: errorMessage(cause) })
      },
    )
    return () => {
      active = false
    }
  }, [sessionId, scope, path, target, key, enabled])
  return selectVisibleDiff(load, target, key, enabled)
}

function patchLineClass(line: string) {
  if (line.startsWith('+') && !line.startsWith('+++'))
    return `${styles.diffLine} ${styles.diffAdd}`
  if (line.startsWith('-') && !line.startsWith('---'))
    return `${styles.diffLine} ${styles.diffDel}`
  if (line.startsWith('@@')) return `${styles.diffLine} ${styles.diffHunk}`
  return styles.diffLine
}

export function ChangesView({ session }: { session: Session }) {
  const [scope, setScope] = useState<SessionDiffOptions['scope']>(
    session.worktreeId ? 'branch' : 'working',
  )
  const groupId = useId()
  const [selection, select] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const effectiveScope = session.worktreeId ? scope : 'working'
  const revision = `${refresh}:${session.state}:${session.updatedAt}`
  const list = useDiff(session.sessionId, effectiveScope, revision)
  const files = list?.result?.files
  const file = files?.find((item) => item.path === selection) ?? files?.[0]
  const detail = useDiff(
    session.sessionId,
    effectiveScope,
    revision,
    file?.path,
    Boolean(file && !file.binary),
  )
  const patch = detail?.result?.patch
  return (
    <section className={styles.changes} aria-label="Checkout changes">
      <div className={styles.tools}>
        {session.worktreeId ? (
          <MacSegmented
            label="Diff scope"
            value={effectiveScope}
            onChange={setScope}
            options={[
              { value: 'branch', label: 'Branch' },
              { value: 'working', label: 'Working' },
            ]}
          />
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
          <LayoutGroup id={`${groupId}-files`}>
            <ul className={styles.files} aria-label="Changed files">
              {files.map((item) => {
                const active = item.path === file?.path
                return (
                  <li key={item.path}>
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => select(item.path)}
                    >
                      {active ? (
                        <NavPill
                          layoutId="changes-file-pill"
                          dependency={file?.path}
                          className="bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_rgba(215,246,226,0.14)]"
                        />
                      ) : null}
                      <span
                        className={`relative z-[1] ${styles.path}`}
                        title={item.path}
                      >
                        {item.path}
                      </span>
                      {item.binary ? (
                        <span className="relative z-[1]">Binary</span>
                      ) : (
                        <span className={`relative z-[1] ${styles.stats}`}>
                          <span>+{item.additions}</span>{' '}
                          <span>−{item.deletions}</span>
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          </LayoutGroup>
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
                    <code>
                      {(() => {
                        const lines = patch.text.split('\n')
                        const seen = new Map<string, number>()
                        return lines.map((line, index) => {
                          const count = (seen.get(line) ?? 0) + 1
                          seen.set(line, count)
                          return (
                            <Fragment key={`${line}:${count}`}>
                              <span className={patchLineClass(line)}>
                                {line}
                              </span>
                              {index < lines.length - 1 ? '\n' : ''}
                            </Fragment>
                          )
                        })
                      })()}
                    </code>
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
