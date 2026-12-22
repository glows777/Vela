import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n.tsx'
import {
  getProjectInstructions,
  saveProjectInstructions,
} from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { styles } from './project-settings-styles.ts'

export type InstructionsHandle = {
  save: () => Promise<void>
}

function formatAgentsPath(rawPath: string): string {
  const maxLen = 42
  if (rawPath.length <= maxLen) return rawPath
  const parts = rawPath.split('/').filter(Boolean)
  if (parts.length <= 2) return `…${rawPath.slice(-(maxLen - 1))}`
  const tail = parts.slice(-2).join('/')
  if (tail.length + 2 <= maxLen) return `…/${tail}`
  const file = parts[parts.length - 1] ?? rawPath
  return file.length + 2 <= maxLen
    ? `…/${file}`
    : `…${file.slice(-(maxLen - 1))}`
}

export const ProjectSettingsInstructions = forwardRef<
  InstructionsHandle,
  {
    projectId: string
    onSavingChange: (saving: boolean) => void
    onCanSaveChange: (canSave: boolean) => void
    onDirtyChange?: (dirty: boolean) => void
    onSavedFlash: () => void
  }
>(function ProjectSettingsInstructions(
  { projectId, onSavingChange, onCanSaveChange, onDirtyChange, onSavedFlash },
  ref,
) {
  const { t } = useI18n()
  const [path, setPath] = useState('')
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const reqSeqRef = useRef(0)
  const contentRef = useRef('')
  const activeProjectRef = useRef(projectId)
  const editRevRef = useRef(0)
  activeProjectRef.current = projectId

  const loadInstructions = useCallback(() => {
    const seq = ++reqSeqRef.current
    editRevRef.current += 1
    setLoading(true)
    setLoaded(false)
    setError('')
    void getProjectInstructions(projectId)
      .then((res) => {
        if (
          reqSeqRef.current !== seq ||
          activeProjectRef.current !== projectId
        ) {
          return
        }
        setPath(res.path)
        setContent(res.content)
        contentRef.current = res.content
        setLoaded(true)
        onDirtyChange?.(false)
      })
      .catch((cause) => {
        if (
          reqSeqRef.current !== seq ||
          activeProjectRef.current !== projectId
        ) {
          return
        }
        setLoaded(false)
        setError(errorMessage(cause))
      })
      .finally(() => {
        if (
          reqSeqRef.current === seq &&
          activeProjectRef.current === projectId
        ) {
          setLoading(false)
        }
      })
  }, [onDirtyChange, projectId])

  useEffect(() => {
    loadInstructions()
  }, [loadInstructions])

  useEffect(() => {
    onCanSaveChange(!loading && loaded)
  }, [loaded, loading, onCanSaveChange])

  const save = useCallback(async () => {
    if (loading || !loaded) return
    const submittedProject = activeProjectRef.current
    const submittedRev = editRevRef.current
    const submittedContent = contentRef.current
    onSavingChange(true)
    setError('')
    try {
      const updated = await saveProjectInstructions(
        submittedProject,
        submittedContent,
      )
      if (activeProjectRef.current !== submittedProject) return
      setPath(updated.path)
      if (editRevRef.current === submittedRev) {
        setContent(updated.content)
        contentRef.current = updated.content
        onDirtyChange?.(false)
        onSavedFlash()
      }
    } catch (cause) {
      if (activeProjectRef.current === submittedProject) {
        setError(errorMessage(cause))
      }
    } finally {
      onSavingChange(false)
    }
  }, [loaded, loading, onDirtyChange, onSavedFlash, onSavingChange])

  useImperativeHandle(ref, () => ({ save }), [save])

  return (
    <div className={styles.tabBody}>
      {error ? (
        <div className={styles.errorBanner} role="alert">
          <div>{error}</div>
          {!loaded && !loading ? (
            <div style={{ marginTop: 8 }}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={loadInstructions}
              >
                {t('common.action.retry')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div>
        <div className={styles.groupHeadRow}>
          <span className={styles.groupLabel}>
            {t('projects.settings.instructions.groupLabel')}
          </span>
          {path ? (
            <span className={styles.fileBadge} title={path}>
              {formatAgentsPath(path)}
            </span>
          ) : null}
        </div>
        <div className={styles.card}>
          <textarea
            aria-label={t('projects.settings.instructions.textareaAria')}
            className={`${styles.editorFlush} selectable`}
            placeholder={
              loading
                ? t('projects.settings.instructions.loadingPlaceholder')
                : !loaded
                  ? t('projects.settings.instructions.loadFailedPlaceholder')
                  : t('projects.settings.instructions.placeholder')
            }
            disabled={loading || !loaded}
            value={content}
            onChange={(event) => {
              const next = event.target.value
              editRevRef.current += 1
              contentRef.current = next
              setContent(next)
              onDirtyChange?.(true)
            }}
            onKeyDown={(event) => {
              if (
                (event.metaKey || event.ctrlKey) &&
                event.key.toLowerCase() === 's'
              ) {
                event.preventDefault()
                void save()
              }
            }}
          />
        </div>
      </div>
    </div>
  )
})
