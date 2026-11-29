import { Clock, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Project, Routine } from '../../shared/bridge.ts'
import { projectName, projectTag } from '../format.ts'
import { errorMessage, type Snapshot } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { vela } from '../vela.ts'
import { RoutineDialog } from './routine-dialog.tsx'
import styles from './routines-page.module.css'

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

/** Every routine Vela will send, grouped by the project it answers in. */
export function RoutinesPage({ snapshot }: { snapshot: Snapshot }) {
  const projects = useMemo(() => snapshot.projects, [snapshot.projects])
  const [groups, setGroups] = useState<Group[]>([])
  const [loaded, setLoaded] = useState(false)
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<{
    project: Project
    routine: Routine
  }>()

  const [deleting, setDeleting] = useState<{
    group: Group
    routine: Routine
    trigger: HTMLButtonElement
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
    const clear = () =>
      setGroups((current) =>
        current.map((item) =>
          item.project.id === group.project.id
            ? { ...item, actionError: undefined }
            : item,
        ),
      )
    clear()
    try {
      await vela.cancelRoutine(
        group.project.channel,
        group.project.id,
        routine.id,
      )
    } catch (cause) {
      const actionError = errorMessage(cause)
      setGroups((current) =>
        current.map((item) =>
          item.project.id === group.project.id
            ? { ...item, actionError }
            : item,
        ),
      )
      return
    }
    await refresh([group.project.id])
  }

  const targets = useMemo(
    () => groups.filter((group) => !group.error).map((group) => group.project),
    [groups],
  )

  if (!loaded || !snapshot.ready) {
    return <div className={styles.page} aria-busy="true" />
  }

  return (
    <div className={styles.page}>
      <div className={styles.column}>
        <div className={styles.bar}>
          <p className={styles.lead}>
            A routine is a message Vela sends itself at a set time. It answers
            it like any other message.
          </p>
          <Button
            type="button"
            disabled={targets.length === 0}
            onClick={() => setCreating(true)}
          >
            New routine
          </Button>
        </div>
        {groups.length === 0 ? (
          <p className={styles.note}>
            Create or connect a project to give Vela a routine.
          </p>
        ) : null}
        {groups.map((group) => (
          <section
            key={group.project.id}
            className={styles.group}
            aria-label={projectName(group.project)}
          >
            <h2 className={styles.groupHead}>
              <span>{projectName(group.project)}</span>
              <span className={styles.tag}>{projectTag(group.project)}</span>
              {group.timezone ? (
                <span className={styles.zone}>times in {group.timezone}</span>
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
                    <Clock
                      className={styles.clock}
                      size={16}
                      aria-hidden="true"
                    />
                    <div className={styles.what}>
                      <p className={styles.message}>{routine.message}</p>
                      <p className={styles.meta}>
                        {routine.target} · set by {routine.creator.name}
                      </p>
                    </div>
                    <div className={styles.when}>
                      <p className={styles.schedule}>{routine.scheduleText}</p>
                      <p className={styles.meta}>
                        Next: {routine.nextRun ?? 'no future occurrence'}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      aria-label={`Edit routine: ${routine.message}`}
                      onClick={() =>
                        setEditing({ project: group.project, routine })
                      }
                    >
                      Edit
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Delete routine: ${routine.message}`}
                      onClick={(event) =>
                        setDeleting({
                          group,
                          routine,
                          trigger: event.currentTarget,
                        })
                      }
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.note}>No routines yet.</p>
            )}
          </section>
        ))}
      </div>
      {deleting ? (
        <ConfirmDialog
          title="Delete routine"
          description={`“${deleting.routine.message}” will no longer run.`}
          trigger={deleting.trigger}
          onCancel={() => setDeleting(undefined)}
          onConfirm={() => {
            setDeleting(undefined)
            void remove(deleting.group, deleting.routine)
          }}
        />
      ) : null}
      <RoutineDialog
        open={creating || editing !== undefined}
        targets={targets}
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
