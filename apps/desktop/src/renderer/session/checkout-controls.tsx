import { useContext, useEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import {
  type CheckoutPreview,
  hasCheckoutChanges,
} from '../../shared/worktree.ts'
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
  const navigation = useContext(InspectorNavigation)
  const result = useCheckoutPreview(session, true)
  if (!session.worktreeId) return null
  const preview = result?.preview
  const pr = preview?.linkedPrUrl?.match(/\/pull\/(\d+)/)?.[1]
  if (quiet) {
    const dirty = Boolean(preview && hasCheckoutChanges(preview))
    if (!preview?.linkedPrUrl && !dirty) return null
    return (
      <button
        type="button"
        aria-label={`Show changes for ${session.task || 'session'}`}
        onClick={() => navigation?.openChanges(session.sessionId)}
        className={styles.badgeQuiet}
        title={[
          preview?.branch,
          dirty ? 'Dirty' : undefined,
          preview?.linkedPrUrl,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <span className={styles.badgePrimary}>
          {preview?.linkedPrUrl ? (pr ? `PR #${pr}` : 'Linked PR') : 'Changes'}
        </span>
        {preview?.linkedPrUrl && dirty ? (
          <span className={styles.badgeQuietMeta}>· Dirty</span>
        ) : null}
      </button>
    )
  }
  return (
    <button
      type="button"
      aria-label={`Show changes for ${session.task || 'session'}`}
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
            ? 'Worktree unavailable'
            : 'Worktree…'}
      </span>
      {preview && hasCheckoutChanges(preview) && (
        <span className={styles.badgeMeta}>· Dirty</span>
      )}
      {preview?.linkedPrUrl && (
        <span className={styles.badgeMeta}>
          · {pr ? `PR #${pr}` : 'Linked PR'}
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
  const result = useCheckoutPreview(question.session)
  const preview = result?.preview
  const dirty = preview && hasCheckoutChanges(preview)
  const resolving = question.action === 'Resolve'
  const title = resolving ? 'Resolve thread' : 'Delete session and worktree'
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
            ? 'Resolving closes the checkout and keeps the thread history.'
            : 'Deleting removes the session, its messages and its checkout.'
        }
      >
        {result?.error ? (
          <p role="alert">{result.error}</p>
        ) : preview ? (
          <div className={styles.preview}>
            <strong>⎇ {preview.branch}</strong>
            {preview.status === 'archived' ? (
              <p>The checkout is archived.</p>
            ) : (
              <>
                {preview.mergeState === 'unmerged' && (
                  <p>The branch has commits outside {preview.baseRef}.</p>
                )}
                {preview.mergeState === 'unknown' && (
                  <p>Merge status is unknown for {preview.baseRef}.</p>
                )}
                {preview.changedPaths.length > 0 && (
                  <div>
                    <strong>Changed files</strong>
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
                    <strong>Local files at risk</strong>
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
                      ? 'Save or revert the changes before resolving.'
                      : 'Deleting discards the listed checkout changes.'}
                  </p>
                )}
                {!dirty && <p>No uncommitted changes.</p>}
              </>
            )}
          </div>
        ) : (
          <p role="status">Checking worktree…</p>
        )}
        <footer className={styles.actions}>
          <Button variant="secondary" onClick={() => close()}>
            Cancel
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
              ? 'Resolve thread'
              : dirty
                ? 'Delete and discard changes'
                : 'Delete session'}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
