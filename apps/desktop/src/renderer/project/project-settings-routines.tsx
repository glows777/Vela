import { Clock, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Project, Routine } from '../../shared/bridge.ts'
import { projectName } from '../format.ts'
import { RoutineDialog } from '../routines/routine-dialog.tsx'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { showUndo } from '../ui/undo-bar.tsx'
import { vela } from '../vela.ts'
import { styles } from './project-settings-styles.ts'

const EMPTY_TARGETS: Project[] = []

export function ProjectSettingsRoutines({
  project,
  addTriggerSeq,
}: {
  project: Project
  addTriggerSeq: number
}) {
  const [timezone, setTimezone] = useState('')
  const timezones = useMemo(
    () => new Map(timezone ? [[project.id, timezone]] : []),
    [project.id, timezone],
  )
  const [routines, setRoutines] = useState<Routine[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogTarget, setDialogTarget] = useState<{
    targets: Project[]
    editing?: { project: Project; routine: Routine }
  }>()
  const reqSeqRef = useRef(0)
  const projectRef = useRef(project)
  const lastAddSeqRef = useRef(addTriggerSeq)
  projectRef.current = project

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError('')
    try {
      const res = await vela.listRoutines(project.channel, project.id)
      if (reqSeqRef.current !== seq) return
      setTimezone(res.timezone)
      setRoutines(res.routines)
    } catch (cause) {
      if (reqSeqRef.current !== seq) return
      setError(errorMessage(cause))
    } finally {
      if (reqSeqRef.current === seq) setLoading(false)
    }
  }, [project.channel, project.id])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (addTriggerSeq > 0 && addTriggerSeq !== lastAddSeqRef.current) {
      lastAddSeqRef.current = addTriggerSeq
      setDialogTarget({ targets: [projectRef.current] })
      setDialogOpen(true)
    }
  }, [addTriggerSeq])

  const removeRoutine = async (routine: Routine) => {
    setError('')
    const prev = routines
    setRoutines((cur) => cur.filter((r) => r.id !== routine.id))
    try {
      await vela.cancelRoutine(project.channel, project.id, routine.id)
      showUndo({
        message: `Deleted routine “${routine.message}”.`,
        onUndo: async () => {
          const schedule =
            'at' in routine.schedule
              ? { at: routine.scheduleText.slice(0, 16).replace(' ', 'T') }
              : routine.schedule
          await vela.createRoutine(
            project.channel,
            {
              chatId: project.id,
              ...(routine.rootId ? { rootId: routine.rootId } : {}),
            },
            { message: routine.message, schedule },
          )
          await refresh()
        },
      })
      await refresh()
    } catch (cause) {
      setRoutines(prev)
      setError(errorMessage(cause))
    }
  }

  return (
    <div className={styles.tabBody}>
      {error ? (
        <p className={styles.errorBanner} role="alert">
          {error}
        </p>
      ) : null}

      <div>
        <div className={styles.groupLabel}>
          Scheduled prompts in {projectName(project)}
          {timezone ? ` · ${timezone}` : ''}
        </div>
        <div className={styles.card}>
          {loading && routines.length === 0 ? (
            <p className={styles.emptyCopy}>Loading routines…</p>
          ) : routines.length === 0 ? (
            <p className={styles.emptyCopy}>
              No routines scheduled for this project yet.
            </p>
          ) : (
            routines.map((routine) => (
              <div key={routine.id} className={styles.row}>
                <div className={styles.rowControl}>
                  <Clock size={14} aria-hidden="true" />
                  <div className={styles.rowText}>
                    <span className={styles.rowTitle}>{routine.message}</span>
                    <span className={styles.rowSub}>
                      {routine.scheduleText} ·{' '}
                      {routine.nextRun
                        ? `Next: ${routine.nextRun}`
                        : 'no future occurrence'}
                    </span>
                  </div>
                </div>
                <div className={styles.rowControl}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setDialogTarget({
                        targets: [project],
                        editing: { project, routine },
                      })
                      setDialogOpen(true)
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Delete routine: ${routine.message}`}
                    onClick={() => void removeRoutine(routine)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      <RoutineDialog
        open={dialogOpen}
        targets={dialogTarget?.targets ?? EMPTY_TARGETS}
        timezones={timezones}
        editing={dialogTarget?.editing}
        onOpenChange={(next) => {
          setDialogOpen(next)
          if (!next) setDialogTarget(undefined)
        }}
        onSaved={() => {
          setDialogOpen(false)
          setDialogTarget(undefined)
          void refresh()
        }}
      />
    </div>
  )
}
