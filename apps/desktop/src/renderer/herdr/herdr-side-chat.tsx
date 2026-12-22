/**
 * Refined Paper & Ink `/btw` & `/side` Side Chat stack for `HerdrChatView`.
 * Renders folded one-line pills above a single expanded dashed-paper card with
 * Markdown answer clamping, Copy, Add to message, Cancel, Fold/Close, and inline follow-ups.
 */

import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  MessageSquarePlus,
  X,
} from 'lucide-react'
import {
  AnimatePresence,
  motion,
  useIsPresent,
  useReducedMotion,
} from 'motion/react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { type HerdrTerminal, normalizeHerdrEngine } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import type { SlashCommandItem } from '../components/slash-commands.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { velaMotion } from '../ui/motion.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { vela } from '../vela.ts'
import {
  askNewSideQuestion,
  askSideFollowUp,
  cancelSideQuestion,
  closeSideQuestion,
  getSideChatCards,
  MAX_SIDE_CHAT_EXCHANGES,
  parseBtwQuestion,
  quoteSideExchanges,
  type SideChatCard,
  subscribeSideChatStore,
  toggleFoldSideQuestion,
} from './herdr-side-chat-store.ts'

const SIDE_CHAT_ENGINES = new Set(['claude', 'codex', 'agy', 'pi', 'vela'])
const CLAMP_CHAR_THRESHOLD = 420
const CLAMP_LINE_THRESHOLD = 6

export const HERDR_SIDE_CHAT_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  {
    name: 'btw',
    description: 'Ask a read-only side question without interrupting chat',
    category: 'session',
    argumentHint: '<question>',
    takesArgs: true,
    submitAsPrompt: true,
    prefixOnly: true,
  },
  {
    name: 'side',
    description: 'Alias for /btw side question',
    category: 'session',
    argumentHint: '<question>',
    takesArgs: true,
    submitAsPrompt: true,
    prefixOnly: true,
  },
]

export function localizedHerdrSideChatSlashCommands(
  t: TranslateFn,
): readonly SlashCommandItem[] {
  return [
    {
      ...HERDR_SIDE_CHAT_SLASH_COMMANDS[0]!,
      description: t('herdr.sideChat.slash.btwDesc'),
    },
    {
      ...HERDR_SIDE_CHAT_SLASH_COMMANDS[1]!,
      description: t('herdr.sideChat.slash.sideDesc'),
    },
  ]
}

export function isSideChatSupportedTerminal(terminal: HerdrTerminal): boolean {
  const engine =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0])
  return Boolean(engine && SIDE_CHAT_ENGINES.has(engine))
}

export function appendSideChatQuote(address: string, quoted: string): void {
  const trimmed = quoted.trim()
  if (!trimmed) return
  const draft = composerDraft(`herdr:${address}`)
  const existing = draft.text.trimEnd()
  draft.write(existing ? `${existing}\n\n${trimmed}\n\n` : `${trimmed}\n\n`)
}

export function useHerdrSideChat(terminalAddress: string) {
  const cards = useSyncExternalStore(
    subscribeSideChatStore,
    () => getSideChatCards(terminalAddress),
    () => getSideChatCards(terminalAddress),
  )
  const ask = useCallback(
    (question: string) => askNewSideQuestion(terminalAddress, question),
    [terminalAddress],
  )
  const followUp = useCallback(
    (cardId: string, question: string) =>
      askSideFollowUp(terminalAddress, cardId, question),
    [terminalAddress],
  )
  const cancel = useCallback(
    (cardId: string) => cancelSideQuestion(terminalAddress, cardId),
    [terminalAddress],
  )
  const toggleFold = useCallback(
    (cardId: string) => toggleFoldSideQuestion(terminalAddress, cardId),
    [terminalAddress],
  )
  const close = useCallback(
    (cardId: string) => closeSideQuestion(terminalAddress, cardId),
    [terminalAddress],
  )
  return { cards, ask, followUp, cancel, toggleFold, close }
}

