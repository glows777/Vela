import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  Bookmark,
  Clock,
  Cpu,
  FileText,
  Folder,
  MessageSquare,
  Settings,
  X,
} from 'lucide-react'
import {
  AnimatePresence,
  motion,
  type Transition,
  useReducedMotion,
} from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  Project,
  ProjectUsage,
  SettingsState,
} from '../../shared/bridge.ts'
import { EnginePicker } from '../components/engine-picker.tsx'
import { Input } from '../components/field.tsx'
import { projectName, shortHomePath } from '../format.ts'
import {
  getProjectUsage,
  openDesktopFolder,
  revealDesktopPath,
} from '../owner-api.ts'
import { errorMessage, updateProjectSettings } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { escapeClosesPopoverFirst } from '../ui/dialog.tsx'
import { velaMotion } from '../ui/motion.ts'
import { vela } from '../vela.ts'
import { ProjectSettingsEnvironment } from './project-settings-environment.tsx'
import {
  type InstructionsHandle,
  ProjectSettingsInstructions,
} from './project-settings-instructions.tsx'
import { ProjectSettingsMemory } from './project-settings-memory.tsx'
import { ProjectSettingsRoutines } from './project-settings-routines.tsx'
import { styles } from './project-settings-styles.ts'
import { ProjectSettingsUsage } from './project-settings-usage.tsx'

export type ProjectSettingsTab =
  | 'general'
  | 'instructions'
  | 'environment'
  | 'memory'
  | 'routines'

const NAV_ITEMS: ReadonlyArray<{
  id: ProjectSettingsTab
  label: string
}> = [
  { id: 'general', label: 'General' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'environment', label: 'Environment' },
  { id: 'memory', label: 'Memory' },
  { id: 'routines', label: 'Routines' },
]

function navIcon(tab: ProjectSettingsTab) {
  switch (tab) {
    case 'general':
      return <Settings size={14} aria-hidden="true" />
    case 'instructions':
      return <FileText size={14} aria-hidden="true" />
    case 'environment':
      return <Cpu size={14} aria-hidden="true" />
    case 'memory':
      return <Bookmark size={14} aria-hidden="true" />
    case 'routines':
      return <Clock size={14} aria-hidden="true" />
  }
}

