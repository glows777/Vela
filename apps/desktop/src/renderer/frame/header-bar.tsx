import { PanelRight } from 'lucide-react'
import type { Project } from '../../shared/bridge.ts'
import { projectName, projectTag, shortHomePath } from '../format.ts'
import styles from './header-bar.module.css'

/**
 * 44px conversation bar: page name, source and folder or Lark chat ID, a waiting
 * indicator, and the right-side sessions toggle.
 */
export function HeaderBar({
  project,
  homeDir,
  title,
  waiting = false,
  panelOpen,
  onTogglePanel,
}: {
  project?: Project
  homeDir?: string
  /** The page name when no project is open; Home otherwise. */
  title?: string
  waiting?: boolean
  panelOpen?: boolean
  onTogglePanel?: () => void
}) {
  const fullDetail =
    project?.channel === 'lark'
      ? project.name
        ? project.id
        : undefined
      : project?.cwd
  const detail =
    project?.channel === 'local'
      ? shortHomePath(
          project.cwd,
          (project.location?.environment ?? 'local') === 'local'
            ? homeDir
            : undefined,
        )
      : fullDetail
  return (
    <header className={styles.bar}>
      <h2 className={styles.title}>
        {project ? projectName(project) : (title ?? 'Home')}
      </h2>
      {project ? (
        <>
          <span
            className={[
              styles.tag,
              project.channel === 'lark' ? styles.tagLark : styles.tagLocal,
            ].join(' ')}
          >
            {projectTag(project)}
          </span>
          {detail ? (
            <span className={styles.path} title={fullDetail}>
              {detail}
            </span>
          ) : null}
        </>
      ) : null}
      <div className={styles.right}>
        {waiting ? (
          <p className={styles.waiting}>
            <span className={styles.dot} aria-hidden="true" />
            Waiting for you
          </p>
        ) : null}
        {onTogglePanel ? (
          <button
            type="button"
            className={styles.toggle}
            aria-label={panelOpen ? 'Hide sessions' : 'Show sessions'}
            aria-pressed={panelOpen}
            onClick={onTogglePanel}
          >
            <PanelRight size={15} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </header>
  )
}
