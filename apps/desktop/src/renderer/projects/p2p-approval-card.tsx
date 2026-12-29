/**
 * Cross-project 3-button P2P approval card (`Allow once` / `Always allow` / `Deny`)
 * rendered inside Main Coordinator conversations from H1 `p2p_approval_card`
 * segments or live `p2p_approval_requested` store events.
 */

import { CheckCircle2 } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useState } from 'react'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
} from '../../shared/projects.ts'
import { useLiveMotionScope } from '../components/live-motion-context.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaFadeSlide } from '../ui/motion.ts'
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const settled = request.status !== 'pending'
  const sourceLabel = fromName || request.fromProjectSlug
  const targetLabel = toName || request.toProjectSlug

  const decide = async (decision: P2PApprovalDecision) => {
    if (busy || settled) return
    setBusy(true)
    setError(null)
    try {
      await onResolve(request.id, decision)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <motion.section
      className={cn(
        styles.p2pCard,
        '[transition:border-color_160ms_var(--vela-ease-standard)]',
        settled && styles.p2pCardSettled,
      )}
      data-p2p-approval-card={request.id}
      data-p2p-status={request.status}
      aria-label={t('projects.v2.p2p.heading')}
      {...velaFadeSlide(reduced, { y: 6, animateEnter })}
    >
      <header className={styles.p2pHead}>
        {!settled ? (
          <span
            className="size-[7px] rounded-full flex-none bg-accent shadow-[0_0_0_2.5px_var(--vela-accent-soft)]"
            aria-hidden="true"
          />
        ) : null}
        <span>{t('projects.v2.p2p.heading')}</span>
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

      {error ? (
        <p className="m-0 text-[12px] text-accent-ink" role="alert">
          {error}
        </p>
      ) : null}

      {!settled ? (
        <div className={styles.p2pActions}>
          <button
            type="button"
            className={styles.btnOutline}
            disabled={busy}
            data-p2p-decision="allow_once"
            onClick={() => void decide('allow_once')}
          >
            {t('projects.v2.p2p.allowOnce')}
          </button>
          <button
            type="button"
            className={styles.btnPrimary}
            disabled={busy}
            data-p2p-decision="always_allow"
            onClick={() => void decide('always_allow')}
          >
            {t('projects.v2.p2p.alwaysAllow')}
          </button>
          <button
            type="button"
            className={styles.btnGhostDanger}
            disabled={busy}
            data-p2p-decision="deny"
            onClick={() => void decide('deny')}
          >
            {t('projects.v2.p2p.deny')}
          </button>
          <span className={styles.p2pHint}>
            {t('projects.v2.p2p.alwaysAllowHint')}
          </span>
        </div>
      ) : request.status === 'allowed_once' ? (
        <div className={styles.proposalDoneNote}>
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>
            {t('projects.v2.p2p.settledOnce', { target: targetLabel })}
          </span>
        </div>
      ) : request.status === 'always_allowed' ? (
        <div className={styles.proposalDoneNote}>
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>
            {t('projects.v2.p2p.settledAlways', {
              from: sourceLabel,
              to: targetLabel,
            })}
          </span>
        </div>
      ) : (
        <div className="text-[12.5px] text-muted">
          {t('projects.v2.p2p.settledDenied')}
        </div>
      )}
    </motion.section>
  )
}
