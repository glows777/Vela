/**
 * Single-core Global `Routines` page wired directly to `ProjectRuntime`
 * (`window.vela.projects.routines`), aggregating Cron & GitHub Webhook routines
 * across all Projects v2 with `(no output)` quiet status, `Run now`, toggle,
 * edit/delete, and `+ New routine`.
 */

import { useCallback, useEffect, useState } from 'react'
import yawnUrl from '../../assets/vela-yawn.webp'
import type { ProjectRecord, ProjectRoutine } from '../../shared/projects.ts'
import { PageHero } from '../components/page-hero.tsx'
import { errorMessage } from '../errors.ts'
import { countWord } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { ProjectRoutineCard } from '../projects/overview-routines.tsx'
import { ProjectRoutineDialog } from '../projects/project-routine-dialog.tsx'
import {
  deleteProjectRoutine,
  listProjectRoutines,
  runProjectRoutineNow,
  toggleProjectRoutineEnabled,
} from '../projects/projects-resources-actions.ts'
import {
  getProjectsBridge,
  projectRecordKey,
  shallowEqual,
  useProjectsSelector,
} from '../projects/projects-store.ts'
import { remoteHostDisplayLabel } from '../projects/remote-hosts-store.ts'
import { Button } from '../ui/button.tsx'
import { styles } from './routines-page-styles.ts'

const YAWN_CROP = { x: 0.14, y: 0.17, width: 0.72, height: 0.42 }

type RoutineGroup = {
  project: ProjectRecord
  routines: ProjectRoutine[]
  error?: string
}

export function ProjectsV2RoutinesPage({
  onOpenProjectV2,
}: {
  onOpenProjectV2?: (slug: string) => void
}) {
  const { locale, t } = useI18n()
  const projects = useProjectsSelector((snap) => snap.projects, shallowEqual)
  const [groups, setGroups] = useState<RoutineGroup[]>([])
  const [loaded, setLoaded] = useState(false)
  const [runningKey, setRunningKey] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<{
    projectSlug: string
    routine: ProjectRoutine
  } | null>(null)

  const loadAll = useCallback(async () => {
    const settled = await Promise.all(
      projects.map(async (project): Promise<RoutineGroup> => {
        try {
          const { routines } = await listProjectRoutines(
            projectRecordKey(project),
          )
          return { project, routines }
        } catch (cause) {
          return { project, routines: [], error: errorMessage(cause) }
        }
      }),
    )
    setGroups(settled)
    setLoaded(true)
  }, [projects])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    const bridge = getProjectsBridge()
    if (!bridge) return
    return bridge.onEvent((ev) => {
      if (ev.type === 'routine_run') void loadAll()
    })
  }, [loadAll])

  const handleToggle = async (
    projectKey: string,
    routine: ProjectRoutine,
    enabled: boolean,
  ) => {
    setActionError(null)
    setGroups((prev) =>
      prev.map((g) =>
        projectRecordKey(g.project) === projectKey
          ? {
              ...g,
              routines: g.routines.map((r) =>
                r.id === routine.id ? { ...r, enabled } : r,
              ),
            }
          : g,
      ),
    )
    try {
      await toggleProjectRoutineEnabled(projectKey, routine, enabled)
    } catch (cause) {
      setActionError(errorMessage(cause))
      void loadAll()
    }
  }

  const handleRunNow = async (slug: string, routine: ProjectRoutine) => {
    const key = `${slug}:${routine.id}`
    if (runningKey) return
    setRunningKey(key)
    setActionError(null)
    try {
      await runProjectRoutineNow(slug, routine.id)
      await loadAll()
    } catch (cause) {
      setActionError(errorMessage(cause))
    } finally {
      setRunningKey(null)
    }
  }

  const handleDelete = async (slug: string, routine: ProjectRoutine) => {
    setActionError(null)
    try {
      await deleteProjectRoutine(slug, routine.id)
      await loadAll()
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  if (!loaded) {
    return (
      <div className={styles.page} aria-busy="true">
        <p className={styles.note}>{t('projects.routines.loading')}</p>
      </div>
    )
  }

  const totalCount = groups.reduce((acc, g) => acc + g.routines.length, 0)
  const title =
    projects.length === 0
      ? t('projects.routines.heroNoProjects')
      : totalCount === 0
        ? t('projects.routines.heroNothingScheduled')
        : t('projects.routines.heroCount', {
            count: totalCount,
            label: locale === 'en' ? countWord(totalCount) : totalCount,
          })
  const meta =
    projects.length === 0
      ? t('projects.routines.heroMetaNoProjects')
      : t('projects.v2.routines.globalMeta')

  return (
    <div className={styles.page} data-routines-page-v2="true">
      <div className={styles.column}>
        <PageHero art={yawnUrl} crop={YAWN_CROP} title={title} meta={meta}>
          <Button
            type="button"
            variant="primary"
            disabled={projects.length === 0}
            data-routines-v2-new="true"
            onClick={() => {
              setEditing(null)
              setDialogOpen(true)
            }}
          >
            {t('projects.routines.newButton')}
          </Button>
        </PageHero>

        {actionError ? (
          <p className={styles.error} role="alert">
            {actionError}
          </p>
        ) : null}

        {groups.map((group) => {
          const projectKey = projectRecordKey(group.project)
          const hostLabel = remoteHostDisplayLabel(
            group.project.hostId,
            group.project.hostName,
          )
          const groupTitle = hostLabel
            ? `${group.project.name} · ${hostLabel}`
            : group.project.name
          return (
            <section
              key={projectKey}
              className={styles.group}
              aria-label={groupTitle}
              data-routines-v2-group={projectKey}
            >
              <h2 className={styles.groupHead}>
                {onOpenProjectV2 ? (
                  <button
                    type="button"
                    className="p-0 border-0 bg-transparent text-inherit font-inherit cursor-default hover:underline"
                    onClick={() => onOpenProjectV2(projectKey)}
                  >
                    {groupTitle}
                  </button>
                ) : (
                  <span>{groupTitle}</span>
                )}
              </h2>
              {group.error ? (
                <p className={styles.error} role="alert">
                  {group.error}
                </p>
              ) : group.routines.length === 0 ? (
                <p className={styles.note}>
                  {t('projects.routines.emptyGroup')}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {group.routines.map((routine) => (
                    <ProjectRoutineCard
                      key={routine.id}
                      projectSlug={projectKey}
                      routine={routine}
                      hasRepos={group.project.repos.length > 0}
                      running={runningKey === `${projectKey}:${routine.id}`}
                      onToggle={(next) =>
                        void handleToggle(projectKey, routine, next)
                      }
                      onRunNow={() => void handleRunNow(projectKey, routine)}
                      onEdit={() => {
                        setEditing({ projectSlug: projectKey, routine })
                        setDialogOpen(true)
                      }}
                      onDelete={() => void handleDelete(projectKey, routine)}
                    />
                  ))}
                </div>
              )}
            </section>
          )
        })}
      </div>

      <ProjectRoutineDialog
        open={dialogOpen}
        projects={projects}
        editing={editing}
        onOpenChange={(next) => {
          setDialogOpen(next)
          if (!next) setEditing(null)
        }}
        onSaved={() => void loadAll()}
      />
    </div>
  )
}
