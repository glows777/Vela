/**
 * Projects v2 CRUD & adoption dialogs in Vela Mono style:
 * - `NewProjectV2Dialog`: minimal Name + 1 or more local/SSH repo folders
 * - `DeleteProjectV2Dialog`: runs `inspectWorktree` dirty/unmerged safety check
 * - `MoveToProjectDialog`: adopts a standalone Herdr terminal into a Project v2
 */

import { Folder, Plus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrMachine, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectRecord,
  ProjectRepo,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import {
  isLocalProjectHostId,
  LOCAL_PROJECT_HOST_ID,
  type ProjectKey,
  parseBridgeTerminalAddress,
} from '../../shared/remote-hosts.ts'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { MacCheckboxTile } from '../ui/mac-checkbox-tile.tsx'
import { Select } from '../ui/select.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import {
  ProjectFormDialogFooter,
  useProjectDialogAsync,
} from './project-dialog-footer.tsx'
import {
  adoptTerminalIntoProjectV2,
  createProjectV2,
  deleteProjectV2,
} from './projects-actions.ts'
import { projectHostIdOf, projectRecordKey } from './projects-store.ts'
import {
  inspectProjectWorktreesForDelete,
  type ProjectWorktreeDeleteCheck,
} from './projects-worktree-meta.ts'
import { useRemoteHostsSelector } from './remote-hosts-store.ts'

type RepoDraftRow = {
  key: string
  path: string
  machine: string
  defaultBranch: string
}

function makeRepoRow(index: number): RepoDraftRow {
  return {
    key: `repo-${Date.now()}-${index}`,
    path: '',
    machine: '__local__',
    defaultBranch: 'main',
  }
}

