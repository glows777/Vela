import { Clock, Pencil, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import yawnUrl from '../../assets/vela-yawn.webp'
import type { Project, Routine } from '../../shared/bridge.ts'
import { PageHero } from '../components/page-hero.tsx'
import { countWord, projectName } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { errorMessage, type Snapshot } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { showUndo } from '../ui/undo-bar.tsx'
import { vela } from '../vela.ts'
import { ProjectsV2RoutinesPage } from './projects-v2-routines-page.tsx'
import { RoutineDialog } from './routine-dialog.tsx'
import {
  formatRoutineSchedule,
  formatRoutineTargetLabel,
} from './routine-form.ts'
import { styles } from './routines-page-styles.ts'

/** Vela mid-yawn: nothing on the clock. */
const YAWN_CROP = { x: 0.14, y: 0.17, width: 0.72, height: 0.42 }

/** One project's routines, or why the page cannot show them. */
type Group = {
  project: Project
  timezone?: string
  routines?: Routine[]
  error?: string
  actionError?: string
}

async function loadGroup(project: Project): Promise<Group> {
  try {
    const { timezone, routines } = await vela.listRoutines(
      project.channel,
      project.id,
    )
    return { project, timezone, routines }
  } catch (cause) {
    return { project, error: errorMessage(cause) }
  }
}

/** Every routine Vela will run, wired to `ProjectRuntime` (v2) or legacy daemon. */
export function RoutinesPage({
  snapshot,
  projectsV2Enabled = false,
  onOpenProjectV2,
}: {
  snapshot: Snapshot
  projectsV2Enabled?: boolean
  onOpenProjectV2?: (slug: string) => void
}) {
  if (projectsV2Enabled) {
    return <ProjectsV2RoutinesPage onOpenProjectV2={onOpenProjectV2} />
  }
  return <LegacyRoutinesPage snapshot={snapshot} />
}

function LegacyRoutinesPage({ snapshot }: { snapshot: Snapshot }) {
  const { locale, t } = useI18n()
  const projects = useMemo(() => snapshot.projects, [snapshot.projects])
  const [groups, setGroups] = useState<Group[]>([])
  const [loaded, setLoaded] = useState(false)
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<{
    project: Project
    routine: Routine
  }>()
  const genRef = useRef(new Map<string, number>())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const bumpGen = useCallback((projectId: string): number => {
    const next = (genRef.current.get(projectId) ?? 0) + 1
    genRef.current.set(projectId, next)
    return next
  }, [])

  const refresh = useCallback(
    async (projectIds: string[]) => {
      const targets = projects.filter((project) =>
        projectIds.includes(project.id),
      )
      if (targets.length === 0) return
      const gens = new Map(
        targets.map((project) => [project.id, bumpGen(project.id)]),
      )
      const loadedGroups = await Promise.all(targets.map(loadGroup))
      if (!mountedRef.current) return
      const freshById = new Map<string, Group>()
      for (const item of loadedGroups) {
        if (genRef.current.get(item.project.id) === gens.get(item.project.id)) {
          freshById.set(item.project.id, item)
        }
      }
      if (freshById.size === 0) return
      setGroups((current) => {
        const currentById = new Map(
          current.map((group) => [group.project.id, group]),
        )
        const merged: Group[] = []
        for (const project of projects) {
          const item = freshById.get(project.id) ?? currentById.get(project.id)
          if (item) merged.push(item)
        }
        return merged
      })
    },
    [bumpGen, projects],
  )

  useEffect(() => {
    let active = true
    const gens = new Map(
      projects.map((project) => [project.id, bumpGen(project.id)]),
    )
    void Promise.all(projects.map(loadGroup)).then((next) => {
      if (!active || !mountedRef.current) return
      const nextById = new Map(next.map((item) => [item.project.id, item]))
      setGroups((current) => {
        const currentById = new Map(
          current.map((group) => [group.project.id, group]),
        )
        const merged: Group[] = []
        for (const project of projects) {
          const initialItem = nextById.get(project.id)
          if (
            initialItem &&
            genRef.current.get(project.id) === gens.get(project.id)
          ) {
            merged.push(initialItem)
          } else {
            const newer = currentById.get(project.id)
            if (newer) merged.push(newer)
          }
        }
        return merged
      })
      setLoaded(true)
    })
    return () => {
      active = false
    }
  }, [bumpGen, projects])

  useEffect(() => {
    const off = vela.onEvent((event) => {
      if (!mountedRef.current || projects.length === 0) return
      if (event.type === 'local' && event.value.type === 'run_finished') {
        const targetId = event.value.projectId
        const ids =
          targetId && projects.some((p) => p.id === targetId)
            ? [targetId]
            : projects.filter((p) => p.channel === 'local').map((p) => p.id)
        if (ids.length > 0) void refresh(ids)
        return
      }
      if (
        event.type === 'session' &&
        event.channel !== 'local' &&
        event.value.run?.type === 'finished'
      ) {
        const chatId = event.value.session.chatId
        const ids =
          chatId && projects.some((p) => p.id === chatId)
            ? [chatId]
            : projects.filter((p) => p.channel === 'lark').map((p) => p.id)
        if (ids.length > 0) void refresh(ids)
        return
      }
      if (
        event.type === 'channel' &&
        event.value.type === 'channel_status' &&
        event.value.connected
      ) {
        const ids = projects
          .filter((p) => p.channel === event.channel)
          .map((p) => p.id)
        if (ids.length > 0) void refresh(ids)
      }
    })
    return () => {
      off()
    }
  }, [projects, refresh])

  const remove = async (group: Group, routine: Routine) => {
    bumpGen(group.project.id)
    setGroups((current) =>
      current.map((item) =>
        item.project.id === group.project.id
          ? {
              ...item,
              actionError: undefined,
              routines: item.routines?.filter((r) => r.id !== routine.id),
            }
          : item,
      ),
    )
    try {
      await vela.cancelRoutine(
        group.project.channel,
        group.project.id,
        routine.id,
      )
      showUndo({
        message: t('projects.routines.deletedUndo', {
          message: routine.message,
        }),
        onUndo: async () => {
          const schedule =
            'at' in routine.schedule
              ? { at: routine.scheduleText.slice(0, 16).replace(' ', 'T') }
              : routine.schedule
          await vela.createRoutine(
            group.project.channel,
            {
              chatId: group.project.id,
              ...(routine.rootId ? { rootId: routine.rootId } : {}),
            },
            { message: routine.message, schedule },
          )
          await refresh([group.project.id])
        },
      })
    } catch (cause) {
      const actionError = errorMessage(cause)
      setGroups((current) =>
        current.map((item) =>
          item.project.id === group.project.id
            ? { ...item, actionError }
            : item,
        ),
      )
      await refresh([group.project.id])
      return
    }
    await refresh([group.project.id])
  }

  const targets = useMemo(
    () => groups.filter((group) => !group.error).map((group) => group.project),
    [groups],
  )
  const timezones = useMemo(
    () =>
      new Map(
        groups.flatMap((group) =>
          group.timezone ? [[group.project.id, group.timezone]] : [],
        ),
      ),
    [groups],
  )

  if (!loaded || !snapshot.ready) {
    return (
      <div className={styles.page} aria-busy="true">
        <p className={styles.note}>{t('projects.routines.loading')}</p>
      </div>
    )
  }

  const scheduled = groups.flatMap((group) => group.routines ?? [])
  const next = scheduled
    .filter((routine) => routine.nextRun)
    .sort((a, b) => (a.nextRun ?? '').localeCompare(b.nextRun ?? ''))[0]
  const title =
    groups.length === 0
      ? t('projects.routines.heroNoProjects')
      : scheduled.length === 0
        ? t('projects.routines.heroNothingScheduled')
        : t('projects.routines.heroCount', {
            count: scheduled.length,
            label:
              locale === 'en' ? countWord(scheduled.length) : scheduled.length,
          })
  const meta =
    groups.length === 0
      ? t('projects.routines.heroMetaNoProjects')
      : next
        ? t('projects.routines.heroMetaNext', {
            message: next.message,
            nextRun: next.nextRun ?? '',
          })
        : t('projects.routines.heroMetaDefault')

  return (
    <div className={styles.page}>
      <div className={styles.column}>
        <PageHero art={yawnUrl} crop={YAWN_CROP} title={title} meta={meta}>
          <Button
            type="button"
            variant="primary"
            disabled={targets.length === 0}
            onClick={() => setCreating(true)}
          >
            {t('projects.routines.newButton')}
          </Button>
        </PageHero>
        {groups.map((group) => (
          <section
            key={group.project.id}
            className={styles.group}
            aria-label={projectName(group.project)}
          >
            <h2 className={styles.groupHead}>
              <span>{projectName(group.project)}</span>
              <span className={styles.tag}>
                {group.project.channel === 'lark'
                  ? t('projects.tag.lark')
                  : t('projects.tag.local')}
              </span>
              {group.timezone ? (
                <span className={styles.zone}>
                  {t('projects.routines.timesInTag', {
                    timezone: group.timezone,
                  })}
                </span>
              ) : null}
            </h2>
            {group.actionError ? (
              <p className={styles.error} role="alert">
                {group.actionError}
              </p>
            ) : null}
            {group.error ? (
              <p className={styles.error} role="alert">
                {group.error}
              </p>
            ) : group.routines?.length ? (
              <ul className={styles.list}>
                {group.routines.map((routine) => (
                  <li key={routine.id} className={styles.row}>
                    <span className={styles.clock} aria-hidden="true">
                      <Clock size={14} />
                    </span>
                    <div className={styles.what}>
                      <p className={styles.message}>{routine.message}</p>
                      <p className={styles.meta}>
                        <span>{formatRoutineSchedule(routine, t)}</span>
                        <span aria-hidden="true"> · </span>
                        <span>
                          {t('projects.routines.nextLabel', {
                            nextRun:
                              routine.nextRun ??
                              t('projects.routines.noFutureOccurrence'),
                          })}
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>
                          {t('projects.routines.setBy', {
                            target: formatRoutineTargetLabel(routine.target, t),
                            creator: routine.creator.name,
                          })}
                        </span>
                      </p>
                    </div>
                    <div className={styles.rowActions}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('projects.routines.editAria', {
                          message: routine.message,
                        })}
                        title={t('common.action.edit')}
                        onClick={() =>
                          setEditing({ project: group.project, routine })
                        }
                      >
                        <Pencil size={14} aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('projects.routines.deleteAria', {
                          message: routine.message,
                        })}
                        title={t('common.action.delete')}
                        onClick={() => void remove(group, routine)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.note}>{t('projects.routines.emptyGroup')}</p>
            )}
          </section>
        ))}
      </div>
      <RoutineDialog
        open={creating || editing !== undefined}
        targets={targets}
        timezones={timezones}
        editing={editing}
        onOpenChange={(open) => {
          if (!open) {
            setCreating(false)
            setEditing(undefined)
          }
        }}
        onSaved={(projectId) => void refresh([projectId])}
      />
    </div>
  )
}