const styles = {
  stack:
    'flex flex-col gap-1.5 mb-2 w-full [&:not(:has(>*:not(:empty)))]:hidden',
  pillsRow: 'flex flex-wrap items-center gap-1.5 empty:hidden',
  pill: 'inline-flex items-center gap-1.5 max-w-full h-[26px] px-2.5 border border-dashed border-paper-edge rounded-[var(--vela-radius-pill)] bg-paper text-muted text-[length:var(--vela-text-xs)] hover:bg-menu-hover hover:text-ink transition-colors duration-micro',
  pillText: 'truncate max-w-[240px]',
  pillCount:
    'flex-none px-1 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-subtle font-mono text-[10px]',
  card: '@container flex flex-col max-h-[45vh] overflow-hidden rounded-paper border border-dashed border-border-strong bg-paper shadow-paper text-ink',
  header:
    'flex flex-none items-center justify-between gap-2 px-3 py-1.5 border-b border-b-hairline bg-surface-subtle/60',
  headerLeft: 'flex items-center gap-1.5 min-w-0 overflow-hidden',
  headerTitle:
    'text-[length:var(--vela-text-xs)] font-semibold text-ink truncate whitespace-nowrap',
  viaBadge:
    'flex-none px-1.5 py-0.5 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-subtle text-[10.5px] font-medium whitespace-nowrap',
  headerActions: 'flex flex-none items-center gap-0.5',
  actionLabel: 'hidden @[340px]:inline',
  actionBtn:
    'inline-flex items-center gap-1 h-6 px-1.5 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted text-[11.5px] font-medium hover:bg-menu-hover hover:text-ink',
  iconBtn:
    'grid place-items-center size-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  body: 'flex flex-1 flex-col gap-2.5 px-3.5 py-2.5 min-h-0 overflow-y-auto',
  priorTurn:
    'flex flex-col gap-1 pl-2.5 border-l-2 border-l-hairline text-[length:calc(var(--vela-chat-text-size)-1px)]',
  priorQuestion: 'm-0 font-medium text-muted',
  priorAnswer:
    'text-ink/85 text-[length:calc(var(--vela-chat-text-size)-1px)] leading-[1.5]',
  latestWrap: 'flex flex-col gap-1.5',
  question:
    'm-0 text-[length:var(--vela-chat-text-size)] font-medium leading-[1.45] text-ink',
  askingRow:
    'flex items-center gap-2 text-muted text-[length:var(--vela-text-xs)]',
  answerBox:
    'text-[length:var(--vela-chat-text-size)] leading-[var(--vela-leading-body)] text-ink',
  answerClamped: 'relative max-h-[min(10.5em,20vh)] overflow-hidden',
  answerFade:
    'pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-paper to-transparent',
  moreBtn:
    'self-start flex-none mt-1 p-0 border-0 bg-transparent text-teal text-[length:var(--vela-text-xs)] font-medium hover:underline',
  errorText:
    'm-0 text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.45]',
  cancelledText: 'm-0 text-subtle text-[length:var(--vela-text-xs)]',
  followForm:
    'flex flex-none items-center gap-1.5 px-3 py-1.5 border-t border-t-hairline bg-paper',
  followInput:
    'flex-1 min-w-0 h-7 px-2.5 border border-hairline rounded-control bg-canvas text-ink placeholder:text-subtle text-[length:var(--vela-text-xs)] focus:outline-none focus:border-teal',
  followSubmit:
    'grid flex-none place-items-center size-7 p-0 border-0 rounded-[var(--vela-radius-round)] bg-button text-on-button hover:bg-button-hover disabled:opacity-40',
} as const

function isAnswerLikelyTall(answer: string): boolean {
  return (
    answer.length > CLAMP_CHAR_THRESHOLD ||
    answer.split('\n').length > CLAMP_LINE_THRESHOLD
  )
}

