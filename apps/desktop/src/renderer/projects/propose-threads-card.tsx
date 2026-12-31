/**
 * `Start new threads` batch proposal card rendered inside Main Coordinator
 * conversations from H1 `propose_threads_card` segments or live store proposals.
 *
 * Direction 1A compact layout:
 * - Uncrushed header (`Start new threads` + count + optional 1-line sans summary)
 * - Scannable rows (`AgentIcon` + title + 1-line plain summary + mono meta + on-demand `Prompt` disclosure)
 * - Auto-collapses into a compact single-line settled strip once all items are started
 */

import {
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  X,
} from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  formatProposalItemSummary,
  type ProjectThreadProposal,
} from '../../shared/projects.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useLiveMotionScope } from '../components/live-motion-context.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { velaFadeSlide } from '../ui/motion.ts'
import { vela } from '../vela.ts'
import { projectStyles as styles } from './project-styles.ts'

const SUMMARY_FALLBACK_WIDTH_THRESHOLD = 96
const useIsomorphicLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

function isWideCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f9ff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  )
}

function estimateSummaryOverflow(text: string): boolean {
  if (!text) return false
  if (text.includes('\n')) return true
  let width = 0
  for (const ch of text) {
    width += isWideCodePoint(ch.codePointAt(0) ?? 0) ? 2 : 1
    if (width > SUMMARY_FALLBACK_WIDTH_THRESHOLD) return true
  }
  return false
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
  onStartItem: (proposalId: string, itemId: string) => Promise<void>
  onDismissItem: (proposalId: string, itemId: string) => Promise<void>
  onStartAll: (proposalId: string) => Promise<void>
  onOpenThread: (threadId: string) => void
}) {
  const { t, locale } = useI18n()
  const reduced = useReducedMotion() ?? false
  const liveMotion = useLiveMotionScope()
  const animateEnter =
    !reduced && liveMotion.claimToolEnter(`proposal:${proposal.id}`)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expandedPromptIds, setExpandedPromptIds] = useState<
    ReadonlySet<string>
  >(() => new Set())
  const [copiedPromptId, setCopiedPromptId] = useState<string | null>(null)
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const [detailsExpanded, setDetailsExpanded] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const summaryRef = useRef<HTMLParagraphElement | null>(null)

  const visibleItems = proposal.items.filter(
    (item) => item.status !== 'dismissed',
  )
  const pendingItems = visibleItems.filter((item) => item.status === 'pending')
  const actionableItems = visibleItems.filter(
    (item) => item.status === 'pending' || item.status === 'failed',
  )
  const startedCount = visibleItems.filter(
    (item) => item.status === 'started',
  ).length
  const allStarted =
    visibleItems.length > 0 && startedCount === visibleItems.length
  const trimmedSummary = proposal.summary?.trim() ?? ''

  const [summaryOverflows, setSummaryOverflows] = useState(() =>
    estimateSummaryOverflow(trimmedSummary),
  )

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    [],
  )

  useIsomorphicLayoutEffect(() => {
    if (!trimmedSummary) {
      setSummaryOverflows(false)
      return
    }
    if (summaryExpanded) return
    const el = summaryRef.current
    if (!el) return

    let cancelled = false
    const measure = () => {
      if (cancelled) return
      if (el.clientHeight > 0 || el.clientWidth > 0) {
        setSummaryOverflows(
          el.scrollHeight > el.clientHeight + 1 ||
            el.scrollWidth > el.clientWidth + 1,
        )
      } else {
        setSummaryOverflows(estimateSummaryOverflow(trimmedSummary))
      }
    }

    measure()
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    observer?.observe(el)
    if (typeof document !== 'undefined') {
      void document.fonts?.ready?.then(() => {
        if (!cancelled) measure()
      })
    }
    return () => {
      cancelled = true
      observer?.disconnect()
    }
  }, [
    trimmedSummary,
    summaryExpanded,
    allStarted,
    detailsExpanded,
    visibleItems.length,
    locale,
  ])

  if (visibleItems.length === 0) return null

  const showSummaryToggle = summaryExpanded || summaryOverflows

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

  const togglePrompt = (itemId: string) => {
    setExpandedPromptIds((prev) => {
      const next = new Set(prev)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }

  const handleCopyPrompt = async (itemId: string, prompt: string) => {
    setError(null)
    const copyNative =
      typeof vela?.copyMessageCode === 'function'
        ? () => vela.copyMessageCode(prompt)
        : null
    const copyWeb =
      typeof navigator !== 'undefined' &&
      typeof navigator.clipboard?.writeText === 'function'
        ? () => navigator.clipboard.writeText(prompt)
        : null
    const write = copyNative ?? copyWeb
    if (!write) {
      setError(t('projects.proposal.copyUnavailable'))
      return
    }
    try {
      await write()
      setCopiedPromptId(itemId)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopiedPromptId((cur) => (cur === itemId ? null : cur))
      }, 1500)
    } catch (cause) {
      setError(
        t('projects.proposal.copyFailed', { error: errorMessage(cause) }),
      )
    }
  }

  if (allStarted && !detailsExpanded) {
    return (
      <motion.section
        className={styles.proposalCard}
        data-propose-threads-card={proposal.id}
        data-proposal-settled-compact="true"
        aria-label={t('projects.proposal.heading')}
        {...velaFadeSlide(reduced, { y: 4, animateEnter })}
      >
        <div className={styles.proposalSettledBar}>
          <div className={styles.proposalSettledLeft}>
            <span className={styles.proposalDoneNote}>
              <CheckCircle2 size={14} aria-hidden="true" />
              <span>
                {t('projects.proposal.startedBatch', {
                  count: visibleItems.length,
                })}
              </span>
            </span>
            <div className={styles.proposalSettledChips}>
              {visibleItems.map((item) =>
                item.threadId ? (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.proposalSettledChip}
                    title={item.title}
                    data-proposal-open={item.threadId}
                    onClick={() => onOpenThread(item.threadId!)}
                  >
                    <span
                      className="size-[6px] rounded-full bg-done flex-none"
                      aria-hidden="true"
                    />
                    <span className="truncate">{item.title}</span>
                  </button>
                ) : (
                  <span
                    key={item.id}
                    className={styles.proposalSettledChip}
                    title={item.title}
                  >
                    <span
                      className="size-[6px] rounded-full bg-done flex-none"
                      aria-hidden="true"
                    />
                    <span className="truncate">{item.title}</span>
                  </span>
                ),
              )}
            </div>
          </div>
          <button
            type="button"
            className={styles.proposalQuietBtn}
            aria-expanded={false}
            data-proposal-toggle-details={proposal.id}
            onClick={() => setDetailsExpanded(true)}
          >
            <span>{t('projects.proposal.details')}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        </div>
      </motion.section>
    )
  }

  const headStatusLabel = allStarted
    ? t('projects.proposal.startedBatch', { count: visibleItems.length })
    : startedCount > 0
      ? t('projects.proposal.startedProgress', {
          started: startedCount,
          total: visibleItems.length,
        })
      : t('projects.proposal.pendingCount', { count: visibleItems.length })

  return (
    <motion.section
      className={styles.proposalCard}
      data-propose-threads-card={proposal.id}
      aria-label={t('projects.proposal.heading')}
      {...velaFadeSlide(reduced, { y: 6, animateEnter })}
    >
      <header className={styles.proposalHead}>
        <div className={styles.proposalHeadTop}>
          <div className={styles.proposalHeadLeft}>
            <span className={styles.proposalHeading}>
              {t('projects.proposal.heading')}
            </span>
            <span className={styles.proposalCountPill}>
              {visibleItems.length}
            </span>
          </div>
          <div className="inline-flex items-center gap-1.5 flex-none">
            <span className={styles.proposalHeadStatus}>{headStatusLabel}</span>
            {allStarted ? (
              <button
                type="button"
                className={styles.proposalQuietBtn}
                aria-expanded={true}
                data-proposal-toggle-details={proposal.id}
                onClick={() => setDetailsExpanded(false)}
              >
                <span>{t('projects.proposal.collapse')}</span>
                <ChevronUp size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
        {trimmedSummary ? (
          <div className={styles.proposalSummaryWrap}>
            <p
              ref={summaryRef}
              className={cn(
                styles.proposalSummary,
                !summaryExpanded && 'line-clamp-1',
              )}
              title={summaryExpanded ? undefined : trimmedSummary}
              data-proposal-summary="true"
            >
              {trimmedSummary}
            </p>
            {showSummaryToggle ? (
              <button
                type="button"
                className={styles.proposalSummaryToggle}
                aria-expanded={summaryExpanded}
                data-proposal-summary-toggle={proposal.id}
                onClick={() => setSummaryExpanded((prev) => !prev)}
              >
                {summaryExpanded
                  ? t('projects.proposal.collapseSummary')
                  : t('projects.proposal.expandSummary')}
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className={styles.proposalList}>
        {visibleItems.map((item) => {
          const engine = item.engine?.engine ?? defaultEngine
          const host = item.machine ? `ssh · ${item.machine}` : 'local'
          const isStarted = item.status === 'started'
          const isFailed = item.status === 'failed'
          const rowBusy = busyKey !== null
          const summaryText = formatProposalItemSummary(item)
          const rawPrompt = item.prompt?.trim() ?? ''
          const hasPrompt = rawPrompt.length > 0
          const promptOpen = expandedPromptIds.has(item.id)

          return (
            <div
              key={item.id}
              className={styles.proposalRow}
              data-proposal-item={item.id}
              data-proposal-item-status={item.status}
            >
              <div className={styles.proposalRowMain}>
                <span className={styles.proposalIcon} aria-hidden="true">
                  <AgentIcon engine={engine} size={15} />
                </span>
                <div className={styles.proposalInfo}>
                  <div className={styles.proposalTitle}>{item.title}</div>
                  {summaryText ? (
                    <div
                      className={styles.proposalDesc}
                      title={summaryText}
                      data-proposal-item-summary={item.id}
                    >
                      {summaryText}
                    </div>
                  ) : null}
                  <div className={styles.proposalMeta}>
                    <span>{engine}</span>
                    <span aria-hidden="true">·</span>
                    <span>{host}</span>
                    {item.branchName ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span
                          className={styles.proposalBranch}
                          title={item.branchName}
                        >
                          {item.branchName}
                        </span>
                      </>
                    ) : null}
                    {hasPrompt ? (
                      <button
                        type="button"
                        className={styles.proposalPromptChip}
                        aria-expanded={promptOpen}
                        data-open={promptOpen ? 'true' : 'false'}
                        data-proposal-prompt-toggle={item.id}
                        onClick={() => togglePrompt(item.id)}
                      >
                        <span>{t('projects.proposal.prompt')}</span>
                        <ChevronDown
                          size={11}
                          className={cn(
                            'transition-transform duration-[140ms] ease-vela-standard',
                            promptOpen && 'rotate-180',
                          )}
                          aria-hidden="true"
                        />
                      </button>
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
                      className={styles.proposalOpenBtn}
                      data-proposal-open={item.threadId}
                      onClick={() => onOpenThread(item.threadId!)}
                    >
                      <span
                        className="size-[6px] rounded-full bg-done flex-none"
                        aria-hidden="true"
                      />
                      <span>{t('projects.proposal.open')}</span>
                      <ArrowUpRight
                        size={11}
                        className="text-subtle"
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={cn(
                          styles.btnOutline,
                          isFailed && 'border-need-ring text-accent-ink',
                        )}
                        disabled={rowBusy}
                        data-proposal-start={item.id}
                        onClick={() =>
                          void runAction(`start:${item.id}`, () =>
                            onStartItem(proposal.id, item.id),
                          )
                        }
                      >
                        {isFailed
                          ? t('projects.proposal.retry')
                          : t('projects.proposal.start')}
                      </button>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        disabled={rowBusy}
                        aria-label={t('projects.proposal.dismissAria', {
                          title: item.title,
                        })}
                        title={t('projects.proposal.dismiss')}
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

              {hasPrompt ? (
                <Collapsible open={promptOpen}>
                  <div
                    className={styles.proposalPromptDrawer}
                    data-proposal-prompt-body={item.id}
                  >
                    <div className={styles.proposalPromptDrawerHead}>
                      <span>
                        {t('projects.proposal.workerPrompt')} ·{' '}
                        {t('projects.proposal.promptChars', {
                          count: rawPrompt.length.toLocaleString(),
                        })}
                      </span>
                      <button
                        type="button"
                        className={styles.proposalPromptCopyBtn}
                        aria-label={t('projects.proposal.copyPrompt')}
                        title={t('projects.proposal.copyPrompt')}
                        data-proposal-prompt-copy={item.id}
                        onClick={() =>
                          void handleCopyPrompt(item.id, rawPrompt)
                        }
                      >
                        <CopyIcon
                          copied={copiedPromptId === item.id}
                          size={11.5}
                        />
                      </button>
                    </div>
                    <div className={styles.proposalPromptText}>{rawPrompt}</div>
                  </div>
                </Collapsible>
              ) : null}
            </div>
          )
        })}

        {error ? (
          <p
            className="m-0 px-3.5 py-2 text-[12px] text-accent-ink border-t border-t-hairline"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>

      {actionableItems.length > 0 ? (
        <footer className={styles.proposalFooter}>
          <button
            type="button"
            className={cn(styles.proposalQuietBtn, '-ml-2')}
            disabled={busyKey !== null}
            data-proposal-dismiss-all={proposal.id}
            onClick={() =>
              void runAction('dismissAll', async () => {
                for (const item of actionableItems) {
                  await onDismissItem(proposal.id, item.id)
                }
              })
            }
          >
            {t('projects.proposal.dismissAll')}
          </button>
          {pendingItems.length > 0 ? (
            <button
              type="button"
              className={cn(styles.btnPrimary, 'ml-auto')}
              disabled={busyKey !== null}
              data-proposal-start-all={proposal.id}
              onClick={() =>
                void runAction('all', () => onStartAll(proposal.id))
              }
            >
              {t('projects.proposal.startBatch', {
                count: pendingItems.length,
              })}
            </button>
          ) : null}
        </footer>
      ) : null}
    </motion.section>
  )
}
