import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DesktopBridge, Project, Session } from '../../shared/bridge.ts'
import type { MessageTarget } from '../../shared/message-search.ts'
import { Composer } from '../components/composer.tsx'
import { MessageView } from '../components/message.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { sendInSession } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles } from './message-search-session-styles.ts'
import { groupNativeReplies } from './native-replies.ts'

type SearchWindow = Awaited<ReturnType<DesktopBridge['openMessage']>>

/** A bounded persisted transcript. Viewing an archived session never puts it in the active lists. */
export function MessageSearchSession({
  target,
  currentTitle,
  projects,
  onContinue,
}: {
  target: MessageTarget
  currentTitle?: string
  projects: readonly Project[]
  onContinue: (
    projectId: string | null,
    sessionId: string,
    resolved: Session,
  ) => void
}) {
  const { t } = useI18n()
  const [page, setPage] = useState<SearchWindow>()
  const [error, setError] = useState('')
  const anchor = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let active = true
    setPage(undefined)
    setError('')
    void vela
      .openMessage(target)
      .then((page) => {
        if (active) setPage(page)
      })
      .catch((cause) => {
        if (active) setError(errorMessage(cause))
      })
    return () => {
      active = false
    }
  }, [target])
  useLayoutEffect(() => {
    if (!page || !anchor.current) return
    const row = anchor.current
    row.scrollIntoView({ block: 'center' })
    row.dataset.highlighted = 'true'
    const timer = setTimeout(() => delete row.dataset.highlighted, 2200)
    return () => clearTimeout(timer)
  }, [page])
  const session = page?.session
  const project = projects.find((p) => p.id === target.projectId)
  const canOpenFull = Boolean(
    session &&
      !session.archived &&
      target.projectId !== null &&
      !(session.channel === 'lark' && project?.channel !== 'lark'),
  )
  return (
    <main className={styles.page} aria-label={t('chat.history.title')}>
      <header className={styles.header}>
        <div className={styles.heading}>
          <h1>
            {currentTitle ||
              session?.task ||
              target.sessionTitle ||
              (session?.isHub
                ? t('common.session.main')
                : t('chat.history.title'))}
          </h1>
          {session?.archived && (
            <span className={styles.badge}>
              {t('chat.history.resolvedReadOnly')}
            </span>
          )}
        </div>
        {canOpenFull && session ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              onContinue(target.projectId, session.sessionId, session)
            }
          >
            {t('chat.history.openFullSession')}
          </Button>
        ) : null}
      </header>
      {error && <p role="alert">{error}</p>}
      <section
        className={styles.history}
        aria-label={t('chat.conversation.sessionMessagesAria')}
        data-conversation-scroll="true"
        aria-busy={!page && !error}
      >
        {page &&
          groupNativeReplies(page.messages).map((message) => {
            const matchedId =
              !message.parts &&
              (message.id === target.messageId ||
                message.mergedMessageIds?.includes(target.messageId))
                ? target.messageId
                : undefined
            return (
              <div
                key={message.id}
                ref={matchedId ? anchor : undefined}
                data-message-id={
                  message.parts ? undefined : (matchedId ?? message.id)
                }
                className={styles.row}
              >
                <MessageView
                  message={message}
                  partAnchor={{ id: target.messageId, ref: anchor }}
                  group={session?.channel === 'lark'}
                />
              </div>
            )
          })}
      </section>
      {session && (
        <div className={styles.dock}>
          <Composer
            key={session.sessionId}
            draftKey={`session:${session.sessionId}`}
            label={
              session.archived
                ? t('chat.history.reopenComposerLabel')
                : t('nav.home.composerLabel')
            }
            onSend={async (text, attachments, isCurrent) => {
              if (session.channel === 'lark' && project?.channel !== 'lark') {
                setError(t('chat.history.larkUnavailable'))
                return false
              }
              const sent = await sendInSession(
                project,
                session,
                text,
                setError,
                { attachments },
              )
              if (sent && isCurrent())
                onContinue(target.projectId, session.sessionId, session)
              return sent
            }}
          />
        </div>
      )}
    </main>
  )
}
