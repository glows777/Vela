import { useContext, useEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import {
  type CheckoutPreview,
  hasCheckoutChanges,
} from '../../shared/worktree.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import {
  type CheckoutQuestion,
  listenForCheckoutConfirmation,
} from './checkout-confirmation.ts'
import { styles } from './checkout-controls-styles.ts'
import { InspectorNavigation } from './inspector-navigation.ts'

function useCheckoutPreview(session: Session, refresh = false) {
  const [result, setResult] = useState<{
    id: string
    preview?: CheckoutPreview
    error?: string
  }>()
  const { sessionId, worktreeId, updatedAt } = session
  useEffect(() => {
    if (!worktreeId) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load() {
      try {
        const preview = await vela.previewWorktree(sessionId)
        if (live) setResult({ id: worktreeId!, preview })
      } catch (cause) {
        if (live)
          setResult({
            id: worktreeId!,
            error: cause instanceof Error ? cause.message : String(cause),
          })
      } finally {
        if (refresh && live) timer = setTimeout(load, 15000)
      }
    }
    void updatedAt
    void load()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [sessionId, worktreeId, updatedAt, refresh])
  return result?.id === worktreeId ? result : undefined
}

export function CheckoutBadge({
  session,
  quiet = false,
}: {
  session: Session
  /** Thread headers: say only what needs a look (a linked PR, uncommitted changes); the branch moves to the tooltip. */
  quiet?: boolean
}) {
  const { t } = useI18n()
  const navigation = useContext(InspectorNavigation)
  const result = useCheckoutPreview(session, true)
  if (!session.worktreeId) return null
  const preview = result?.preview
  const pr = preview?.linkedPrUrl?.match(/\/pull\/(\d+)/)?.[1]
  const showChangesAria = t('chat.checkout.badgeShowChanges', {
    name: session.task || t('chat.checkout.sessionFallback'),
  })
  if (quiet) {
    const dirty = Boolean(preview && hasCheckoutChanges(preview))
    if (!preview?.linkedPrUrl && !dirty) return null
    return (
      <button
        type="button"
        aria-label={showChangesAria}
        onClick={() => navigation?.openChanges(session.sessionId)}
        className={styles.badgeQuiet}
        title={[
          preview?.branch,
          dirty ? t('chat.checkout.badgeDirty') : undefined,
          preview?.linkedPrUrl,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <span className={styles.badgePrimary}>
          {preview?.linkedPrUrl
            ? pr
              ? `PR #${pr}`
              : t('chat.checkout.badgeLinkedPr')
            : t('chat.checkout.badgeChanges')}
        </span>
        {preview?.linkedPrUrl && dirty ? (
          <span className={styles.badgeQuietMeta}>
            {t('chat.checkout.badgeDirtyMeta')}
          </span>
        ) : null}
      </button>
    )
  }
  return (
    <button
      type="button"
      aria-label={showChangesAria}
      onClick={() => navigation?.openChanges(session.sessionId)}
      className={styles.badge}
      title={
        result?.error ??
        [preview?.branch, preview?.linkedPrUrl].filter(Boolean).join(' · ')
      }
    >
      <span className={styles.badgeBranch}>
        {preview
          ? `⎇ ${preview.branch}`
          : result?.error
            ? t('chat.checkout.badgeUnavailable')
            : t('chat.checkout.badgeLoading')}
      </span>
      {preview && hasCheckoutChanges(preview) && (
        <span className={styles.badgeMeta}>
          {t('chat.checkout.badgeDirtyMeta')}
        </span>
      )}
      {preview?.linkedPrUrl && (
        <span className={styles.badgeMeta}>
          · {pr ? `PR #${pr}` : t('chat.checkout.badgeLinkedPr')}
        </span>
      )}
    </button>
  )
}

export function CheckoutConfirmationHost() {
  const [question, setQuestion] = useState<CheckoutQuestion>()
  const current = useRef<CheckoutQuestion | undefined>(undefined)
  useEffect(() => {
    const stop = listenForCheckoutConfirmation((next) => {
      current.current?.finish()
      current.current = next
      setQuestion(next)
    })
    return () => {
      stop()
      current.current?.finish()
    }
  }, [])
  return question ? (
    <CheckoutDialog
      key={`${question.session.sessionId}:${question.action}`}
      question={question}
      close={(preview) => {
        question.finish(preview)
        current.current = undefined
        setQuestion(undefined)
      }}
    />
  ) : null
}

function CheckoutDialog({
  question,
  close,
}: {
  question: CheckoutQuestion
  close: (preview?: CheckoutPreview) => void
}) {
  const { t } = useI18n()
  const result = useCheckoutPreview(question.session)
  const preview = result?.preview
  const dirty = preview && hasCheckoutChanges(preview)
  const resolving = question.action === 'Resolve'
  const title = resolving
    ? t('chat.checkout.resolveTitle')
    : t('chat.checkout.deleteTitle')
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent
        title={title}
        description={
          resolving
            ? t('chat.checkout.resolveDesc')
            : t('chat.checkout.deleteDesc')
        }
      >
        {result?.error ? (
          <p role="alert">{result.error}</p>
        ) : preview ? (
          <div className={styles.preview}>
            <strong>⎇ {preview.branch}</strong>
            {preview.status === 'archived' ? (
              <p>{t('chat.checkout.archived')}</p>
            ) : (
              <>
                {preview.mergeState === 'unmerged' && (
                  <p>
                    {t('chat.checkout.unmerged', { baseRef: preview.baseRef })}
                  </p>
                )}
                {preview.mergeState === 'unknown' && (
                  <p>
                    {t('chat.checkout.mergeUnknown', {
                      baseRef: preview.baseRef,
                    })}
                  </p>
                )}
                {preview.changedPaths.length > 0 && (
                  <div>
                    <strong>{t('chat.checkout.changedFiles')}</strong>
                    <ul>
                      {preview.changedPaths.map((path) => (
                        <li key={path}>
                          <code>{path}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {preview.atRiskLocalFiles.length > 0 && (
                  <div>
                    <strong>{t('chat.checkout.atRiskLocalFiles')}</strong>
                    <ul>
                      {preview.atRiskLocalFiles.map((path) => (
                        <li key={path}>
                          <code>{path}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {dirty && (
                  <p>
                    {resolving
                      ? t('chat.checkout.resolveDirtyNote')
                      : t('chat.checkout.deleteDirtyNote')}
                  </p>
                )}
                {!dirty && <p>{t('chat.checkout.noUncommitted')}</p>}
              </>
            )}
          </div>
        ) : (
          <p role="status">{t('chat.checkout.checking')}</p>
        )}
        <footer className={styles.actions}>
          <Button variant="secondary" onClick={() => close()}>
            {t('common.action.cancel')}
          </Button>
          <Button
            variant={resolving ? 'primary' : 'danger'}
            disabled={
              !preview ||
              preview.status === 'removing' ||
              Boolean(resolving && dirty)
            }
            onClick={() => preview && close(preview)}
          >
            {resolving
              ? t('chat.checkout.resolveTitle')
              : dirty
                ? t('chat.checkout.deleteAndDiscard')
                : t('chat.session.deleteTitle')}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