function HerdrSideChatCard({
  card,
  reduced,
  onFollowUp,
  onCancel,
  onToggleFold,
  onClose,
  onAddToMessage,
}: {
  card: SideChatCard
  reduced: boolean
  onFollowUp: (question: string) => void
  onCancel: () => void
  onToggleFold: () => void
  onClose: () => void
  onAddToMessage: (quoted: string) => void
}) {
  const { t } = useI18n()
  const isPresent = useIsPresent()
  const [followText, setFollowText] = useState('')
  const [expandedForId, setExpandedForId] = useState<string | null>(null)
  const [overflowForId, setOverflowForId] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const answerRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const latest = card.exchanges.at(-1)
  const prior = card.exchanges.slice(0, -1)
  const asking = card.exchanges.some((ex) => ex.status === 'asking')
  const latestAnswer = latest?.status === 'answered' ? latest.answer : ''
  const latestId = latest?.id ?? null
  const expandedAnswer = Boolean(latestId && expandedForId === latestId)
  const measuredOverflow = Boolean(latestId && overflowForId === latestId)
  const hasAnswered = card.exchanges.some(
    (ex) => ex.status === 'answered' && ex.answer.trim().length > 0,
  )
  const canFollowUp =
    card.thread !== null &&
    !asking &&
    card.exchanges.length < MAX_SIDE_CHAT_EXCHANGES

  useEffect(() => {
    const node = answerRef.current
    if (!node || !latestAnswer || !latestId) return
    const measure = () => {
      const computed = getComputedStyle(node)
      const fontSize = Number.parseFloat(computed.fontSize) || 14
      const lineHeight =
        Number.parseFloat(computed.lineHeight) || fontSize * 1.5
      const vhCap =
        typeof window !== 'undefined' && window.innerHeight > 0
          ? window.innerHeight * 0.2
          : Number.POSITIVE_INFINITY
      const maxUnclampedHeight = Math.min(
        lineHeight * 6.5,
        fontSize * 10.5,
        vhCap,
      )
      setOverflowForId(
        node.scrollHeight > maxUnclampedHeight + 4 ? latestId : null,
      )
    }
    measure()
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    observer?.observe(node)
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', measure)
    }
    return () => {
      observer?.disconnect()
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', measure)
      }
    }
  }, [latestId, latestAnswer])

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    [],
  )

  const canClamp =
    Boolean(latestAnswer) &&
    (measuredOverflow || isAnswerLikelyTall(latestAnswer))
  const clamped = canClamp && !expandedAnswer

  const handleCopy = () => {
    const copyTarget =
      latestAnswer ||
      [...card.exchanges]
        .reverse()
        .find((ex) => ex.status === 'answered' && ex.answer.trim())?.answer ||
      ''
    if (!copyTarget) return
    void vela.copyMessageCode(copyTarget).then(
      () => {
        setCopied(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1600)
      },
      () => {},
    )
  }

  const handleAddToMessage = () => {
    const quoted = quoteSideExchanges(card.exchanges)
    if (!quoted) return
    onAddToMessage(quoted)
  }

  return (
    <motion.section
      className={styles.card}
      aria-label={t('herdr.sideChat.title')}
      aria-hidden={!isPresent || undefined}
      inert={!isPresent}
      data-side-chat-card={card.id}
      data-side-chat-via={card.via ?? undefined}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0, pointerEvents: 'auto' }}
      exit={
        reduced
          ? {
              opacity: 0,
              pointerEvents: 'none',
              transition: velaMotion.instant,
            }
          : {
              opacity: 0,
              y: 4,
              pointerEvents: 'none',
              transition: {
                duration: velaMotion.duration.micro,
                ease: [...velaMotion.ease.standard],
              },
            }
      }
      transition={
        reduced
          ? velaMotion.instant
          : { duration: 0.18, ease: [...velaMotion.ease.calm] }
      }
    >
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <CornerDownRight
            size={13}
            className="flex-none text-teal"
            aria-hidden="true"
          />
          <span className={styles.headerTitle}>
            {t('herdr.sideChat.title')}
          </span>
          {card.via === 'summary' ? (
            <span className={styles.viaBadge}>
              {t('herdr.sideChat.viaSummary')}
            </span>
          ) : null}
        </div>
        <div className={styles.headerActions}>
          {asking ? (
            <button
              type="button"
              className={styles.actionBtn}
              onClick={onCancel}
            >
              {t('common.action.cancel')}
            </button>
          ) : (
            <>
              {hasAnswered ? (
                <>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    aria-label={
                      copied
                        ? t('herdr.sideChat.copiedAnswer')
                        : t('herdr.sideChat.copyAnswer')
                    }
                    title={t('herdr.sideChat.copyAnswer')}
                    onClick={handleCopy}
                  >
                    <CopyIcon copied={copied} size={12} />
                    <span className={styles.actionLabel}>
                      {copied
                        ? t('common.action.copied')
                        : t('common.action.copy')}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    aria-label={t('herdr.sideChat.addToMessage')}
                    title={t('herdr.sideChat.addToMessageTitle')}
                    onClick={handleAddToMessage}
                  >
                    <MessageSquarePlus size={12} aria-hidden="true" />
                    <span className={styles.actionLabel}>
                      {t('herdr.sideChat.addToMessage')}
                    </span>
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t('herdr.sideChat.foldAria')}
                title={t('herdr.sideChat.fold')}
                onClick={onToggleFold}
              >
                <ChevronDown size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t('herdr.sideChat.closeAria')}
                title={t('common.action.close')}
                onClick={onClose}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      <div className={styles.body}>
        {prior.map((ex) => (
          <div key={ex.id} className={styles.priorTurn}>
            <p className={styles.priorQuestion}>{ex.question}</p>
            {ex.status === 'answered' ? (
              <div className={styles.priorAnswer}>
                <ReplyText text={ex.answer} live={false} />
              </div>
            ) : ex.status === 'failed' ? (
              <p className={styles.errorText}>{ex.error}</p>
            ) : ex.status === 'cancelled' ? (
              <p className={styles.cancelledText}>
                {t('herdr.sideChat.cancelled')}
              </p>
            ) : null}
          </div>
        ))}

        {latest ? (
          <div className={styles.latestWrap}>
            <p className={styles.question}>{latest.question}</p>
            {latest.status === 'asking' ? (
              <div className={styles.askingRow} role="status" aria-busy="true">
                <StatusMark state="thinking" size={13} tone="teal" />
                <StatusShimmer label={t('herdr.sideChat.thinking')} active />
              </div>
            ) : latest.status === 'answered' ? (
              <>
                <div
                  ref={answerRef}
                  className={cn(
                    styles.answerBox,
                    clamped && styles.answerClamped,
                  )}
                >
                  <ReplyText text={latest.answer} live={false} />
                  {clamped ? (
                    <div className={styles.answerFade} aria-hidden="true" />
                  ) : null}
                </div>
                {canClamp ? (
                  <button
                    type="button"
                    className={styles.moreBtn}
                    onClick={() =>
                      setExpandedForId((prev) =>
                        latest?.id && prev === latest.id
                          ? null
                          : (latest?.id ?? null),
                      )
                    }
                  >
                    {expandedAnswer
                      ? t('herdr.sideChat.showLess')
                      : t('herdr.sideChat.showMore')}
                  </button>
                ) : null}
              </>
            ) : latest.status === 'failed' ? (
              <p className={styles.errorText} role="alert">
                {latest.error || t('herdr.sideChat.failedFallback')}
              </p>
            ) : (
              <p className={styles.cancelledText} role="status">
                {latest.error || t('herdr.sideChat.cancelled')}
              </p>
            )}
          </div>
        ) : null}
      </div>

      {canFollowUp ? (
        <form
          className={styles.followForm}
          onSubmit={(event) => {
            event.preventDefault()
            const trimmed = followText.trim()
            if (!trimmed) return
            setFollowText('')
            onFollowUp(trimmed)
          }}
        >
          <input
            type="text"
            className={styles.followInput}
            placeholder={t('herdr.sideChat.followUpPlaceholder')}
            aria-label={t('herdr.sideChat.followUpAria')}
            value={followText}
            onChange={(event) => setFollowText(event.target.value)}
          />
          <button
            type="submit"
            className={styles.followSubmit}
            aria-label={t('herdr.sideChat.sendFollowUpAria')}
            disabled={!followText.trim()}
          >
            <ArrowUp size={13} strokeWidth={2.4} aria-hidden="true" />
          </button>
        </form>
      ) : null}
    </motion.section>
  )
}

