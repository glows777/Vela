import { useEffect, useRef, useState } from 'react'
import type {
  ForkCheckout,
  SessionBranchInfo,
} from '../../shared/session-branching.ts'
import { seedComposerDraft } from '../components/composer-drafts.ts'
import { useI18n } from '../i18n.tsx'
import { errorMessage, refreshLocalSessions } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { styles } from './branching-styles.ts'

export function ForkDialog({
  id,
  initial,
  info,
  blocked,
  close,
  openSession,
}: {
  id: string
  initial: string | undefined
  info: SessionBranchInfo
  blocked: boolean
  close: () => void
  openSession?: (id: string) => void
}) {
  const { t } = useI18n()
  const [selected, select] = useState<string | undefined>(
    initial ?? (info.canClone ? '' : undefined),
  )
  const [preview, setPreview] = useState<ForkCheckout | null>()
  const [notice, setNotice] = useState('')
  const [working, setWorking] = useState(false)
  const submitting = useRef(false)
  useEffect(() => {
    let current = true
    void vela.forkPreview(id).then(
      (value) => {
        if (current) setPreview(value)
      },
      (cause) => {
        if (current) setNotice(errorMessage(cause))
      },
    )
    return () => {
      current = false
    }
  }, [id])
  const eligible = info.entries.filter((row) => row.forkPosition)
  const chosen = eligible.find((row) => row.id === selected)
  const tip = selected === ''
  async function submit() {
    if (
      submitting.current ||
      blocked ||
      preview === undefined ||
      !(tip ? info.canClone : chosen)
    )
      return
    setWorking(true)
    submitting.current = true
    try {
      const res = await vela.branchAction(id, {
        kind: 'fork',
        entryId: tip ? undefined : selected,
        position: chosen?.forkPosition,
        expectedCheckout: preview,
      })
      if (!res.sessionId || res.cancelled) {
        setNotice(t('chat.fork.cancelled'))
        return
      }
      if (res.selectedText)
        seedComposerDraft(`session:${res.sessionId}`, res.selectedText)
      const child = res.sessionId
      close()
      await refreshLocalSessions()
      openSession?.(child)
    } catch (cause) {
      setNotice(errorMessage(cause))
      setPreview(undefined)
      try {
        setPreview(await vela.forkPreview(id))
      } catch (error) {
        setNotice(errorMessage(error))
      }
    } finally {
      submitting.current = false
      setWorking(false)
    }
  }
  const roleLabel = (role: string) =>
    role === 'user'
      ? t('common.role.user')
      : role === 'assistant'
        ? t('common.role.assistant')
        : role === 'system'
          ? t('common.role.system')
          : role
  const [worktreeBefore, worktreeAfter] = preview
    ? t('chat.fork.worktreeNotice', { head: '\0' }).split('\0')
    : ['', '']
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !working) close()
      }}
    >
      <DialogContent
        title={t('chat.fork.title')}
        description={t('chat.fork.description')}
      >
        <div className={styles.choices}>
          {info.canClone && (
            <Button
              variant="secondary"
              aria-pressed={tip}
              onClick={() => select('')}
            >
              {t('chat.fork.currentTip')}
            </Button>
          )}
          {eligible.map((row) => (
            <button
              type="button"
              aria-pressed={selected === row.id}
              key={row.id}
              onClick={() => select(row.id)}
            >
              <small>
                {row.forkPosition === 'at'
                  ? t('chat.fork.throughMessage', { role: roleLabel(row.role) })
                  : t('chat.fork.beforeMessage', { role: roleLabel(row.role) })}
              </small>
              <span>{row.text}</span>
            </button>
          ))}
        </div>
        {preview && (
          <p>
            {worktreeBefore}
            <code>{preview.head.slice(0, 12)}</code>
            {worktreeAfter}
            {preview.changedPaths.length > 0 &&
              t('chat.fork.changedPaths', {
                paths: preview.changedPaths.join(', '),
              })}
          </p>
        )}
        <Collapsible open={Boolean(notice)} animateOnMount>
          {notice ? <p role="alert">{notice}</p> : null}
        </Collapsible>
        <Button
          disabled={
            working ||
            blocked ||
            preview === undefined ||
            !(tip ? info.canClone : chosen)
          }
          onClick={() => void submit()}
        >
          {t('chat.fork.action')}
        </Button>
      </DialogContent>
    </Dialog>
  )
}
