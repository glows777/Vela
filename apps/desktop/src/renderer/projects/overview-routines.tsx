/**
 * `Overview › Routines` Tab:
 * Lists this Project's Cron & GitHub Webhook routines with toggle switch,
 * schedule expression, last run summary supporting `(no output)` quiet state,
 * `Run now`, edit/delete, and `+ Routine`.
 */

import * as SwitchPrimitive from '@radix-ui/react-switch'
import { Loader2, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { ProjectRecord, ProjectRoutine } from '../../shared/projects.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { ProjectRoutineDialog } from './project-routine-dialog.tsx'
import { projectStyles } from './project-styles.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import {
  deleteProjectRoutine,
  formatRoutineTriggerSummary,
  formatShortTimestamp,
  listProjectRoutines,
  runProjectRoutineNow,
  toggleProjectRoutineEnabled,
} from './projects-resources-actions.ts'
import { getProjectsBridge } from './projects-store.ts'

export function ProjectRoutineCard({
  projectSlug,
  routine,
  hasRepos,
  running,
  onToggle,
  onRunNow,
  onEdit,
  onDelete,
}: {
  projectSlug: string
  routine: ProjectRoutine
  hasRepos?: boolean
  running: boolean
  onToggle: (nextEnabled: boolean) => void
  onRunNow: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const { locale, t } = useI18n()
  const effectiveTarget =
    routine.target ??
    (hasRepos === undefined ? undefined : hasRepos ? 'thread' : 'main')
  const isNoOutput =
    routine.lastRunStatus === 'no_output' ||
    routine.lastRunSummary?.trim() === '(no output)'
  const isError = routine.lastRunStatus === 'error'
  const lastRunTime = formatShortTimestamp(routine.lastRunAt, locale)
  const lastRunText = !routine.lastRunAt
    ? routine.enabled
      ? t('projects.v2.routines.neverRun')
      : t('projects.v2.routines.disabled')
    : isNoOutput
      ? `${lastRunTime} · ${t('projects.v2.routines.noOutput')}`
      : `${lastRunTime} · ${routine.lastRunSummary || ''}`

  return (
    <div
      className={styles.routineCard}
      data-routine-card={routine.id}
      data-routine-project={projectSlug}
      data-routine-last-status={routine.lastRunStatus ?? 'never'}
    >
      <div className={styles.routineTop}>
        <span className={styles.routineName} title={routine.name}>
          {routine.name}
        </span>
        <div className={styles.routineActions}>
          <button
            type="button"
            className={projectStyles.iconBtn}
            disabled={running}
            aria-label={t('projects.v2.routines.runNowAria', {
              name: routine.name,
            })}
            title={t('projects.v2.routines.runNow')}
            data-routine-run={routine.id}
            onClick={onRunNow}
          >
            {running ? (
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            ) : (
              <Play size={12.5} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className={projectStyles.iconBtn}
            aria-label={t('projects.v2.routines.editAria', {
              name: routine.name,
            })}
            title={t('common.action.edit')}
            data-routine-edit={routine.id}
            onClick={onEdit}
          >
            <Pencil size={12.5} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={projectStyles.iconBtn}
            aria-label={t('projects.v2.routines.deleteAria', {
              name: routine.name,
            })}
            title={t('common.action.delete')}
            data-routine-delete={routine.id}
            onClick={onDelete}
          >
            <Trash2 size={12.5} aria-hidden="true" />
          </button>
          <SwitchPrimitive.Root
            checked={routine.enabled}
            onCheckedChange={onToggle}
            aria-label={t('projects.v2.routines.toggleAria', {
              name: routine.name,
            })}
            data-routine-toggle={routine.id}
            className={styles.macSwitch}
          >
            <SwitchPrimitive.Thumb className={styles.macSwitchThumb} />
          </SwitchPrimitive.Root>
        </div>
      </div>

      <div className={styles.routineMeta}>
        <span>{formatRoutineTriggerSummary(routine.trigger)}</span>
        {effectiveTarget ? (
          <>
            <span aria-hidden="true">·</span>
            <span data-routine-target={effectiveTarget}>
              {effectiveTarget === 'main'
                ? t('projects.v2.routines.targetMain')
                : t('projects.v2.routines.targetThread')}
            </span>
          </>
        ) : null}
        {effectiveTarget === 'thread' && routine.notifyMain ? (
          <>
            <span aria-hidden="true">·</span>
            <span data-routine-notify-main="true">
              {t('projects.v2.routines.notifyMainBadge')}
            </span>
          </>
        ) : null}
        {routine.engine?.engine ? (
          <>
            <span aria-hidden="true">·</span>
            <span>{agentDisplayName(routine.engine.engine)}</span>
          </>
        ) : null}
      </div>

      <div
        className={cn(
          'text-[11.5px] leading-[1.4] truncate',
          isError
            ? 'text-accent-ink'
            : isNoOutput
              ? 'font-mono text-subtle opacity-85'
              : 'text-muted',
        )}
        data-routine-summary={routine.id}
      >
        {lastRunText}
      </div>
    </div>
  )
}

export function OverviewRoutinesTab({ project }: { project: ProjectRecord }) {
  const { t } = useI18n()
  const [routines, setRoutines] = useState<ProjectRoutine[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<ProjectRoutine | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      const res = await listProjectRoutines(project.slug)
      setRoutines(res.routines)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [project.slug])

  useEffect(() => {
    setLoading(true)
    void load()
  }, [load])

  useEffect(() => {
    const bridge = getProjectsBridge()
    if (!bridge) return
    return bridge.onEvent((ev) => {
      if (ev.type === 'routine_run' && ev.record.projectSlug === project.slug) {
        void load()
      }
    })
  }, [project.slug, load])

  const handleToggle = async (routine: ProjectRoutine, enabled: boolean) => {
    setError(null)
    setRoutines((prev) =>
      prev.map((item) =>
        item.id === routine.id ? { ...item, enabled } : item,
      ),
    )
    try {
      await toggleProjectRoutineEnabled(project.slug, routine, enabled)
    } catch (cause) {
      setError(errorMessage(cause))
      void load()
    }
  }

  const handleRunNow = async (routine: ProjectRoutine) => {
    if (runningId) return
    setRunningId(routine.id)
    setError(null)
    try {
      await runProjectRoutineNow(project.slug, routine.id)
      await load()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setRunningId(null)
    }
  }

  const handleDelete = async (routine: ProjectRoutine) => {
    setError(null)
    try {
      await deleteProjectRoutine(project.slug, routine.id)
      setRoutines((prev) => prev.filter((item) => item.id !== routine.id))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <div
      className={projectStyles.rightBody}
      data-overview-routines={project.slug}
    >
      <div className={styles.routinesHead}>
        <span className={styles.routinesLabel}>
          {t('projects.v2.routines.heading')}
        </span>
        <button
          type="button"
          className={projectStyles.quietChip}
          data-overview-add-routine="true"
          onClick={() => {
            setEditing(null)
            setDialogOpen(true)
          }}
        >
          <Plus size={12} aria-hidden="true" />
          <span>{t('projects.v2.routines.addButton')}</span>
        </button>
      </div>

      {error ? (
        <div
          className="px-3 py-2 rounded-[9px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
          role="alert"
        >
          {error}
        </div>
      ) : null}

      {loading && routines.length === 0 ? (
        <div className="py-8 text-center text-[12.5px] text-subtle">
          {t('projects.routines.loading')}
        </div>
      ) : routines.length === 0 ? (
        <div className="py-8 px-4 text-center text-[12.5px] text-subtle">
          {t('projects.v2.routines.empty')}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {routines.map((routine) => (
            <ProjectRoutineCard
              key={routine.id}
              projectSlug={project.slug}
              routine={routine}
              hasRepos={project.repos.length > 0}
              running={runningId === routine.id}
              onToggle={(next) => void handleToggle(routine, next)}
              onRunNow={() => void handleRunNow(routine)}
              onEdit={() => {
                setEditing(routine)
                setDialogOpen(true)
              }}
              onDelete={() => void handleDelete(routine)}
            />
          ))}
        </div>
      )}

      <ProjectRoutineDialog
        open={dialogOpen}
        project={project}
        projectSlug={project.slug}
        editing={
          editing ? { projectSlug: project.slug, routine: editing } : null
        }
        onOpenChange={(next) => {
          setDialogOpen(next)
          if (!next) setEditing(null)
        }}
        onSaved={() => void load()}
      />
    </div>
  )
}
