/**
 * `Start new threads` batch proposal card rendered inside Main Coordinator
 * conversations from H1 `propose_threads_card` segments or live store proposals.
 */

import { Check, CheckCircle2, MessageSquare, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useState } from 'react'
import type { ProjectThreadProposal } from '../../shared/projects.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useLiveMotionScope } from '../components/live-motion-context.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaFadeSlide } from '../ui/motion.ts'
import { projectStyles as styles } from './project-styles.ts'

export type ProposalStartOverrides = {
  notifyMain?: boolean
}

export function ProposeThreadsCard({
  proposal,
  defaultEngine = 'codex',
  onStartItem,
  onDismissItem,
  onStartAll,
  onOpenThread,
}: {
  proposal: ProjectThreadProposal
  defaultEngine?: string
  onStartItem: (
    proposalId: string,
    itemId: string,
    overrides?: ProposalStartOverrides,
  ) => Promise<void>
  onDismissItem: (proposalId: string, itemId: string) => Promise<void>
  onStartAll: (
    proposalId: string,
    overrides?: ProposalStartOverrides,
  ) => Promise<void>
  onOpenThread: (threadId: string) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const liveMotion = useLiveMotionScope()
  const animateEnter =
    !reduced && liveMotion.claimToolEnter(`proposal:${proposal.id}`)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const defaultNotifyMain = Boolean(proposal.notifyMain)
  const [trackedProposalId, setTrackedProposalId] = useState(proposal.id)
  const [userEditedNotifyMain, setUserEditedNotifyMain] = useState(false)
  const [notifyMain, setNotifyMain] = useState(defaultNotifyMain)

  if (trackedProposalId !== proposal.id) {
    setTrackedProposalId(proposal.id)
    setUserEditedNotifyMain(false)
    setNotifyMain(defaultNotifyMain)
  } else if (!userEditedNotifyMain && notifyMain !== defaultNotifyMain) {
    setNotifyMain(defaultNotifyMain)
  }

  const visibleItems = proposal.items.filter(
    (item) => item.status !== 'dismissed',
  )
  if (visibleItems.length === 0) return null

  const pendingItems = visibleItems.filter((item) => item.status === 'pending')
  const allStarted =
    visibleItems.length > 0 &&
    visibleItems.every((item) => item.status === 'started')

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key)
    setError(null)
    try {
      await fn()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <motion.section
      className={styles.proposalCard}
      data-propose-threads-card={proposal.id}
      aria-label={t('projects.v2.proposal.heading')}
      {...velaFadeSlide(reduced, { y: 6, animateEnter })}
    >
      <header className={styles.proposalHead}>
        <span>{t('projects.v2.proposal.heading')}</span>
        <span className="font-mono text-[11px] text-subtle">
          {proposal.summary || t('projects.v2.proposal.autoWorktree')}
        </span>
      </header>
      <div className={styles.proposalBody}>
        {visibleItems.map((item) => {
          const engine = item.engine?.engine ?? defaultEngine
          const host = item.machine ? `ssh · ${item.machine}` : 'local'
          const isStarted = item.status === 'started'
          const isFailed = item.status === 'failed'
          const rowBusy = busyKey !== null

          return (
            <div
              key={item.id}
              className={styles.proposalRow}
              data-proposal-item={item.id}
              data-proposal-item-status={item.status}
            >
              <span className={styles.proposalIcon} aria-hidden="true">
                <MessageSquare size={15} />
              </span>
              <div className={styles.proposalInfo}>
                <div className={styles.proposalTitle}>{item.title}</div>
                {item.prompt ? (
                  <div className={styles.proposalDesc}>{item.prompt}</div>
                ) : null}
                <div className={styles.proposalMeta}>
                  <AgentIcon engine={engine} size={12} />
                  <span>{engine}</span>
                  <span aria-hidden="true">·</span>
                  <span>{host}</span>
                  {item.branchName ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{item.branchName}</span>
                    </>
                  ) : null}
                </div>
                {isFailed && item.error ? (
                  <p className="m-0 mt-1 text-[11.5px] text-accent-ink">
                    {item.error}
                  </p>
                ) : null}
              </div>
              <div className={styles.proposalActions}>
                {isStarted && item.threadId ? (
                  <button
                    type="button"
                    className={styles.btnOutline}
                    onClick={() => onOpenThread(item.threadId!)}
                  >
                    {t('projects.v2.proposal.open')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={styles.btnOutline}
                      disabled={rowBusy}
                      data-proposal-start={item.id}
                      onClick={() =>
                        void runAction(`start:${item.id}`, () =>
                          onStartItem(proposal.id, item.id, { notifyMain }),
                        )
                      }
                    >
                      {t('projects.v2.proposal.start')}
                    </button>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      disabled={rowBusy}
                      aria-label={t('projects.v2.proposal.dismissAria', {
                        title: item.title,
                      })}
                      title={t('projects.v2.proposal.dismiss')}
                      data-proposal-dismiss={item.id}
                      onClick={() =>
                        void runAction(`dismiss:${item.id}`, () =>
                          onDismissItem(proposal.id, item.id),
                        )
                      }
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </div>
          )
        })}

        {error ? (
          <p className="m-0 pt-1 text-[12px] text-accent-ink" role="alert">
            {error}
          </p>
        ) : null}

        <footer className={styles.proposalFooter}>
          {pendingItems.length > 0 ? (
            <>
              <label
                className={styles.proposalNotifyToggle}
                data-proposal-notify-toggle={proposal.id}
              >
                <input
                  type="checkbox"
                  className="pointer-events-none absolute m-0 size-px opacity-0"
                  checked={notifyMain}
                  disabled={busyKey !== null}
                  data-proposal-notify-main={proposal.id}
                  onChange={(e) => {
                    setUserEditedNotifyMain(true)
                    setNotifyMain(e.target.checked)
                  }}
                />
                <span
                  className={cn(
                    styles.proposalNotifyBox,
                    notifyMain
                      ? 'border-button bg-button'
                      : 'border-border-strong bg-canvas',
                  )}
                  aria-hidden="true"
                >
                  {notifyMain ? <Check size={11} strokeWidth={2.5} /> : null}
                </span>
                <span className="truncate">
                  {t('projects.v2.proposal.notifyMainLabel')}
                </span>
              </label>
              <button
                type="button"
                className={cn(styles.btnPrimary, 'ml-auto')}
                disabled={busyKey !== null}
                data-proposal-start-all={proposal.id}
                onClick={() =>
                  void runAction('all', () =>
                    onStartAll(proposal.id, { notifyMain }),
                  )
                }
              >
                {t('projects.v2.proposal.startBatch', {
                  count: pendingItems.length,
                })}
              </button>
            </>
          ) : allStarted ? (
            <span className={styles.proposalDoneNote}>
              <CheckCircle2 size={14} aria-hidden="true" />
              <span>{t('projects.v2.proposal.allStarted')}</span>
            </span>
          ) : null}
        </footer>
      </div>
    </motion.section>
  )
}