function HerdrSideChatPill({
  card,
  reduced,
  onToggleFold,
}: {
  card: SideChatCard
  reduced: boolean
  onToggleFold: () => void
}) {
  const { t } = useI18n()
  const isPresent = useIsPresent()
  const first = card.exchanges[0]
  const asking = card.exchanges.some((ex) => ex.status === 'asking')
  const failed = card.exchanges.at(-1)?.status === 'failed'
  const fallbackTitle = t('herdr.sideChat.title')
  return (
    <motion.button
      type="button"
      className={styles.pill}
      data-side-chat-pill={isPresent ? card.id : undefined}
      aria-hidden={!isPresent || undefined}
      inert={!isPresent}
      title={first?.question ?? fallbackTitle}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1, pointerEvents: 'auto' }}
      exit={
        reduced
          ? {
              opacity: 0,
              pointerEvents: 'none',
              transition: velaMotion.instant,
            }
          : {
              opacity: 0,
              y: 2,
              scale: 0.98,
              pointerEvents: 'none',
              transition: {
                duration: velaMotion.duration.micro,
                ease: [...velaMotion.ease.standard],
              },
            }
      }
      transition={
        reduced
          ? velaMotion.instant
          : { duration: 0.16, ease: [...velaMotion.ease.calm] }
      }
      onClick={onToggleFold}
    >
      {asking ? (
        <StatusMark state="thinking" size={11} tone="teal" />
      ) : (
        <CornerDownRight
          size={11}
          className={cn('flex-none', failed ? 'text-accent-ink' : 'text-teal')}
          aria-hidden="true"
        />
      )}
      <span className={styles.pillText}>
        {first?.question ?? fallbackTitle}
      </span>
      {card.exchanges.length > 1 ? (
        <span className={styles.pillCount}>{card.exchanges.length}</span>
      ) : null}
      <ChevronRight
        size={12}
        className="flex-none opacity-70"
        aria-hidden="true"
      />
    </motion.button>
  )
}

