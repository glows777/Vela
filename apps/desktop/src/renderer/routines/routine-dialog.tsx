import { useEffect, useRef, useState } from 'react'
import type {
  Project,
  Routine,
  RoutineSchedule,
  Weekday,
} from '../../shared/bridge.ts'
import { localRoutineInstant } from '../../shared/routine-time.ts'
import { projectName } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import { styles } from './routine-dialog-styles.ts'
import {
  defaultRoutineDateTime,
  formatRoutineTargetLabel,
  formatWeekdayLabel,
  oneOffRoutineError,
} from './routine-form.ts'

const WEEKDAYS: readonly Weekday[] = [
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
]

/** A place a routine can answer in: a project's chat, or one of its topics. */
type Place = {
  key: string
  label: string
  project: Project
  target: { chatId: string; rootId?: string }
}

/** One dialog for New routine and Edit, because both ask the same questions. */
export function RoutineDialog({
  open,
  targets,
  timezones,
  editing,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  /** Projects a new routine can point at; Edit keeps the routine's own target. */
  targets: Project[]
  timezones: ReadonlyMap<string, string>
  editing?: { project: Project; routine: Routine }
  onOpenChange: (open: boolean) => void
  onSaved: (projectId: string) => void
}) {
  const { t } = useI18n()
  const [message, setMessage] = useState('')
  const [mode, setMode] = useState<'once' | 'repeat'>('once')
  const [date, setDate] = useState('')
  const [onceTime, setOnceTime] = useState('')
  const [repeatTime, setRepeatTime] = useState('09:00')
  const [days, setDays] = useState<Weekday[]>([])
  const [places, setPlaces] = useState<Place[]>()
  const [where, setWhere] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [, refreshTime] = useState(0)
  const scheduleEditedRef = useRef(false)
  const time = mode === 'once' ? onceTime : repeatTime
  const setTime = mode === 'once' ? setOnceTime : setRepeatTime
  const targetProject = places?.find((place) => place.key === where)?.project
  const timezone =
    editing?.routine.timezone ??
    timezones.get(targetProject?.id ?? targets[0]?.id ?? '') ??
    Intl.DateTimeFormat().resolvedOptions().timeZone

  useEffect(() => {
    if (!open) return
    const routine = editing?.routine
    const schedule = routine?.schedule
    const once = schedule === undefined || 'at' in schedule
    const next = defaultRoutineDateTime(
      routine?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    )
    setMessage(routine?.message ?? '')
    setMode(once ? 'once' : 'repeat')
    // A stored one-off `at` is the UTC instant the host resolved; `scheduleText` is the
    // wall clock it shows in its own timezone, which is what these fields hold.
    setDate(
      once ? (routine?.scheduleText.slice(0, 10) ?? next.date) : next.date,
    )
    setOnceTime(
      once ? (routine?.scheduleText.slice(11, 16) ?? next.time) : next.time,
    )
    setRepeatTime(schedule && !('at' in schedule) ? schedule.time : '09:00')
    setDays(schedule && !('at' in schedule) ? (schedule.days ?? []) : [])
    setPlaces(undefined)
    setWhere('')
    setPending(false)
    setError('')
    scheduleEditedRef.current = false
  }, [open, editing])

  useEffect(() => {
    if (!open || editing || scheduleEditedRef.current) return
    const next = defaultRoutineDateTime(timezone)
    setDate(next.date)
    setOnceTime(next.time)
  }, [open, editing, timezone])

  useEffect(() => {
    if (!open || mode !== 'once' || !date || !onceTime) return
    let at: number
    try {
      at = Date.parse(localRoutineInstant(`${date}T${onceTime}`, timezone))
    } catch {
      return
    }
    if (at <= Date.now()) return
    let timeout: number
    const expire = () => {
      const remaining = at - Date.now()
      if (remaining <= 0) refreshTime((value) => value + 1)
      else
        timeout = window.setTimeout(expire, Math.min(remaining, 2_147_483_647))
    }
    expire()
    return () => window.clearTimeout(timeout)
  }, [open, mode, date, onceTime, timezone])

  // Where a new routine answers: each project's default target plus active sessions/topics.
  useEffect(() => {
    if (!open || editing) return
    let live = true
    void (async () => {
      try {
        const found = await Promise.all(
          targets.map(async (project) => {
            const name = projectName(project)
            const sessions = await vela.sessions(project.channel, project.id)
            const basePlace: Place = {
              key: `${project.id}:`,
              label:
                project.channel === 'lark'
                  ? t('projects.routines.placeLarkGroup', { name })
                  : t('projects.routines.placeLocalDefault', { name }),
              project,
              target: { chatId: project.id },
            }
            const children = sessions.flatMap((session): Place[] => {
              if (session.isHub || session.archived) return []
              if (project.channel === 'lark') {
                return session.topic
                  ? [
                      {
                        key: `${project.id}:${session.topic.rootId}`,
                        label: t('projects.routines.placeLarkTopic', {
                          name,
                          task: session.task,
                        }),
                        project,
                        target: {
                          chatId: project.id,
                          rootId: session.topic.rootId,
                        },
                      },
                    ]
                  : []
              }
              return [
                {
                  key: `${project.id}:${session.sessionId}`,
                  label: t('projects.routines.placeLocalSession', {
                    name,
                    task:
                      session.task || t('projects.routines.placeNewSession'),
                  }),
                  project,
                  target: {
                    chatId: project.id,
                    rootId: session.sessionId,
                  },
                },
              ]
            })
            return [basePlace, ...children]
          }),
        )
        if (!live) return
        const all = found.flat()
        setPlaces(all)
        setWhere((prev) =>
          prev && all.some((place) => place.key === prev)
            ? prev
            : (all[0]?.key ?? ''),
        )
      } catch (cause) {
        if (live) {
          setPlaces([])
          setError(errorMessage(cause))
        }
      }
    })()
    return () => {
      live = false
    }
  }, [open, editing, targets, t])

  const scheduleError =
    mode === 'once'
      ? oneOffRoutineError(date, time, timezone, undefined, t)
      : ''
  const ready =
    message.trim() !== '' &&
    !scheduleError &&
    (mode === 'once' ? date !== '' && time !== '' : time !== '') &&
    (editing !== undefined || (where !== '' && (places?.length ?? 0) > 0))

  const save = async () => {
    if (!ready || pending) return
    if (mode === 'once') {
      const validation = oneOffRoutineError(date, time, timezone, undefined, t)
      if (validation) {
        refreshTime((value) => value + 1)
        return
      }
    }
    const sorted = [...days].sort(
      (one, other) => WEEKDAYS.indexOf(one) - WEEKDAYS.indexOf(other),
    )
    const schedule: RoutineSchedule =
      mode === 'once'
        ? { at: `${date}T${time}` }
        : { time, ...(sorted.length ? { days: sorted } : {}) }
    setPending(true)
    setError('')
    try {
      if (editing) {
        const updated = await vela.editRoutine(
          editing.project.channel,
          editing.project.id,
          editing.routine.id,
          { message: message.trim(), schedule },
        )
        onSaved(editing.project.id)
        if (!updated) {
          // The host keeps no routine under that id, so say the change did not land.
          setError(t('projects.routines.errorMissing'))
          return
        }
        onOpenChange(false)
        return
      }
      const place = places?.find((item) => item.key === where)
      if (!place) return
      await vela.createRoutine(place.project.channel, place.target, {
        message: message.trim(),
        schedule,
      })
      onOpenChange(false)
      onSaved(place.project.id)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  const toggleDay = (day: Weekday) =>
    setDays((current) =>
      current.includes(day)
        ? current.filter((item) => item !== day)
        : [...current, day],
    )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={
          editing
            ? t('projects.routines.editTitle')
            : t('projects.routines.newTitle')
        }
        description={t('projects.routines.dialogDesc')}
      >
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <div className={styles.field}>
            <label className={styles.label} htmlFor="routine-message">
              {t('projects.routines.messageLabel')}
            </label>
            <textarea
              id="routine-message"
              className={styles.input}
              rows={3}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if (
                  (event.metaKey || event.ctrlKey) &&
                  event.key === 'Enter' &&
                  ready
                ) {
                  event.preventDefault()
                  void save()
                }
              }}
              placeholder={t('projects.routines.messagePlaceholder')}
            />
          </div>
          <fieldset className={styles.when}>
            <legend className={styles.label}>
              {t('projects.routines.whenLabel')}
            </legend>
            <div className={styles.modes}>
              {(['once', 'repeat'] as const).map((choice) => (
                <Button
                  key={choice}
                  type="button"
                  size="sm"
                  variant={mode === choice ? 'secondary' : 'ghost'}
                  aria-pressed={mode === choice}
                  onClick={() => setMode(choice)}
                >
                  {choice === 'once'
                    ? t('projects.routines.modeOnce')
                    : t('projects.routines.modeRepeat')}
                </Button>
              ))}
            </div>
            {mode === 'once' ? (
              <div className={styles.row}>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="routine-date">
                    {t('projects.routines.dateLabel')}
                  </label>
                  <input
                    id="routine-date"
                    className={styles.input}
                    type="date"
                    value={date}
                    aria-invalid={Boolean(scheduleError)}
                    aria-describedby={
                      scheduleError ? 'routine-schedule-error' : undefined
                    }
                    onChange={(event) => {
                      scheduleEditedRef.current = true
                      setDate(event.target.value)
                    }}
                  />
                </div>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="routine-time">
                    {t('projects.routines.timeLabel')}
                  </label>
                  <input
                    id="routine-time"
                    className={styles.input}
                    type="time"
                    value={time}
                    aria-invalid={Boolean(scheduleError)}
                    aria-describedby={
                      scheduleError ? 'routine-schedule-error' : undefined
                    }
                    onChange={(event) => {
                      scheduleEditedRef.current = true
                      setTime(event.target.value)
                    }}
                  />
                </div>
              </div>
            ) : (
              <>
                <fieldset className={styles.days}>
                  <legend className={styles.label}>
                    {t('projects.routines.daysLabel')}
                  </legend>
                  <button
                    type="button"
                    className={styles.day}
                    aria-pressed={days.length === 0}
                    onClick={() => setDays([])}
                  >
                    {t('projects.routines.everyDay')}
                  </button>
                  <button
                    type="button"
                    className={styles.day}
                    aria-pressed={
                      days.length === 5 &&
                      (['mon', 'tue', 'wed', 'thu', 'fri'] as const).every(
                        (d) => days.includes(d),
                      )
                    }
                    onClick={() => setDays(['mon', 'tue', 'wed', 'thu', 'fri'])}
                  >
                    {t('projects.routines.weekdays')}
                  </button>
                  {WEEKDAYS.map((day) => (
                    <button
                      key={day}
                      type="button"
                      className={styles.day}
                      aria-pressed={days.includes(day)}
                      onClick={() => toggleDay(day)}
                    >
                      {formatWeekdayLabel(day, t)}
                    </button>
                  ))}
                </fieldset>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="routine-time">
                    {t('projects.routines.timeLabel')}
                  </label>
                  <input
                    id="routine-time"
                    className={styles.input}
                    type="time"
                    value={time}
                    onChange={(event) => setTime(event.target.value)}
                  />
                </div>
                <p className={styles.note}>{t('projects.routines.daysHint')}</p>
              </>
            )}
            <Collapsible open={Boolean(scheduleError)} animateOnMount>
              {scheduleError ? (
                <p
                  id="routine-schedule-error"
                  className={styles.error}
                  role="alert"
                >
                  {scheduleError}
                </p>
              ) : null}
            </Collapsible>
            <p className={styles.note}>
              {t('projects.routines.timesIn', { timezone })}
            </p>
          </fieldset>
          {editing ? (
            <div className={styles.field}>
              <span className={styles.label}>
                {t('projects.routines.whereLabel')}
              </span>
              <p className={styles.value}>
                {formatRoutineTargetLabel(editing.routine.target, t)}
              </p>
              <p className={styles.note}>
                {t('projects.routines.whereEditNote')}
              </p>
            </div>
          ) : (
            <div className={styles.field}>
              <label className={styles.label} htmlFor="routine-where">
                {t('projects.routines.whereLabel')}
              </label>
              {places === undefined ? (
                <p className={styles.note}>
                  {t('projects.routines.whereLoading')}
                </p>
              ) : places.length === 0 ? (
                <p className={styles.note}>
                  {targets.length === 0
                    ? t('projects.routines.whereNoProjects')
                    : t('projects.routines.whereNoPlaces')}
                </p>
              ) : (
                <Select
                  id="routine-where"
                  label={t('projects.routines.whereLabel')}
                  value={where}
                  onChange={setWhere}
                  options={places.map(({ key, label }) => ({
                    value: key,
                    label,
                  }))}
                />
              )}
              <p className={styles.note}>{t('projects.routines.whereNote')}</p>
            </div>
          )}
          <Collapsible open={Boolean(error)} animateOnMount>
            {error ? (
              <p className={styles.error} role="alert">
                {error}
              </p>
            ) : null}
          </Collapsible>
          <footer className={styles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="ghost">
                {t('common.action.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" loading={pending} disabled={!ready}>
              {editing
                ? t('common.action.save')
                : t('projects.routines.createButton')}
            </Button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  )
}
