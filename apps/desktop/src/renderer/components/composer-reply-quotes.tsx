import { X } from 'lucide-react'
import { useI18n } from '../i18n.tsx'
import type { ReplyQuote } from './composer-drafts.ts'
import { styles } from './composer-styles.ts'
import { replyQuotePreview } from './markdown-plain.ts'

/** Renders one or more stacked, individually dismissible reply/quote pills in `<Composer />`. */
export function ComposerReplyQuotes({
  quotes,
  onRemove,
}: {
  quotes: readonly ReplyQuote[]
  onRemove: (quote: ReplyQuote) => void
}) {
  const { t } = useI18n()
  if (quotes.length === 0) return null
  return (
    <section
      className={styles.replyQuotes}
      data-reply-quotes="true"
      aria-label={t('chat.composer.quotedMessagesAria')}
    >
      {quotes.map((quote) => (
        <div
          key={`${quote.messageId}:${quote.text}`}
          className={styles.replyChip}
          data-reply-quote="true"
          data-reply-quote-id={quote.messageId}
        >
          <div className={styles.replyChipBody}>
            <span className={styles.replyChipWho}>
              {quote.timestamp
                ? t('chat.composer.replyingToWithTime', {
                    author: quote.authorLabel,
                    time: quote.timestamp,
                  })
                : t('chat.composer.replyingTo', {
                    author: quote.authorLabel,
                  })}
            </span>
            <span className={styles.replyChipText}>
              {replyQuotePreview(quote.text) || quote.text.trim()}
            </span>
          </div>
          <button
            type="button"
            className={styles.replyChipClose}
            aria-label={t('chat.composer.cancelReply')}
            title={t('chat.composer.cancelReply')}
            onClick={() => onRemove(quote)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
    </section>
  )
}