export function NewProjectV2Form({
  open,
  machines = [],
  targetHostId = null,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  machines?: readonly HerdrMachine[]
  targetHostId?: string | null
  onOpenChange: (open: boolean) => void
  onCreated: (project: ProjectRecord) => void
}) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [rows, setRows] = useState<RepoDraftRow[]>(() => [makeRepoRow(0)])
  const action = useProjectDialogAsync()
  const isRemoteHost = !isLocalProjectHostId(targetHostId)
  const targetHost = useRemoteHostsSelector((snap) =>
    isRemoteHost ? snap.hosts.find((h) => h.id === targetHostId) : undefined,
  )
  const targetHostLabel = targetHost?.name || targetHostId || ''

  useEffect(() => {
    void targetHostId
    if (!open) return
    setName('')
    setRows([makeRepoRow(0)])
    action.reset()
  }, [open, targetHostId, action.reset])

  const remoteMachines = isRemoteHost
    ? []
    : machines.filter((m) => Boolean(m.name.trim()))

  const pickLocalFolder = async (rowKey: string) => {
    if (isRemoteHost) return
    try {
      const picked = await vela.chooseFolder()
      if (!picked) return
      setRows((prev) =>
        prev.map((row) =>
          row.key === rowKey
            ? { ...row, path: picked, machine: '__local__' }
            : row,
        ),
      )
      if (!name.trim()) {
        const base = picked.split(/[\\/]/).filter(Boolean).pop()
        if (base) setName(base)
      }
    } catch (cause) {
      action.setError(errorMessage(cause))
    }
  }

  const submit = async () => {
    const cleanName = name.trim()
    if (!cleanName || action.pending) return
    const repos: ProjectRepo[] = rows
      .filter((r) => r.path.trim().length > 0)
      .map((r, idx) => ({
        id: `repo-${idx + 1}`,
        path: r.path.trim(),
        machine: isRemoteHost || r.machine === '__local__' ? null : r.machine,
        defaultBranch: r.defaultBranch.trim() || 'main',
      }))
    if (repos.length === 0) {
      action.setError(t('projects.v2.newProject.repoRequired'))
      return
    }
    const created = await action.run(() =>
      createProjectV2({
        name: cleanName,
        repos,
        ...(isRemoteHost && targetHostId ? { hostId: targetHostId } : {}),
      }),
    )
    if (created) {
      onOpenChange(false)
      onCreated(created)
    }
  }

  return (
    <form
      className="flex flex-col gap-4"
      data-new-project-v2-form="true"
      data-new-project-host={isRemoteHost ? targetHostId : 'local'}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      {isRemoteHost ? (
        <div className="flex items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[6px] bg-fill-quiet border border-hairline font-mono text-[11px] font-medium text-muted"
            data-new-project-host-pill={targetHostId ?? undefined}
          >
            {t('projects.v2.newProject.remoteHostBadge', {
              host: targetHostLabel,
            })}
          </span>
        </div>
      ) : null}

      <Field
        label={t('projects.v2.newProject.nameLabel')}
        htmlFor="proj-v2-name"
      >
        <Input
          id="proj-v2-name"
          value={name}
          autoFocus
          placeholder={t('projects.v2.newProject.namePlaceholder')}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-[12.5px] font-medium text-ink">
            {t('projects.v2.newProject.reposLabel')}
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 h-6 px-2 border-0 rounded-[6px] bg-transparent text-muted text-[12px] hover:bg-fill-quiet hover:text-ink"
            data-new-project-add-repo="true"
            onClick={() =>
              setRows((prev) => [...prev, makeRepoRow(prev.length)])
            }
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('projects.v2.newProject.addRepo')}</span>
          </button>
        </div>

        {rows.map((row, idx) => (
          <div
            key={row.key}
            className="flex flex-col gap-1.5 p-2.5 rounded-[10px] border border-hairline bg-canvas"
            data-new-project-repo-row={idx}
          >
            <div className="flex items-center gap-1.5">
              <Input
                aria-label={t('projects.v2.newProject.repoPathAria', {
                  index: idx + 1,
                })}
                className="flex-1 min-w-0 font-mono text-[12.5px]"
                value={row.path}
                placeholder={
                  isRemoteHost
                    ? t('projects.v2.newProject.remoteRepoPathPlaceholder', {
                        host: targetHostLabel,
                      })
                    : t('projects.v2.newProject.repoPathPlaceholder')
                }
                spellCheck={false}
                onChange={(e) => {
                  const val = e.target.value
                  setRows((prev) =>
                    prev.map((item) =>
                      item.key === row.key ? { ...item, path: val } : item,
                    ),
                  )
                }}
              />
              {!isRemoteHost && row.machine === '__local__' ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-new-project-choose-folder="true"
                  onClick={() => void pickLocalFolder(row.key)}
                >
                  {t('nav.newProject.chooseFolder')}
                </Button>
              ) : null}
              {rows.length > 1 ? (
                <button
                  type="button"
                  className="grid size-7 flex-none place-items-center rounded-[7px] border-0 bg-transparent text-muted hover:bg-accent-soft hover:text-accent-ink"
                  aria-label={t('projects.v2.newProject.removeRepoAria')}
                  onClick={() =>
                    setRows((prev) =>
                      prev.filter((item) => item.key !== row.key),
                    )
                  }
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              ) : null}
            </div>
            {remoteMachines.length > 0 ? (
              <div className="flex items-center gap-2">
                <Select
                  label={t('projects.v2.newProject.hostAria')}
                  value={row.machine}
                  options={[
                    {
                      value: '__local__',
                      label: t('projects.v2.newProject.hostLocal'),
                    },
                    ...remoteMachines.map((m) => ({
                      value: m.name,
                      label: `ssh · ${m.name}`,
                    })),
                  ]}
                  onChange={(val) =>
                    setRows((prev) =>
                      prev.map((item) =>
                        item.key === row.key ? { ...item, machine: val } : item,
                      ),
                    )
                  }
                />
              </div>
            ) : null}
          </div>
        ))}
      </div>

      <ProjectFormDialogFooter
        error={action.error}
        pending={action.pending}
        submitDisabled={!name.trim()}
        submitLabel={t('nav.newProject.createProject')}
        submitDataAttr={{ 'data-new-project-submit': 'true' }}
      />
    </form>
  )
}

export function NewProjectV2Dialog(props: {
  open: boolean
  machines?: readonly HerdrMachine[]
  targetHostId?: string | null
  onOpenChange: (open: boolean) => void
  onCreated: (project: ProjectRecord) => void
}) {
  const { t } = useI18n()
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        title={t('projects.v2.newProject.title')}
        description={t('projects.v2.newProject.desc')}
        className="w-[min(520px,calc(100vw-32px))]"
      >
        <NewProjectV2Form {...props} />
      </DialogContent>
    </Dialog>
  )
}

