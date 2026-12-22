import { RefreshCw } from 'lucide-react'
import { LayoutGroup } from 'motion/react'
import { Fragment, useEffect, useId, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { useI18n } from '../i18n.tsx'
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
  targetKey: string,
  scope: SessionDiffOptions['scope'],
  refresh: string,
  loadDiff: (options: SessionDiffOptions) => Promise<SessionDiff>,
  path?: string,
  enabled = true,
) {
  const [load, setLoad] = useState<DiffLoad>()
  const loadDiffRef = useRef(loadDiff)
  loadDiffRef.current = loadDiff
  const target = JSON.stringify([targetKey, scope, path])
  const key = JSON.stringify([targetKey, scope, refresh, path])
  useEffect(() => {
    if (!enabled) return
    let active = true
    void loadDiffRef.current({ scope, path }).then(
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
  }, [scope, path, target, key, enabled])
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

export type ChangesViewProps =
  | {
      session: Session
      loadDiff?: (options: SessionDiffOptions) => Promise<SessionDiff>
      targetKey?: string
      revision?: string
      hasWorktree?: boolean
    }
  | {
      session?: undefined
      targetKey: string
      revision: string
      hasWorktree?: boolean
      loadDiff: (options: SessionDiffOptions) => Promise<SessionDiff>
    }

export function ChangesView({
  session,
  loadDiff,
  targetKey,
  revision,
  hasWorktree,
}: ChangesViewProps) {
  const { t } = useI18n()
  const resolvedTargetKey = targetKey ?? session?.sessionId ?? ''
  const resolvedHasWorktree = hasWorktree ?? Boolean(session?.worktreeId)
  const [scope, setScope] = useState<SessionDiffOptions['scope']>(
    resolvedHasWorktree ? 'branch' : 'working',
  )
  const groupId = useId()
  const [selection, select] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const effectiveScope = resolvedHasWorktree ? scope : 'working'
  const baseRevision =
    revision ?? (session ? `${session.state}:${session.updatedAt}` : '')
  const fullRevision = `${refresh}:${baseRevision}`
  const loader =
    loadDiff ??
    ((options: SessionDiffOptions) =>
      vela.sessionDiff(resolvedTargetKey, options))
  const list = useDiff(resolvedTargetKey, effectiveScope, fullRevision, loader)
  const files = list?.result?.files
  const file = files?.find((item) => item.path === selection) ?? files?.[0]
  const detail = useDiff(
    resolvedTargetKey,
    effectiveScope,
    fullRevision,
    loader,
    file?.path,
    Boolean(file && !file.binary),
  )
  const patch = detail?.result?.patch
  return (
    <section className={styles.changes} aria-label={t('chat.changes.aria')}>
      <div className={styles.tools}>
        {resolvedHasWorktree ? (
          <MacSegmented
            label={t('chat.changes.scopeAria')}
            value={effectiveScope}
            onChange={setScope}
            options={[
              { value: 'branch', label: t('chat.changes.scopeBranch') },
              { value: 'working', label: t('chat.changes.scopeWorking') },
            ]}
          />
        ) : (
          <strong>{t('chat.changes.workingHeading')}</strong>
        )}
        <button
          type="button"
          aria-label={t('chat.changes.refresh')}
          title={t('chat.changes.refresh')}
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      {list?.error ? (
        <p role="alert">{list.error}</p>
      ) : !files ? (
        <p role="status">{t('chat.changes.loading')}</p>
      ) : !files.length ? (
        <p>{t('chat.changes.empty')}</p>
      ) : (
        <>
          <LayoutGroup id={`${groupId}-files`}>
            <ul
              className={styles.files}
              aria-label={t('chat.changes.filesAria')}
            >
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
                          className="bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]"
                        />
                      ) : null}
                      <span
                        className={`relative z-[1] ${styles.path}`}
                        title={item.path}
                      >
                        {item.path}
                      </span>
                      {item.binary ? (
                        <span className="relative z-[1]">
                          {t('chat.changes.binary')}
                        </span>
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
            <section
              className={styles.detail}
              aria-label={t('chat.changes.diffAria')}
            >
              <strong className={styles.fileName}>{file.path}</strong>
              {file.binary || patch?.binary ? (
                <p>{t('chat.changes.binaryFile')}</p>
              ) : detail?.error ? (
                <p role="alert">{detail.error}</p>
              ) : !patch ? (
                <p role="status">{t('chat.changes.loadingDiff')}</p>
              ) : (
                <>
                  {patch.truncated && (
                    <p role="status">{t('chat.changes.truncated')}</p>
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