export function HerdrSideChatStack({
  terminalAddress,
  onAddToMessage,
}: {
  terminalAddress: string
  onAddToMessage: (quoted: string) => void
}) {
  const reduced = useReducedMotion() ?? false
  const { cards, followUp, cancel, toggleFold, close } =
    useHerdrSideChat(terminalAddress)

  const foldedCards = cards.filter((card) => card.folded)
  const expandedCard = cards.find((card) => !card.folded) ?? null

  return (
    <div className={styles.stack} data-herdr-side-chat-stack={terminalAddress}>
      <div className={styles.pillsRow}>
        <AnimatePresence initial={false}>
          {foldedCards.map((card) => (
            <HerdrSideChatPill
              key={card.id}
              card={card}
              reduced={reduced}
              onToggleFold={() => toggleFold(card.id)}
            />
          ))}
        </AnimatePresence>
      </div>

      <AnimatePresence mode="wait" initial={false}>
        {expandedCard ? (
          <HerdrSideChatCard
            key={expandedCard.id}
            card={expandedCard}
            reduced={reduced}
            onFollowUp={(question) => followUp(expandedCard.id, question)}
            onCancel={() => cancel(expandedCard.id)}
            onToggleFold={() => toggleFold(expandedCard.id)}
            onClose={() => close(expandedCard.id)}
            onAddToMessage={onAddToMessage}
          />
        ) : null}
      </AnimatePresence>
    </div>
  )
}

export function HerdrSideChatButton({
  terminalAddress,
  className,
  onFocus,
}: {
  terminalAddress: string
  className: string
  onFocus: () => void
}) {
  const { t } = useI18n()
  const handleClick = () => {
    const draft = composerDraft(`herdr:${terminalAddress}`)
    const current = draft.text.trim()
    if (!current) {
      draft.write('/btw ')
    } else if (!parseBtwQuestion(current)) {
      draft.write(`/btw ${current}`)
    }
    onFocus()
  }
  const label = t('herdr.sideChat.buttonLabel')
  return (
    <button
      type="button"
      className={className}
      aria-label={label}
      title={label}
      onClick={handleClick}
    >
      <CornerDownRight size={15} aria-hidden="true" />
    </button>
  )
}