/** 860×600 warm Project Settings modal with 5 real-RPC sections. */
export function ProjectSettingsDialog({
  open,
  project,
  initialTab = 'general',
  tabSeq = 0,
  settings,
  onOpenChange,
  onOpenMemoryPage,
  onRemoveProject,
}: {
  open: boolean
  project?: Project
  initialTab?: ProjectSettingsTab
  tabSeq?: number
  settings: SettingsState
  onOpenChange: (open: boolean) => void
  onOpenMemoryPage: (projectId: string) => void
  onRemoveProject: (projectId: string) => Promise<void>
}) {
  const reduced = useReducedMotion() ?? false
  const [tab, setTab] = useState<ProjectSettingsTab>(initialTab)
  const [nameInput, setNameInput] = useState('')
  const [generalPending, setGeneralPending] = useState(false)
  const [generalError, setGeneralError] = useState('')
  const [savedFlash, setSavedFlash] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
  const [usage, setUsage] = useState<ProjectUsage | undefined>()
  const [usageError, setUsageError] = useState('')
  const [instructionsSaving, setInstructionsSaving] = useState(false)
  const [instructionsCanSave, setInstructionsCanSave] = useState(false)
  const [instructionsFlash, setInstructionsFlash] = useState(false)
  const [addRoutineSeq, setAddRoutineSeq] = useState(0)
  const [confirmRemove, setConfirmRemove] = useState<HTMLButtonElement>()

  const instructionsRef = useRef<InstructionsHandle>(null)
  const lastProjectRef = useRef<Project | undefined>(project)
  if (project) lastProjectRef.current = project
  const activeProject = project ?? lastProjectRef.current
  const usageReqRef = useRef(0)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    }
  }, [])

  const triggerSavedFlash = useCallback((kind: 'general' | 'instructions') => {
    if (kind === 'general') setSavedFlash(true)
    else setInstructionsFlash(true)
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    flashTimerRef.current = setTimeout(() => {
      setSavedFlash(false)
      setInstructionsFlash(false)
    }, 1800)
  }, [])

  const projectId = project?.id
  const displayTitle = activeProject ? projectName(activeProject) : ''
  const currentTitle = project ? projectName(project) : ''

  const appliedTabSeqRef = useRef(-1)

  useEffect(() => {
    if (!open || tab !== 'instructions') return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void instructionsRef.current?.save()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, tab])

  useEffect(() => {
    if (!open || !projectId) {
      appliedTabSeqRef.current = -1
      return
    }
    if (appliedTabSeqRef.current !== tabSeq) {
      appliedTabSeqRef.current = tabSeq
      setTab(initialTab)
    }
    setGeneralPending(false)
    setGeneralError('')
    setSavedFlash(false)
    setCopiedId(false)
    setInstructionsCanSave(false)
    setInstructionsFlash(false)
    setConfirmRemove(undefined)
  }, [open, projectId, initialTab, tabSeq])

  useEffect(() => {
    if (!open || !projectId) return
    setNameInput(currentTitle)
  }, [open, projectId, currentTitle])

  const [usageReloadSeq, setUsageReloadSeq] = useState(0)

  useEffect(() => {
    if (!open || !projectId) return
    void usageReloadSeq
    const seq = ++usageReqRef.current
    setUsageError('')
    void getProjectUsage(projectId)
      .then((res) => {
        if (usageReqRef.current === seq) setUsage(res)
      })
      .catch((cause) => {
        if (usageReqRef.current === seq) setUsageError(errorMessage(cause))
      })
  }, [open, projectId, usageReloadSeq])

  const localProject = project?.channel === 'local' ? project : undefined
  const [instructionsDirty, setInstructionsDirty] = useState(false)
  const [memoryDirty, setMemoryDirty] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState<{
    proceed: () => void
    trigger?: HTMLButtonElement | null
  }>()
  const activeTabDirty =
    (tab === 'instructions' && instructionsDirty) ||
    (tab === 'memory' && memoryDirty)
  const guardDiscard = (
    proceed: () => void,
    trigger?: HTMLButtonElement | null,
  ) => {
    if (!activeTabDirty) {
      proceed()
      return
    }
    setConfirmDiscard({ proceed, trigger })
  }
  const handleRenameSave = async () => {
    if (!localProject || generalPending) return
    const trimmed = nameInput.trim()
    if (!trimmed) {
      setGeneralError('Project name cannot be empty')
      return
    }
    setGeneralPending(true)
    setGeneralError('')
    try {
      await updateProjectSettings(localProject.id, { name: trimmed })
      triggerSavedFlash('general')
    } catch (cause) {
      setGeneralError(errorMessage(cause))
    } finally {
      setGeneralPending(false)
    }
  }

  const handleProjectDefaultPatch = async (
    patch: Parameters<typeof updateProjectSettings>[1],
  ) => {
    if (!activeProject || generalPending) return
    setGeneralPending(true)
    setGeneralError('')
    try {
      await updateProjectSettings(activeProject.id, patch)
      triggerSavedFlash('general')
    } catch (cause) {
      setGeneralError(errorMessage(cause))
    } finally {
      setGeneralPending(false)
    }
  }

  if (!activeProject) return null

  const activeNav = NAV_ITEMS.find((item) => item.id === tab) ?? NAV_ITEMS[0]!
  const projectEnv =
    activeProject.channel === 'local'
      ? (activeProject.location?.environment ?? 'local')
      : 'lark'
  const pathDisplay =
    activeProject.channel === 'lark'
      ? activeProject.id
      : shortHomePath(
          activeProject.cwd,
          projectEnv === 'local' ? settings.homeDir : undefined,
        )

  const dialogTransition: Transition = reduced
    ? { duration: 0 }
    : {
        duration: velaMotion.duration.dialog,
        ease: [...velaMotion.ease.out],
      }
  const overlayTransition: Transition = reduced
    ? { duration: 0 }
    : {
        duration: velaMotion.duration.micro,
        ease: [...velaMotion.ease.out],
      }
  const mod = navigator.platform.startsWith('Mac') ? '⌘S' : 'Ctrl+S'

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          guardDiscard(() => {
            setInstructionsDirty(false)
            setMemoryDirty(false)
            onOpenChange(false)
          })
          return
        }
        onOpenChange(true)
      }}
    >
      <AnimatePresence>
        {open ? (
          <DialogPrimitive.Portal key="project-settings" forceMount>
            <DialogPrimitive.Overlay asChild forceMount>
              <motion.div
                className={styles.overlay}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={overlayTransition}
              />
            </DialogPrimitive.Overlay>
            <DialogPrimitive.Content
              aria-describedby={undefined}
              onEscapeKeyDown={escapeClosesPopoverFirst}
              asChild
              forceMount
            >
              <motion.div
                className={styles.dialog}
                data-update-blocked={
                  activeTabDirty ||
                  instructionsSaving ||
                  generalPending ||
                  (Boolean(localProject) && nameInput.trim() !== currentTitle)
                }
                aria-label={`${displayTitle} · Project Settings`}
                initial={
                  reduced ? { opacity: 0 } : { opacity: 0, scale: 0.965 }
                }
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0 }}
                transition={dialogTransition}
              >
                <nav
                  className={styles.navPane}
                  aria-label="Project settings sections"
                >
                  <div className={styles.projectIdent}>
                    <span className={styles.identIcon}>
                      {activeProject.channel === 'lark' ? (
                        <MessageSquare size={14} aria-hidden="true" />
                      ) : (
                        <Folder size={14} aria-hidden="true" />
                      )}
                    </span>
                    <div className={styles.identText}>
                      <span className={styles.identName}>{displayTitle}</span>
                      <span className={styles.identSub}>Project Settings</span>
                    </div>
                  </div>
                  <div className={styles.navList}>
                    {NAV_ITEMS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={styles.navBtn}
                        aria-current={tab === item.id ? 'page' : undefined}
                        onClick={(event) => {
                          if (tab === item.id) return
                          guardDiscard(() => {
                            setInstructionsDirty(false)
                            setMemoryDirty(false)
                            setTab(item.id)
                          }, event.currentTarget)
                        }}
                      >
                        {navIcon(item.id)}
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </nav>

                <div className={styles.mainPane}>
                  <header className={styles.paneHeader}>
                    <DialogPrimitive.Title className={styles.paneTitle}>
                      {activeNav.label}
                    </DialogPrimitive.Title>
                    <div className={styles.paneHeaderRight}>
                      {tab === 'instructions' ? (
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={instructionsSaving || !instructionsCanSave}
                          onClick={() => void instructionsRef.current?.save()}
                        >
                          {instructionsFlash ? '✓ Saved' : `Save ${mod}`}
                        </Button>
                      ) : tab === 'memory' ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={(event) => {
                            guardDiscard(() => {
                              setMemoryDirty(false)
                              onOpenChange(false)
                              onOpenMemoryPage(activeProject.id)
                            }, event.currentTarget)
                          }}
                        >
                          Open Memory page
                        </Button>
                      ) : tab === 'routines' ? (
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          onClick={() => setAddRoutineSeq((s) => s + 1)}
                        >
                          + Add
                        </Button>
                      ) : null}
                      <DialogPrimitive.Close
                        className={styles.closeBtn}
                        aria-label="Close dialog"
                      >
                        <X size={16} aria-hidden="true" />
                      </DialogPrimitive.Close>
                    </div>
                  </header>

                  <div className={styles.paneScroll}>
                    <motion.div
                      key={tab}
                      initial={reduced ? false : { opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={
                        reduced
                          ? { duration: 0 }
                          : {
                              duration: 0.13,
                              ease: [...velaMotion.ease.out],
                            }
                      }
                    >
                      {tab === 'general' ? (
                        <div className={styles.tabBody}>
                          {generalError ? (
                            <p className={styles.errorBanner} role="alert">
                              {generalError}
                            </p>
                          ) : null}

                          <div>
                            <div className={styles.groupHeadRow}>
                              <span className={styles.groupLabel}>Project</span>
                              {savedFlash ? (
                                <span className={styles.statusBadge}>
                                  ✓ Saved
                                </span>
                              ) : null}
                            </div>
                            <div className={styles.card}>
                              <div className={styles.row}>
                                <label
                                  className={styles.rowTitle}
                                  htmlFor="proj-settings-name"
                                >
                                  Name
                                </label>
                                {localProject ? (
                                  <div className={styles.rowControl}>
                                    <Input
                                      id="proj-settings-name"
                                      className={styles.nameInput}
                                      value={nameInput}
                                      onChange={(event) =>
                                        setNameInput(event.target.value)
                                      }
                                      onKeyDown={(event) => {
                                        if (
                                          event.nativeEvent.isComposing ||
                                          event.key === 'Process'
                                        ) {
                                          return
                                        }
                                        if (event.key === 'Enter') {
                                          event.preventDefault()
                                          void handleRenameSave()
                                        }
                                      }}
                                    />
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      disabled={
                                        generalPending ||
                                        !nameInput.trim() ||
                                        nameInput.trim() === currentTitle
                                      }
                                      onClick={() => void handleRenameSave()}
                                    >
                                      Save
                                    </Button>
                                  </div>
                                ) : (
                                  <span className={styles.rowSub}>
                                    {displayTitle}
                                  </span>
                                )}
                              </div>

                              <div className={styles.row}>
                                <div className={styles.rowText}>
                                  <span className={styles.rowTitle}>
                                    {activeProject.channel === 'lark'
                                      ? 'Lark group'
                                      : 'Folder'}
                                  </span>
                                  <span
                                    className={`${styles.rowSub} ${styles.mono}`}
                                    title={pathDisplay}
                                  >
                                    {pathDisplay}
                                  </span>
                                </div>
                                {activeProject.channel === 'lark' ? (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => {
                                      void vela
                                        .copyMessageCode(activeProject.id)
                                        .then(() => {
                                          setCopiedId(true)
                                        })
                                        .catch((cause) =>
                                          setGeneralError(errorMessage(cause)),
                                        )
                                    }}
                                  >
                                    {copiedId ? '✓ Copied' : 'Copy Group ID'}
                                  </Button>
                                ) : projectEnv === 'local' &&
                                  activeProject.channel === 'local' &&
                                  activeProject.cwd ? (
                                  <div className={styles.folderActions}>
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => {
                                        void openDesktopFolder(
                                          activeProject.cwd,
                                          'editor',
                                        ).catch((cause) =>
                                          setGeneralError(errorMessage(cause)),
                                        )
                                      }}
                                    >
                                      Open in Editor
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => {
                                        void openDesktopFolder(
                                          activeProject.cwd,
                                          'terminal',
                                        ).catch((cause) =>
                                          setGeneralError(errorMessage(cause)),
                                        )
                                      }}
                                    >
                                      Open in Terminal
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => {
                                        void revealDesktopPath(
                                          activeProject.cwd,
                                        ).catch((cause) =>
                                          setGeneralError(errorMessage(cause)),
                                        )
                                      }}
                                    >
                                      {navigator.platform.startsWith('Mac')
                                        ? 'Reveal in Finder'
                                        : 'Show in folder'}
                                    </Button>
                                  </div>
                                ) : null}
                              </div>

                              <div className={styles.row}>
                                <div className={styles.rowText}>
                                  <span className={styles.rowTitle}>
                                    Coordinator
                                  </span>
                                  <span className={styles.rowSub}>
                                    {activeProject.channel === 'lark'
                                      ? 'Group timeline with topic threads'
                                      : 'Main session dispatches tasks into Threads drawer'}
                                  </span>
                                </div>
                                <span className={styles.activeBadge}>
                                  Active
                                </span>
                              </div>
                            </div>
                          </div>

                          {
                            <div>
                              <div className={styles.groupLabel}>
                                Defaults &amp; Visibility
                              </div>
                              <div className={styles.card}>
                                <div className={styles.engineSlots}>
                                  <div>
                                    <span className={styles.rowTitle}>
                                      Main Session
                                    </span>
                                    <EnginePicker
                                      label="Main Session engine and model"
                                      value={{
                                        driver:
                                          activeProject.defaultDriver ?? 'vela',
                                        model:
                                          activeProject.defaultModel ??
                                          undefined,
                                        thinkingLevel:
                                          activeProject.defaultThinkingLevel ??
                                          undefined,
                                      }}
                                      sessionId={
                                        activeProject.channel === 'local'
                                          ? activeProject.hubSessionId
                                          : activeProject.sessionId
                                      }
                                      environment={
                                        activeProject.location?.environment ??
                                        'local'
                                      }
                                      disabled={generalPending}
                                      onChange={(choice) =>
                                        handleProjectDefaultPatch({
                                          defaultDriver: choice.driver,
                                          defaultModel: choice.model ?? null,
                                          defaultThinkingLevel:
                                            choice.thinkingLevel ?? null,
                                        })
                                      }
                                    />
                                  </div>
                                  <div>
                                    <span className={styles.rowTitle}>
                                      Worker Threads
                                    </span>
                                    <EnginePicker
                                      label="Worker Threads engine and model"
                                      value={activeProject.workerEngine ?? {}}
                                      inheritLabel="Use Main Session"
                                      inheritDriver={
                                        activeProject.defaultDriver
                                      }
                                      sessionId={
                                        activeProject.channel === 'local'
                                          ? activeProject.hubSessionId
                                          : activeProject.sessionId
                                      }
                                      environment={
                                        activeProject.location?.environment ??
                                        'local'
                                      }
                                      disabled={generalPending}
                                      onChange={(choice) =>
                                        handleProjectDefaultPatch({
                                          workerEngine: choice,
                                        })
                                      }
                                    />
                                  </div>
                                </div>
                              </div>
                            </div>
                          }

                          <ProjectSettingsUsage
                            usage={usage}
                            error={usageError}
                            onRetry={() => setUsageReloadSeq((cur) => cur + 1)}
                          />

                          {localProject ? (
                            <section aria-labelledby="proj-settings-danger">
                              <h3
                                id="proj-settings-danger"
                                className={`${styles.groupLabel} ${styles.dangerLabel}`}
                              >
                                Danger zone
                              </h3>
                              <div
                                className={`${styles.card} ${styles.dangerCard}`}
                              >
                                <div className={styles.row}>
                                  <div className={styles.rowText}>
                                    <span className={styles.rowTitle}>
                                      Remove project
                                    </span>
                                    <span className={styles.rowSub}>
                                      Remove from Vela and delete its Vela chat
                                      history (files on disk stay untouched)
                                    </span>
                                  </div>
                                  <Button
                                    type="button"
                                    variant="danger"
                                    size="sm"
                                    onClick={(event) =>
                                      setConfirmRemove(event.currentTarget)
                                    }
                                  >
                                    Remove project
                                  </Button>
                                </div>
                              </div>
                            </section>
                          ) : null}
                        </div>
                      ) : tab === 'instructions' ? (
                        <ProjectSettingsInstructions
                          ref={instructionsRef}
                          projectId={activeProject.id}
                          onSavingChange={setInstructionsSaving}
                          onCanSaveChange={setInstructionsCanSave}
                          onDirtyChange={setInstructionsDirty}
                          onSavedFlash={() => triggerSavedFlash('instructions')}
                        />
                      ) : tab === 'environment' ? (
                        <ProjectSettingsEnvironment project={activeProject} />
                      ) : tab === 'memory' ? (
                        <ProjectSettingsMemory
                          projectId={activeProject.id}
                          onDirtyChange={setMemoryDirty}
                        />
                      ) : (
                        <ProjectSettingsRoutines
                          project={activeProject}
                          addTriggerSeq={addRoutineSeq}
                        />
                      )}
                    </motion.div>
                  </div>
                </div>
              </motion.div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        ) : null}
      </AnimatePresence>

      {confirmRemove ? (
        <ConfirmDialog
          title="Remove project"
          description={`Remove “${displayTitle}” from Vela? Files on disk stay untouched, but its Vela chat history will be permanently deleted.`}
          trigger={confirmRemove}
          onCancel={() => setConfirmRemove(undefined)}
          onConfirm={() => {
            const id = activeProject.id
            setConfirmRemove(undefined)
            onOpenChange(false)
            void onRemoveProject(id)
          }}
        />
      ) : null}
      {confirmDiscard ? (
        <ConfirmDialog
          title="Discard unsaved changes"
          description="You have unsaved edits in this tab."
          trigger={confirmDiscard.trigger}
          onCancel={() => setConfirmDiscard(undefined)}
          onConfirm={() => {
            const proceed = confirmDiscard.proceed
            setConfirmDiscard(undefined)
            proceed()
          }}
        />
      ) : null}
    </DialogPrimitive.Root>
  )
}