export function DeleteProjectV2Dialog({
  project,
  threads,
  onCancel,
  onDeleted,
}: {
  project: ProjectRecord | null
  threads: readonly ProjectThreadRef[]
  onCancel: () => void
  onDeleted: (slug: string) => void
}) {
  const { t } = useI18n()
  const [checking, setChecking] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [cleanupWorktrees, setCleanupWorktrees] = useState(true)
  const [error, setError] = useState('')
  const [results, setResults] = useState<ProjectWorktreeDeleteCheck[]>([])
  const threadsRef = useRef(threads)
  threadsRef.current = threads

  const projectSlug = project?.slug ?? null
  const targetsKey = useMemo(() => {
    if (!projectSlug) return ''
    const seen = new Set<string>()
    const keys: string[] = []
    for (const thread of threads) {
      const wt = thread.worktreePath?.trim()
      if (!wt || thread.worktreeCleanedAt) continue
      const key = `${thread.machine ?? 'local'}\0${wt.replace(/[\\/]+$/, '')}`
      if (seen.has(key)) continue
      seen.add(key)
      keys.push(key)
    }
    return keys.join('\n')
  }, [projectSlug, threads])

  // Reset user's cleanup checkbox ONLY when opening/switching projects, never on background thread updates.
  useEffect(() => {
    setCleanupWorktrees(true)
    setDeleting(false)
    setError('')
    if (!projectSlug) {
      setResults([])
      setChecking(false)
    }
  }, [projectSlug])

  useEffect(() => {
    void targetsKey
    if (!projectSlug) return
    let cancelled = false
    setChecking(true)
    setError('')
    void inspectProjectWorktreesForDelete(threadsRef.current)
      .then((inspected) => {
        if (!cancelled) setResults(inspected)
      })
      .finally(() => {
        if (!cancelled) setChecking(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectSlug, targetsKey])

  // Keep `risky` and `cleanLanded` strictly disjoint and aligned with backend `worktree-gc.ts`
  // (`safeToRemove === isWorktree && !dirty && landed`).
  const risky = results.filter(
    (entry) =>
      entry.inspection && (entry.inspection.dirty || !entry.inspection.landed),
  )
  const failed = results.filter((entry) => Boolean(entry.error))
  const cleanLanded = results.filter(
    (entry) =>
      !entry.error &&
      entry.inspection?.isWorktree &&
      entry.inspection.safeToRemove,
  )

  const confirmDelete = async () => {
    if (!project || deleting) return
    setDeleting(true)
    setError('')
    try {
      await deleteProjectV2(project.slug, {
        cleanupWorktrees: cleanLanded.length > 0 && cleanupWorktrees,
      })
      onDeleted(project.slug)
    } catch (cause) {
      setError(errorMessage(cause))
      setDeleting(false)
    }
  }

  return (
    <Dialog
      open={project !== null}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
    >
      <DialogContent
        title={t('projects.v2.delete.title', { name: project?.name ?? '' })}
        description={t('projects.v2.delete.desc')}
      >
        {checking ? (
          <div className="flex items-center gap-2 text-[12.5px] text-muted py-2">
            <StatusMark state="loading" size={14} />
            <span>{t('projects.v2.delete.inspectingWorktrees')}</span>
          </div>
        ) : risky.length > 0 || failed.length > 0 ? (
          <div
            className="flex flex-col gap-2 p-3 rounded-[10px] border border-need-ring bg-need-soft"
            data-delete-worktree-warning="true"
          >
            {risky.length > 0 ? (
              <>
                <div className="text-[12.5px] font-semibold text-accent-ink">
                  {t('projects.v2.delete.riskyWarning', {
                    count: risky.length,
                  })}
                </div>
                <ul className="m-0 pl-4 flex flex-col gap-1 text-[12px] text-ink">
                  {risky.map(({ thread, inspection }) => (
                    <li key={thread.id} className="font-mono">
                      {thread.branch || thread.title}
                      {inspection?.dirty
                        ? ` · ${t('projects.v2.delete.dirtyFiles', { count: inspection.dirtyCount })}`
                        : ''}
                      {inspection && !inspection.landed
                        ? ` · ${t('projects.v2.delete.unmerged')}`
                        : ''}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {failed.length > 0 ? (
              <>
                <div className="text-[12.5px] font-semibold text-accent-ink">
                  {t('projects.v2.delete.inspectionFailed', {
                    count: failed.length,
                  })}
                </div>
                <ul className="m-0 pl-4 flex flex-col gap-1 text-[12px] text-ink">
                  {failed.map(({ thread, error: inspectErr }) => (
                    <li
                      key={thread.id}
                      className="font-mono"
                      data-delete-worktree-error={thread.id}
                    >
                      {thread.branch || thread.title} · {inspectErr}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        ) : (
          <p className="m-0 text-[12.5px] text-muted">
            {t('projects.v2.delete.cleanWorktrees')}
          </p>
        )}

        {!checking && cleanLanded.length > 0 ? (
          <div data-delete-cleanup-worktrees-checkbox="true">
            <MacCheckboxTile
              title={t('projects.v2.delete.cleanupCheckboxTitle', {
                count: cleanLanded.length,
              })}
              description={
                risky.length > 0 || failed.length > 0
                  ? t('projects.v2.delete.cleanupCheckboxDescPreserved')
                  : t('projects.v2.delete.cleanupCheckboxDescAll')
              }
              checked={cleanupWorktrees}
              disabled={deleting}
              onChange={setCleanupWorktrees}
            />
          </div>
        ) : null}

        {error ? (
          <p className="m-0 text-[12px] text-accent-ink" role="alert">
            {error}
          </p>
        ) : null}

        <footer className="flex justify-end gap-2 pt-1">
          <DialogClose asChild>
            <Button type="button" variant="secondary">
              {t('common.action.cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="danger"
            disabled={checking || deleting}
            loading={deleting}
            data-confirm-delete-project="true"
            onClick={() => void confirmDelete()}
          >
            {t('projects.v2.delete.confirmButton')}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  )
}

export function MoveToProjectList({
  terminal,
  terminalTitle,
  projects,
  onClose,
  onAdopted,
}: {
  terminal: HerdrTerminal | null
  terminalTitle: string
  projects: readonly ProjectRecord[]
  onClose: () => void
  onAdopted: (projectKey: ProjectKey, threadId: string) => void
}) {
  const { t } = useI18n()
  const [busyKey, setBusyKey] = useState<ProjectKey | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!terminal) {
      setBusyKey(null)
      setError('')
    }
  }, [terminal])

  // `adoptTerminal` is strictly same-host: standalone local terminals can only
  // move into local projects (never remote Bridge host projects).
  const terminalHostId = terminal
    ? (parseBridgeTerminalAddress(terminal.address)?.hostId ??
      LOCAL_PROJECT_HOST_ID)
    : LOCAL_PROJECT_HOST_ID
  const eligibleProjects = useMemo(
    () => projects.filter((p) => projectHostIdOf(p) === terminalHostId),
    [projects, terminalHostId],
  )

  const moveInto = async (project: ProjectRecord) => {
    const projectKey = projectRecordKey(project)
    if (!terminal || busyKey) return
    setBusyKey(projectKey)
    setError('')
    try {
      const thread = await adoptTerminalIntoProjectV2({
        projectSlug: projectKey,
        terminalAddress: terminal.address,
        title: terminalTitle,
      })
      onClose()
      if (thread) onAdopted(projectKey, thread.id)
    } catch (cause) {
      setError(errorMessage(cause))
      setBusyKey(null)
    }
  }

  return (
    <>
      {eligibleProjects.length === 0 ? (
        <p className="m-0 py-4 text-[13px] text-subtle">
          {t('projects.v2.moveToProject.noProjects')}
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          {eligibleProjects.map((project) => {
            const projectKey = projectRecordKey(project)
            return (
              <button
                key={projectKey}
                type="button"
                disabled={busyKey !== null}
                data-move-to-project-option={projectKey}
                className="flex items-center justify-between gap-2.5 w-full px-3 py-2.5 rounded-[9px] border border-hairline bg-canvas text-left text-ink hover:bg-menu-hover disabled:opacity-50"
                onClick={() => void moveInto(project)}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Folder
                    size={14}
                    className="text-muted flex-none"
                    aria-hidden="true"
                  />
                  <span className="text-[13px] font-medium truncate">
                    {project.name}
                  </span>
                </span>
                <span className="font-mono text-[11px] text-subtle truncate max-w-[200px]">
                  {project.repos[0]
                    ? formatHerdrCwd(project.repos[0].path)
                    : project.slug}
                </span>
              </button>
            )
          })}
        </div>
      )}
      {error ? (
        <p className="m-0 text-[12px] text-accent-ink" role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}

export function MoveToProjectDialog(props: {
  terminal: HerdrTerminal | null
  terminalTitle: string
  projects: readonly ProjectRecord[]
  onClose: () => void
  onAdopted: (projectKey: ProjectKey, threadId: string) => void
}) {
  const { t } = useI18n()
  return (
    <Dialog
      open={props.terminal !== null}
      onOpenChange={(next) => {
        if (!next) props.onClose()
      }}
    >
      <DialogContent
        title={t('projects.v2.moveToProject.title')}
        description={t('projects.v2.moveToProject.desc', {
          name: props.terminalTitle,
        })}
      >
        <MoveToProjectList {...props} />
      </DialogContent>
    </Dialog>
  )
}
