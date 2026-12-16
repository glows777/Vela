import { ArrowUpRight, ChevronDown, ChevronUp } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import { hasSessionDraft } from '../session/branch-drafts.ts'
import { velaMotion } from '../ui/motion.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { styles } from './sidebar-styles.ts'

const disclosureTransition = {
  duration: velaMotion.duration.quick,
  ease: velaMotion.ease.standard,
}

/** A disclosure group's children: they unfold and fold like an outline view. */
function TreeList({ open, children }: { open: boolean; children: ReactNode }) {
  const reduced = useReducedMotion() ?? false
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <motion.ul
          className={styles.treeList}
          initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={
            reduced
              ? { opacity: 1, transitionEnd: { overflow: 'visible' } }
              : {
                  height: 'auto',
                  opacity: 1,
                  transitionEnd: { overflow: 'visible' },
                }
          }
          exit={
            reduced
              ? { opacity: 0, overflow: 'hidden' }
              : { height: 0, opacity: 0, overflow: 'hidden' }
          }
          transition={reduced ? velaMotion.instant : disclosureTransition}
          style={{ overflow: 'hidden' }}
        >
          {children}
        </motion.ul>
      ) : null}
    </AnimatePresence>
  )
}

/** A sidebar row that slides in when it is added after the sidebar first renders. */
function TreeItem({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion() ?? false
  return (
    <motion.li
      layout={reduced ? false : 'position'}
      initial={reduced ? false : { opacity: 0, x: -6 }}
      animate={{ opacity: 1, x: 0 }}
      transition={reduced ? velaMotion.instant : disclosureTransition}
    >
      {children}
    </motion.li>
  )
}

function sessionDotClass(state: Session['state']): string {
  if (state === 'waiting') return styles.dot_waiting
  if (state === 'running' || state === 'queued') return styles.dot_running
  return styles.dot_idle
}

const PAGE = 5
const LIMIT = 20

export function SessionTree({
  expanded,
  sessions,
  activeId,
  pillDependency,
  onHistory,
  onOpen,
  onContext,
}: {
  expanded: boolean
  sessions: Session[]
  activeId?: string
  pillDependency?: string
  onHistory?: () => void
  onOpen: (session: Session) => void
  onContext: (session: Session, button: HTMLButtonElement) => void
}) {
  const [limit, setLimit] = useState(PAGE)
  const controls = useRef<HTMLDivElement>(null)
  const selected = useRef<HTMLButtonElement>(null)
  const adjusted = useRef<number | null>(null)
  const activeIndex = sessions.findIndex((s) => s.sessionId === activeId)
  const older = Boolean(onHistory) && activeIndex >= limit
  const rows = onHistory ? sessions.slice(0, limit) : sessions
  if (older) rows[limit - 1] = sessions[activeIndex]
  const more = limit < Math.min(LIMIT, sessions.length)
  useLayoutEffect(() => {
    if (expanded && activeId)
      selected.current?.scrollIntoView({ block: 'nearest' })
  }, [activeId, expanded])
  useLayoutEffect(() => {
    if (adjusted.current !== limit) return
    adjusted.current = null
    controls.current?.scrollIntoView({ block: 'nearest' })
  }, [limit])
  function resize(size: number) {
    adjusted.current = size
    setLimit(size)
  }
  return (
    <>
      <TreeList open={expanded && sessions.length > 0}>
        {rows.map((session) => {
          const current = session.sessionId === activeId
          return (
            <TreeItem key={session.sessionId}>
              <button
                type="button"
                className={styles.treeRow}
                title={session.task || 'New session'}
                ref={current ? selected : undefined}
                aria-current={current ? 'page' : undefined}
                data-older={(current && older) || undefined}
                onClick={() => onOpen(session)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  onContext(session, event.currentTarget)
                }}
              >
                {current ? (
                  <NavPill
                    layoutId="sidebar-nav-pill"
                    dependency={pillDependency}
                    className={styles.navPill}
                  />
                ) : null}
                <span
                  className={[styles.dot, sessionDotClass(session.state)].join(
                    ' ',
                  )}
                  aria-hidden="true"
                />
                <span className={styles.rowLabel}>
                  {session.task || 'New session'}
                </span>
                {hasSessionDraft(session.sessionId) ? (
                  <span className={styles.rowHint}>Draft</span>
                ) : current && older ? (
                  <span className={styles.rowHint}>
                    {new Date(session.updatedAt).toLocaleDateString('en-US', {
                      month: 'short',
                      day: 'numeric',
                    })}
                  </span>
                ) : null}
              </button>
            </TreeItem>
          )
        })}
      </TreeList>
      {onHistory && expanded && sessions.length > PAGE && (
        <div className={styles.moreBar} ref={controls}>
          {more && (
            <button type="button" onClick={() => resize(limit + PAGE)}>
              Show more
              <ChevronDown size={12} />
            </button>
          )}
          {limit > PAGE && (
            <button
              type="button"
              title="Show less"
              aria-label="Show less"
              onClick={() => resize(PAGE)}
            >
              {!more && 'Show less'}
              <ChevronUp size={12} />
            </button>
          )}
          {sessions.length > LIMIT && (
            <button type="button" className={styles.all} onClick={onHistory}>
              View all
              <ArrowUpRight size={12} />
            </button>
          )}
        </div>
      )}
    </>
  )
}
