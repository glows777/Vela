/**
 * Cross-project 3-button P2P approval card (`Allow once` / `Always allow` / `Deny`)
 * rendered inside Main Coordinator conversations.
 */

import { CheckCircle2 } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
} from '../../shared/projects.ts'
import { useLiveMotionScope } from '../components/live-motion-context.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaFadeSlide } from '../ui/motion.ts'
import { useProjectDialogAsync } from './project-dialog-footer.tsx'
import { projectStyles as styles } from './project-styles.ts'

export function P2PApprovalCard({
  request,
  fromName,
  toName,
  hostBadge,
  onResolve,
}: {
  request: P2PApprovalRequest
  fromName?: string
  toName?: string
  hostBadge?: string
  onResolve: (
    approvalId: string,
    decision: P2PApprovalDecision,
  ) => Promise<void>
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const liveMotion = useLiveMotionScope()
  const animateEnter =
    !reduced && liveMotion.claimToolEnter(`p2p:${request.id}`)
  const action = useProjectDialogAsync()
  const settled = request.status !== 'pending'
  const sourceLabel = fromName || request.fromProjectSlug
  const targetLabel = toName || request.toProjectSlug

  return (
    <motion.section
      className={cn(
        styles.p2pCard,
        '[transition:border-color_160ms_var(--vela-ease-standard)]',
        settled && styles.p2pCardSettled,
      )}
      data-p2p-approval-card={request.id}
      data-p2p-status={request.status}
      aria-label={t('projects.p2p.heading')}
      {...velaFadeSlide(reduced, { y: 6, animateEnter })}
    >
      <header className={styles.p2pHead}>
        {!settled ? (
          <span
            className="size-[7px] rounded-full flex-none bg-accent shadow-[0_0_0_2.5px_var(--vela-accent-soft)]"
            aria-hidden="true"
          />
        ) : null}
        <span>{t('projects.p2p.heading')}</span>
        <span className={styles.p2pRoute}>
          {sourceLabel} → {targetLabel}
        </span>
        {hostBadge ? (
          <span className={styles.p2pRoute} data-home-host-badge={hostBadge}>
            {hostBadge}
          </span>
        ) : null}
      </header>

      <div className={styles.p2pPreview}>{request.body}</div>

      {action.error ? (
        <p className="m-0 text-[12px] text-accent-ink" role="alert">
          {action.error}
        </p>
      ) : null}

      {!settled ? (
        <div className={styles.p2pActions}>
          {(
            [
              ['allow_once', styles.btnOutline, 'projects.p2p.allowOnce'],
              ['always_allow', styles.btnPrimary, 'projects.p2p.alwaysAllow'],
              ['deny', styles.btnGhostDanger, 'projects.p2p.deny'],
            ] as const
          ).map(([decision, cls, labelKey]) => (
            <button
              key={decision}
              type="button"
              className={cls}
              disabled={action.pending}
              data-p2p-decision={decision}
              onClick={() =>
                void action.run(() => onResolve(request.id, decision))
              }
            >
              {t(labelKey)}
            </button>
          ))}
          <span className={styles.p2pHint}>
            {t('projects.p2p.alwaysAllowHint')}
          </span>
        </div>
      ) : request.status === 'allowed_once' ||
        request.status === 'always_allowed' ? (
        <div className={styles.proposalDoneNote}>
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>
            {request.status === 'allowed_once'
              ? t('projects.p2p.settledOnce', { target: targetLabel })
              : t('projects.p2p.settledAlways', {
                  from: sourceLabel,
                  to: targetLabel,
                })}
          </span>
        </div>
      ) : (
        <div className="text-[12.5px] text-muted">
          {t('projects.p2p.settledDenied')}
        </div>
      )}
    </motion.section>
  )
}
