/**
 * Collapsible **Pending Decisions** block rendered at the top of `Overview › Threads`
 * (keeping strictly 3 tabs: `Threads | Library | Routines`).
 *
 * Aggregates:
 * 1. Pending `Proposals` (with quick Start / Jump / Dismiss)
 * 2. Pending `P2P Approvals` (3-button Allow once / Always allow / Deny)
 * 3. `Needs you` (`waiting_human`) threads
 */

import { ChevronRight, MessageSquare, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectThreadProposal,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { projectStyles as styles } from './project-styles.ts'

export type WaitingThreadDecisionItem = {
  thread: ProjectThreadRef
  step: string
}

export type OverviewDecisionProps = {
  pendingProposals?: readonly ProjectThreadProposal[]
  pendingP2PApprovals?: readonly P2PApprovalRequest[]
  projectNameBySlug?: ReadonlyMap<string, string>
  onStartProposalItem?: (proposalId: string, itemId: string) => Promise<void>
  onDismissProposalItem?: (proposalId: string, itemId: string) => Promise<void>
  onStartAllProposal?: (proposalId: string) => Promise<void>
  onResolveP2P?: (
    approvalId: string,
    decision: P2PApprovalDecision,
  ) => Promise<void>
}

export function OverviewPendingDecisions({
  pendingProposals = [],
  pendingP2PApprovals = [],
  waitingThreads,
  projectNameBySlug,
  onOpenThread,
  onStartProposalItem,
  onDismissProposalItem,
  onStartAllProposal,
  onResolveP2P,
}: OverviewDecisionProps & {
  waitingThreads: readonly WaitingThreadDecisionItem[]
  onOpenThread: (threadId: string) => void
}) {
  const { t } = useI18n()
  const [collapsed, setCollapsed] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const activeProposals = pendingProposals.filter(
    (p) =>
      p.status === 'pending' &&
      p.items.some((item) => item.status === 'pending'),
  )
  const activeP2P = pendingP2PApprovals.filter((r) => r.status === 'pending')
  const totalCount =
    activeProposals.length + activeP2P.length + waitingThreads.length

  if (totalCount === 0) return null

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busyKey !== null) return
    setBusyKey(key)
    setActionError(null)
    try {
      await fn()
    } catch (cause) {
      setActionError(errorMessage(cause))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <section
      className={styles.statusGroup}
      data-overview-pending-decisions="true"
      aria-label={t('projects.v3.decisions.heading')}
    >
      <button
        type="button"
        className={cn(styles.groupBar, styles.groupBarWaiting)}
        aria-expanded={!collapsed}
        data-pending-decisions-toggle="true"
        onClick={() => setCollapsed((prev) => !prev)}
      >
        <ChevronRight
          size={13}
          className={cn(
            'flex-none transition-transform duration-[180ms] ease-vela-spring',
            !collapsed && 'rotate-90',
          )}
          aria-hidden="true"
        />
        <span>{t('projects.v3.decisions.heading')}</span>
        <span className={styles.groupCount}>{totalCount}</span>
      </button>

      <Collapsible open={!collapsed}>
        <div className="flex flex-col gap-2 pt-1">
          {actionError ? (
            <p
              className="m-0 px-2.5 py-1.5 rounded-[8px] border border-need-ring bg-need-soft text-[11.5px] text-accent-ink"
              role="alert"
            >
              {actionError}
            </p>
          ) : null}

          {activeProposals.map((proposal) => {
            const visibleItems = proposal.items.filter(
              (item) => item.status !== 'dismissed',
            )
            const pendingItems = visibleItems.filter(
              (item) => item.status === 'pending',
            )
            const previewItems = visibleItems.slice(0, 3)
            const extraCount = visibleItems.length - previewItems.length

            return (
              <div
                key={proposal.id}
                className={styles.decisionCard}
                data-decision-proposal={proposal.id}
              >
                <div className={styles.decisionHead}>
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <MessageSquare
                      size={12}
                      className="text-muted flex-none"
                      aria-hidden="true"
                    />
                    <span className="font-semibold text-ink truncate">
                      {proposal.summary || t('projects.proposal.heading')}
                    </span>
                  </span>
                  <span className={styles.decisionBadge}>
                    {t('projects.v3.decisions.proposalBadge')}
                  </span>
                </div>

                <div className="flex flex-col gap-1">
                  {previewItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 text-[12px]"
                      data-decision-proposal-item={item.id}
                    >
                      <span className="text-ink truncate min-w-0">
                        {item.title}
                      </span>
                      {item.status === 'started' && item.threadId ? (
                        <button
                          type="button"
                          className={styles.decisionSmallBtn}
                          data-decision-proposal-open={item.threadId}
                          onClick={() => onOpenThread(item.threadId!)}
                        >
                          {t('projects.v3.decisions.openThread')}
                        </button>
                      ) : item.status === 'pending' && onStartProposalItem ? (
                        <button
                          type="button"
                          className={styles.decisionSmallBtn}
                          disabled={busyKey !== null}
                          data-decision-proposal-start={item.id}
                          onClick={() =>
                            void runAction(
                              `prop:${proposal.id}:${item.id}`,
                              () => onStartProposalItem(proposal.id, item.id),
                            )
                          }
                        >
                          {t('projects.proposal.start')}
                        </button>
                      ) : null}
                    </div>
                  ))}
                  {extraCount > 0 ? (
                    <span className="text-[11px] text-subtle">
                      {t('projects.v3.decisions.moreItems', {
                        count: extraCount,
                      })}
                    </span>
                  ) : null}
                </div>

                {pendingItems.length > 0 &&
                (onStartAllProposal || onDismissProposalItem) ? (
                  <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-t-hairline">
                    {onDismissProposalItem ? (
                      <button
                        type="button"
                        className={styles.decisionSmallGhost}
                        disabled={busyKey !== null}
                        data-decision-proposal-dismiss={proposal.id}
                        onClick={() =>
                          void runAction(`dismiss:${proposal.id}`, async () => {
                            for (const item of pendingItems) {
                              await onDismissProposalItem(proposal.id, item.id)
                            }
                          })
                        }
                      >
                        {t('projects.v3.decisions.dismissAll')}
                      </button>
                    ) : null}
                    {onStartAllProposal ? (
                      <button
                        type="button"
                        className={styles.decisionSmallPrimary}
                        disabled={busyKey !== null}
                        data-decision-proposal-start-all={proposal.id}
                        onClick={() =>
                          void runAction(`startAll:${proposal.id}`, () =>
                            onStartAllProposal(proposal.id),
                          )
                        }
                      >
                        {t('projects.proposal.startBatch', {
                          count: pendingItems.length,
                        })}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })}

          {activeP2P.map((req) => {
            const fromLabel =
              projectNameBySlug?.get(req.fromProjectSlug) ?? req.fromProjectSlug
            const toLabel =
              projectNameBySlug?.get(req.toProjectSlug) ?? req.toProjectSlug
            return (
              <div
                key={req.id}
                className={cn(styles.decisionCard, 'border-need-ring')}
                data-decision-p2p={req.id}
              >
                <div className={styles.decisionHead}>
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <ShieldAlert
                      size={12}
                      className="text-accent-ink flex-none"
                      aria-hidden="true"
                    />
                    <span className="font-mono text-[11px] text-ink truncate">
                      {fromLabel} → {toLabel}
                    </span>
                  </span>
                  <span className={styles.decisionBadge}>
                    {t('projects.v3.decisions.p2pBadge')}
                  </span>
                </div>
                <p className="m-0 text-[12px] text-muted leading-[1.45] line-clamp-2">
                  {req.body}
                </p>
                {onResolveP2P ? (
                  <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                    <button
                      type="button"
                      className={styles.decisionSmallBtn}
                      disabled={busyKey !== null}
                      data-decision-p2p-action="allow_once"
                      onClick={() =>
                        void runAction(`p2p:${req.id}:once`, () =>
                          onResolveP2P(req.id, 'allow_once'),
                        )
                      }
                    >
                      {t('projects.p2p.allowOnce')}
                    </button>
                    <button
                      type="button"
                      className={styles.decisionSmallPrimary}
                      disabled={busyKey !== null}
                      data-decision-p2p-action="always_allow"
                      onClick={() =>
                        void runAction(`p2p:${req.id}:always`, () =>
                          onResolveP2P(req.id, 'always_allow'),
                        )
                      }
                    >
                      {t('projects.p2p.alwaysAllow')}
                    </button>
                    <button
                      type="button"
                      className={styles.decisionSmallDanger}
                      disabled={busyKey !== null}
                      data-decision-p2p-action="deny"
                      onClick={() =>
                        void runAction(`p2p:${req.id}:deny`, () =>
                          onResolveP2P(req.id, 'deny'),
                        )
                      }
                    >
                      {t('projects.p2p.deny')}
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })}

          {waitingThreads.map(({ thread, step }) => (
            <button
              key={thread.id}
              type="button"
              className={styles.decisionThreadRow}
              data-decision-waiting-thread={thread.id}
              onClick={() => onOpenThread(thread.id)}
            >
              <AgentIcon engine={thread.engine} size={13} />
              <span className="flex-1 min-w-0 flex flex-col text-left">
                <span className="text-[12.5px] font-semibold text-ink truncate">
                  {thread.title}
                </span>
                <span className="text-[11.5px] text-muted truncate">
                  {step}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 flex-none text-[11px] font-medium text-accent-ink">
                <StatusMark
                  state="blocked"
                  size={12}
                  tone="accent"
                  className="flex-none"
                />
                <span>{t('projects.v3.decisions.needsYouBadge')}</span>
              </span>
            </button>
          ))}
        </div>
      </Collapsible>
    </section>
  )
}
