/**
 * Collapsible **Pending Decisions** block rendered at the top of `Overview › Threads`
 * (keeping strictly 3 tabs: `Threads | Library | Routines`).
 *
 * Aggregates:
 * 1. Pending `Proposals` (with quick Start / Jump / Dismiss)
 * 2. Pending `P2P Approvals` (3-button Allow once / Always allow / Deny)
 * 3. `Needs you` (`waiting_human`) threads
 */

import {
  ChevronRight,
  ListChecks,
  MessageSquare,
  ShieldAlert,
} from 'lucide-react'
import { useState } from 'react'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectDecisionSelection,
  ProjectMessage,
  ProjectThreadProposal,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { ProjectDecisionCard } from './project-decision-card.tsx'
import { ProjectErrorAlert } from './project-dialog-footer.tsx'
import { projectStyles as styles } from './project-styles.ts'

export type WaitingThreadDecisionItem = {
  thread: ProjectThreadRef
  step: string
}

export type OverviewDecisionProps = {
  pendingDecisionMessages?: readonly ProjectMessage[]
  pendingProposals?: readonly ProjectThreadProposal[]
  pendingP2PApprovals?: readonly P2PApprovalRequest[]
  projectNameBySlug?: ReadonlyMap<string, string>
  decisionDisabled?: boolean
  isDecisionSubmitting?: (messageId: string) => boolean
  onSubmitDecision?: (
    messageId: string,
    selections: ProjectDecisionSelection[],
  ) => Promise<void>
  onJumpToMessage?: (messageId: string) => void
  onStartProposalItem?: (proposalId: string, itemId: string) => Promise<void>
  onDismissProposalItem?: (proposalId: string, itemId: string) => Promise<void>
  onStartAllProposal?: (proposalId: string) => Promise<void>
  onResolveP2P?: (
    approvalId: string,
    decision: P2PApprovalDecision,
  ) => Promise<void>
}

export function OverviewPendingDecisions({
  pendingDecisionMessages = [],
  pendingProposals = [],
  pendingP2PApprovals = [],
  waitingThreads,
  projectNameBySlug,
  decisionDisabled = false,
  isDecisionSubmitting,
  onOpenThread,
  onSubmitDecision,
  onJumpToMessage,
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

  const activeDecisions = pendingDecisionMessages.filter(
    (m) => (m.decisions?.length ?? 0) > 0 && !m.decisionResolution,
  )
  const activeProposals = pendingProposals.filter(
    (p) =>
      p.status === 'pending' &&
      p.items.some((item) => item.status === 'pending'),
  )
  const activeP2P = pendingP2PApprovals.filter((r) => r.status === 'pending')
  const totalCount =
    activeDecisions.length +
    activeProposals.length +
    activeP2P.length +
    waitingThreads.length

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
          <ProjectErrorAlert
            message={actionError}
            className="px-2.5 py-1.5 rounded-[8px] text-[11.5px]"
          />

          {activeDecisions.map((msg) => (
            <div
              key={msg.id}
              className={cn(styles.decisionCard, 'border-need-ring')}
              data-decision-message={msg.id}
            >
              <div className={styles.decisionHead}>
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <ListChecks
                    size={12}
                    className="text-accent-ink flex-none"
                    aria-hidden="true"
                  />
                  <span className="font-semibold text-ink truncate">
                    {t('projects.v3.decisions.cardHeading')}
                  </span>
                </span>
                <div className="flex items-center gap-1.5 flex-none">
                  {onJumpToMessage ? (
                    <button
                      type="button"
                      className={styles.decisionSmallGhost}
                      data-decision-jump={msg.id}
                      onClick={() => onJumpToMessage(msg.id)}
                    >
                      {t('projects.v3.decisions.jumpToMessage')}
                    </button>
                  ) : null}
                  <span className={styles.decisionBadge}>
                    {t('projects.v3.decisions.decisionBadge')}
                  </span>
                </div>
              </div>

              <ProjectDecisionCard
                messageId={msg.id}
                decisions={msg.decisions!}
                resolution={msg.decisionResolution}
                compact
                disabled={decisionDisabled}
                submitting={isDecisionSubmitting?.(msg.id)}
                onSubmit={onSubmitDecision}
              />
            </div>
          ))}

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
                    {(
                      [
                        [
                          'allow_once',
                          styles.decisionSmallBtn,
                          'projects.p2p.allowOnce',
                        ],
                        [
                          'always_allow',
                          styles.decisionSmallPrimary,
                          'projects.p2p.alwaysAllow',
                        ],
                        [
                          'deny',
                          styles.decisionSmallDanger,
                          'projects.p2p.deny',
                        ],
                      ] as const
                    ).map(([decision, cls, labelKey]) => (
                      <button
                        key={decision}
                        type="button"
                        className={cls}
                        disabled={busyKey !== null}
                        data-decision-p2p-action={decision}
                        onClick={() =>
                          void runAction(`p2p:${req.id}:${decision}`, () =>
                            onResolveP2P(req.id, decision),
                          )
                        }
                      >
                        {t(labelKey)}
                      </button>
                    ))}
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
