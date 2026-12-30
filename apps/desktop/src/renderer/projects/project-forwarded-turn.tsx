/**
 * Quiet, default-collapsed disclosure row for Vela Projects v2 forwarded and
 * runtime-injected user turns (thread wake updates, cross-project P2P messages,
 * Main Coordinator handoff bootstraps, routine triggers, and leading thread
 * task prompts).
 *
 * Keeps the collapsed body mounted with `hidden` + `data-find-revealable="true"`
 * so in-session find (`⌘F`) discovers matches inside collapsed messages and
 * auto-reveals only the active match. Intentionally omits `data-role="user"` so
 * keyboard turn-jumping (`⌥⌘↑/↓`) targets human prompts while keeping
 * `data-reading-id` for scroll anchors and find highlighting.
 */

import { ChevronRight } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { type TransitionEvent, useEffect, useRef, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  ParsedProjectForwardedMessage,
  ProjectForwardedWakeState,
} from '../../shared/projects-forwarded.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { projectStyles as styles } from './project-styles.ts'

const CLOSE_SECONDS = 0.14

function formatWakeStateLabel(
  state: ProjectForwardedWakeState,
  t: TranslateFn,
): string {
  if (state === 'waiting_human') {
    return t('projects.v2.forwarded.stateWaiting')
  }
  if (state === 'completed') {
    return t('projects.v2.forwarded.stateCompleted')
  }
  return t('projects.v2.forwarded.stateFailed')
}

/** Formats a concise localized single-line summary for a folded project message. */
export function formatProjectForwardedLabel(
  item: ParsedProjectForwardedMessage,
  t: TranslateFn,
): string {
  switch (item.kind) {
    case 'forwarded_prompt':
      return t('projects.v2.thread.forwardedPrompt')
    case 'thread_update': {
      if (item.count > 1) {
        return t('projects.v2.forwarded.threadUpdatesCoalesced', {
          count: item.count,
        })
      }
      const target = item.threadTitle || item.routineName || item.threadId
      if (target) {
        if (item.state) {
          return t('projects.v2.forwarded.threadUpdateWithState', {
            target,
            state: formatWakeStateLabel(item.state, t),
          })
        }
        return t('projects.v2.forwarded.threadUpdate', { target })
      }
      return t('projects.v2.forwarded.threadUpdateGeneric')
    }
    case 'cross_project':
      return t('projects.v2.forwarded.crossProject', {
        project: item.fromName,
      })
    case 'main_handoff':
      return t('projects.v2.forwarded.mainHandoff', {
        project: item.projectName,
      })
    case 'routine_trigger':
      return t('projects.v2.forwarded.routineTrigger', {
        name: item.routineName,
      })
    case 'coordinator_relay':
      return t('projects.v2.forwarded.coordinatorRelay')
    case 'project_wake': {
      switch (item.wakeReason) {
        case 'event':
          return item.eventKind
            ? t('projects.v2.forwarded.projectWakeEvent', {
                event: item.eventKind,
              })
            : t('projects.v2.forwarded.projectWakeGeneric')
        case 'turn_unclosed_nudge':
          return t('projects.v2.forwarded.projectWakeNudge')
        case 'routine':
          return t('projects.v2.forwarded.projectWakeRoutine')
        case 'time_limit_wake':
        case 'quiet_wake':
        case 'catch_up_wake':
          return t('projects.v2.forwarded.projectWakeFollowUp')
      }
    }
  }
}

export function useRevealableDisclosure() {
  const motionReduced = useReducedMotion()
  const reduced =
    typeof window === 'undefined'
      ? true
      : (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ??
        motionReduced ??
        false)
  const [open, setOpen] = useState(false)
  const [settledClosed, setSettledClosed] = useState(true)
  const bodyRef = useRef<HTMLDivElement>(null)

  if (open && settledClosed) {
    setSettledClosed(false)
  } else if (!open && !settledClosed && reduced) {
    setSettledClosed(true)
  }

  useEffect(() => {
    if (open || settledClosed || reduced) return
    const timer = setTimeout(
      () => setSettledClosed(true),
      velaMotion.exitFallbackMs(CLOSE_SECONDS),
    )
    return () => clearTimeout(timer)
  }, [open, settledClosed, reduced])

  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const handleFindReveal = () => setOpen(true)
    el.addEventListener('vela:find-reveal', handleFindReveal)
    return () => el.removeEventListener('vela:find-reveal', handleFindReveal)
  }, [])

  const handleTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (
      !open &&
      event.target === event.currentTarget &&
      event.propertyName === 'grid-template-rows'
    ) {
      setSettledClosed(true)
    }
  }

  return { open, setOpen, settledClosed, reduced, bodyRef, handleTransitionEnd }
}

export function ProjectForwardedTurn({
  item,
  messageId,
}: {
  item: ParsedProjectForwardedMessage
  messageId?: string
}) {
  const { t } = useI18n()
  const {
    open,
    setOpen,
    settledClosed,
    reduced,
    bodyRef,
    handleTransitionEnd,
  } = useRevealableDisclosure()
  const label = formatProjectForwardedLabel(item, t)

  return (
    <div
      data-reading-id={messageId}
      data-project-forwarded={item.kind}
      className="min-w-0"
    >
      <button
        type="button"
        className={styles.forwardedLink}
        aria-expanded={open}
        data-project-forwarded-toggle={item.kind}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronRight
          size={13}
          className={cn(
            'flex-none transition-transform duration-[180ms] ease-vela-spring',
            open && 'rotate-90',
          )}
          aria-hidden="true"
        />
      </button>
      <div
        ref={bodyRef}
        hidden={!open && settledClosed}
        aria-hidden={!open || undefined}
        data-find-revealable="true"
        data-open={open ? 'true' : 'false'}
        data-instant={reduced || undefined}
        data-project-forwarded-body={item.kind}
        className="vela-collapsible"
        onTransitionEnd={handleTransitionEnd}
      >
        <div className="vela-collapsible-inner">
          <div className={styles.forwardedBox}>{item.body}</div>
        </div>
      </div>
    </div>
  )
}
