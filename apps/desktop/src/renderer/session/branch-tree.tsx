import { Bookmark } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { styles } from './branching-styles.ts'
import type { SessionBranches } from './use-session-branches.ts'

/** Strips Markdown pipe/table syntax so branch node labels read as clean plain text. */
export function formatBranchPreview(text: string): string {
  const parts: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.includes('|') && line.includes('-') && /^[\s|:-]+$/.test(line)) {
      continue
    }
    const cleaned = line.replaceAll('|', ' ').replace(/\s+/g, ' ').trim()
    if (cleaned) parts.push(cleaned)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function BookmarkEditor({
  preview,
  savedLabel,
  disabled,
  onSave,
  onClose,
}: {
  preview: string
  savedLabel: string | undefined
  disabled: boolean
  onSave: (label: string | undefined) => Promise<boolean>
  onClose: () => void
}) {
  const { t } = useI18n()
  const [value, setValue] = useState(savedLabel ?? '')
  const inputRef = useRef<HTMLInputElement>(null)
  const cancelledRef = useRef(false)
  const submittedRef = useRef(false)

  useEffect(() => {
    setValue(savedLabel ?? '')
  }, [savedLabel])

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  return (
    <input
      ref={inputRef}
      aria-label={t('chat.branch.bookmarkAria', { preview })}
      placeholder={t('chat.branch.bookmarkPlaceholder')}
      value={value}
      disabled={disabled}
      onChange={(event) => setValue(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          cancelledRef.current = true
          setValue(savedLabel ?? '')
          onClose()
        }
      }}
      onBlur={() => {
        if (cancelledRef.current || submittedRef.current) {
          cancelledRef.current = false
          return
        }
        submittedRef.current = true
        const trimmed = value.trim()
        if (trimmed === (savedLabel ?? '')) {
          setValue(savedLabel ?? '')
          onClose()
          return
        }
        void onSave(trimmed || undefined).then((ok) => {
          submittedRef.current = false
          if (!ok) setValue(savedLabel ?? '')
          onClose()
        })
      }}
    />
  )
}

export function BranchTree({
  sessionId,
  branches: { info, blocked, refresh, error },
}: {
  sessionId: string
  branches: SessionBranches
}) {
  const { t } = useI18n()
  const [notice, setNotice] = useState('')
  const [acting, setActing] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const actLock = useRef(false)
  const depth = new Map<string, number>()
  if (!info) return <p role="status">{error ?? t('chat.branch.loading')}</p>
  if (!info.native) return <p>{t('chat.branch.externalHistory')}</p>
  if (!info.entries.length) return <p>{t('chat.branch.empty')}</p>
  const roleLabel = (role: string) =>
    role === 'user'
      ? t('common.role.user')
      : role === 'assistant'
        ? t('common.role.assistant')
        : role === 'system'
          ? t('common.role.system')
          : role
  const act = async (task: () => Promise<unknown>) => {
    if (actLock.current) return false
    actLock.current = true
    setActing(true)
    try {
      setNotice('')
      await task()
      await refresh()
      return true
    } catch (cause) {
      setNotice(errorMessage(cause))
      return false
    } finally {
      actLock.current = false
      setActing(false)
    }
  }
  const lastChildIdxByParent = new Map<string, number>()
  info.entries.forEach((entry, idx) => {
    if (entry.parentId) lastChildIdxByParent.set(entry.parentId, idx)
  })
  return (
    <div className={styles.tree}>
      {notice && <p role="alert">{notice}</p>}
      <ul aria-label={t('chat.branch.listAria')}>
        {info.entries.map((entry, idx) => {
          const level = entry.parentId
            ? (depth.get(entry.parentId) ?? 0) + 1
            : 0
          depth.set(entry.id, level)
          const clampedLevel = Math.min(level, 6)
          const isChild = clampedLevel > 0
          const isLastChild =
            !entry.parentId || lastChildIdxByParent.get(entry.parentId) === idx
          const preview = formatBranchPreview(entry.text)
          const isEditing = editingId === entry.id
          return (
            <li
              key={entry.id}
              data-branch-level={clampedLevel}
              className={cn(
                isChild &&
                  (isLastChild ? styles.treeChildLast : styles.treeChildMid),
              )}
              style={
                isChild
                  ? { marginInlineStart: `${clampedLevel * 16}px` }
                  : undefined
              }
            >
              <div className={styles.treeRow}>
                <button
                  type="button"
                  className={styles.treeNode}
                  disabled={blocked || acting}
                  aria-current={entry.active ? 'step' : undefined}
                  onClick={() =>
                    void act(async () => {
                      const result = await vela.branchAction(sessionId, {
                        kind: 'navigate',
                        entryId: entry.id,
                        exact: true,
                        expectedLeafId: info.leafId,
                      })
                      if (result.cancelled)
                        setNotice(t('chat.branch.navigationCancelled'))
                    })
                  }
                >
                  <small>
                    {roleLabel(entry.role)}
                    {entry.active ? t('chat.branch.activePath') : ''}
                  </small>
                  <span className={styles.treeText}>{preview}</span>
                </button>
                {!isEditing && !entry.label ? (
                  <button
                    type="button"
                    className={styles.bookmarkTrigger}
                    aria-label={t('chat.branch.addBookmark')}
                    title={t('chat.branch.addBookmark')}
                    disabled={blocked || acting}
                    onClick={() => setEditingId(entry.id)}
                  >
                    <Bookmark size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              {isEditing ? (
                <BookmarkEditor
                  preview={preview}
                  savedLabel={entry.label}
                  disabled={blocked || acting}
                  onClose={() =>
                    setEditingId((current) =>
                      current === entry.id ? null : current,
                    )
                  }
                  onSave={(label) =>
                    act(() =>
                      vela.branchAction(sessionId, {
                        kind: 'label',
                        entryId: entry.id,
                        label,
                      }),
                    )
                  }
                />
              ) : entry.label ? (
                <button
                  type="button"
                  className={styles.bookmarkChip}
                  aria-label={t('chat.branch.editBookmark', {
                    label: entry.label,
                  })}
                  title={t('chat.branch.editBookmark', { label: entry.label })}
                  disabled={blocked || acting}
                  onClick={() => setEditingId(entry.id)}
                >
                  <Bookmark size={11} aria-hidden="true" />
                  <span>{entry.label}</span>
                </button>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
