/**
 * Shared create/edit Routine dialog for Vela Projects (`Cron` or `GitHub Webhook`),
 * reused by both `Overview › Routines` and Global `Routines`.
 */

import { useEffect, useRef, useState } from 'react'
import type {
  ProjectEngineId,
  ProjectEngineTarget,
  ProjectRecord,
  ProjectRoutine,
  ProjectRoutineTarget,
  ProjectRoutineTrigger,
} from '../../shared/projects.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { Field, Input } from '../components/field.tsx'
import { useI18n } from '../i18n.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import {
  ProjectFormDialogFooter,
  useProjectDialogAsync,
} from './project-dialog-footer.tsx'
import { upsertProjectRoutine } from './projects-resources-actions.ts'
import {
  projectRecordKey,
  shallowEqual,
  useProjectsSelector,
} from './projects-store.ts'
import { remoteHostDisplayLabel } from './remote-hosts-store.ts'

const ENGINES: readonly ProjectEngineId[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
]

const CRON_PRESETS = [
  { key: 'projects.routines.cronPresetDaily', expr: '0 9 * * *' },
  { key: 'projects.routines.cronPresetWeekdays', expr: '0 9 * * 1-5' },
  { key: 'projects.routines.cronPresetHourly', expr: '0 * * * *' },
  { key: 'projects.routines.cronPresetWeekly', expr: '0 22 * * 0' },
] as const

export function resolveSubmittedRoutineEngine(
  selectedEngine: string,
  initialEngineTarget?: ProjectEngineTarget,
): ProjectEngineTarget | undefined {
  if (selectedEngine === '__default__') return undefined
  if (initialEngineTarget && initialEngineTarget.engine === selectedEngine) {
    return {
      ...initialEngineTarget,
      engine: selectedEngine as ProjectEngineId,
    }
  }
  return { engine: selectedEngine as ProjectEngineId }
}

function resolveInitialRoutineTarget(
  routineTarget: ProjectRoutineTarget | undefined,
  hasRepos: boolean,
): ProjectRoutineTarget {
  if (!hasRepos) return 'main'
  return routineTarget ?? 'thread'
}

export function ProjectRoutineDialog({
  open,
  project,
  projectSlug,
  projects,
  editing,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  /** Fixed project record when opened from `Overview › Routines`. */
  project?: ProjectRecord
  /** Fixed project slug when opened from `Overview › Routines`; omit to choose from `projects`. */
  projectSlug?: string
  projects?: readonly ProjectRecord[]
  editing?: { projectSlug: string; routine: ProjectRoutine } | null
  onOpenChange: (open: boolean) => void
  onSaved: (slug: string, routine: ProjectRoutine) => void
}) {
  const { t } = useI18n()
  const storeProjects = useProjectsSelector(
    (snap) => snap.projects,
    shallowEqual,
  )
  const [selectedSlug, setSelectedSlug] = useState(
    (project ? projectRecordKey(project) : undefined) ??
      projectSlug ??
      (projects?.[0] ? projectRecordKey(projects[0]) : ''),
  )
  const [name, setName] = useState('')
  const [triggerKind, setTriggerKind] = useState<'cron' | 'webhook'>('cron')
  const [cronExpr, setCronExpr] = useState('0 9 * * *')
  const [cronTz, setCronTz] = useState('')
  const [webhookEvent, setWebhookEvent] = useState('pull_request')
  const [webhookRepo, setWebhookRepo] = useState('')
  const [webhookFilter, setWebhookFilter] = useState('')
  const [prompt, setPrompt] = useState('')
  const [engine, setEngine] = useState<string>('__default__')
  const [initialEngineTarget, setInitialEngineTarget] = useState<
    ProjectEngineTarget | undefined
  >(undefined)
  const [routineTarget, setRoutineTarget] =
    useState<ProjectRoutineTarget>('thread')
  const [targetTouched, setTargetTouched] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const action = useProjectDialogAsync()
  const initializedKeyRef = useRef<string | null>(null)
  const latestPropsRef = useRef({
    editing,
    project,
    projectSlug,
    projects,
    storeProjects,
  })
  latestPropsRef.current = {
    editing,
    project,
    projectSlug,
    projects,
    storeProjects,
  }
  const editingSlug = editing?.projectSlug ?? ''
  const editingId = editing?.routine.id ?? ''
  const resolvedFixedSlug =
    (project ? projectRecordKey(project) : undefined) ?? projectSlug ?? ''
  const sessionKey = open
    ? `${editingSlug || resolvedFixedSlug}:${editingId || 'new'}`
    : null

  useEffect(() => {
    if (!sessionKey) {
      initializedKeyRef.current = null
      return
    }
    if (initializedKeyRef.current === sessionKey) return
    initializedKeyRef.current = sessionKey
    const current = latestPropsRef.current
    const target = current.editing?.routine
    const nextSlug =
      current.editing?.projectSlug ??
      (current.project ? projectRecordKey(current.project) : undefined) ??
      current.projectSlug ??
      (current.projects?.[0] ? projectRecordKey(current.projects[0]) : '')
    const nextProject =
      (current.project && projectRecordKey(current.project) === nextSlug
        ? current.project
        : undefined) ??
      current.projects?.find((p) => projectRecordKey(p) === nextSlug) ??
      current.storeProjects.find((p) => projectRecordKey(p) === nextSlug)
    const nextHasRepos = nextProject ? nextProject.repos.length > 0 : true
    setSelectedSlug(nextSlug)
    setName(target?.name ?? '')
    setTriggerKind(target?.trigger.kind ?? 'cron')
    setCronExpr(
      target?.trigger.kind === 'cron' ? target.trigger.expression : '0 9 * * *',
    )
    setCronTz(
      target?.trigger.kind === 'cron' ? (target.trigger.timezone ?? '') : '',
    )
    setWebhookEvent(
      target?.trigger.kind === 'webhook'
        ? target.trigger.event
        : 'pull_request',
    )
    setWebhookRepo(
      target?.trigger.kind === 'webhook' ? (target.trigger.repo ?? '') : '',
    )
    setWebhookFilter(
      target?.trigger.kind === 'webhook' ? (target.trigger.filter ?? '') : '',
    )
    setPrompt(target?.prompt ?? '')
    setEngine(target?.engine?.engine ?? '__default__')
    setInitialEngineTarget(target?.engine)
    setRoutineTarget(resolveInitialRoutineTarget(target?.target, nextHasRepos))
    setTargetTouched(false)
    setEnabled(target?.enabled ?? true)
    action.reset()
  }, [sessionKey, action.reset])

  const effectiveSlug =
    editing?.projectSlug ??
    (project ? projectRecordKey(project) : undefined) ??
    projectSlug ??
    selectedSlug
  const activeProject =
    (project && projectRecordKey(project) === effectiveSlug
      ? project
      : undefined) ??
    projects?.find((p) => projectRecordKey(p) === effectiveSlug) ??
    storeProjects.find((p) => projectRecordKey(p) === effectiveSlug)
  const hasRepos = activeProject ? activeProject.repos.length > 0 : true
  const effectiveTarget: ProjectRoutineTarget = hasRepos
    ? routineTarget
    : 'main'

  const handleProjectChange = (nextSlug: string) => {
    setSelectedSlug(nextSlug)
    const nextProject =
      projects?.find((p) => projectRecordKey(p) === nextSlug) ??
      storeProjects.find((p) => projectRecordKey(p) === nextSlug)
    const nextHasRepos = nextProject ? nextProject.repos.length > 0 : true
    if (!nextHasRepos) {
      setRoutineTarget('main')
    } else if (!targetTouched) {
      setRoutineTarget('thread')
    }
  }
  const triggerValid =
    triggerKind === 'cron'
      ? cronExpr.trim().length > 0
      : webhookEvent.trim().length > 0
  const canSubmit = Boolean(
    effectiveSlug && name.trim() && prompt.trim() && triggerValid,
  )

  const submit = async () => {
    if (!canSubmit || action.pending) return
    const trigger: ProjectRoutineTrigger =
      triggerKind === 'cron'
        ? {
            kind: 'cron',
            expression: cronExpr.trim(),
            ...(cronTz.trim() ? { timezone: cronTz.trim() } : {}),
          }
        : {
            kind: 'webhook',
            event: webhookEvent.trim(),
            ...(webhookRepo.trim() ? { repo: webhookRepo.trim() } : {}),
            ...(webhookFilter.trim() ? { filter: webhookFilter.trim() } : {}),
          }
    const resolvedEngine = resolveSubmittedRoutineEngine(
      engine,
      initialEngineTarget,
    )
    const saved = await action.run(() =>
      upsertProjectRoutine(effectiveSlug, {
        ...(editing ? { id: editing.routine.id } : {}),
        name: name.trim(),
        prompt: prompt.trim(),
        enabled,
        trigger,
        target: effectiveTarget,
        ...(resolvedEngine ? { engine: resolvedEngine } : {}),
      }),
    )
    if (saved) {
      onOpenChange(false)
      onSaved(effectiveSlug, saved)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={
          editing
            ? t('projects.routines.editTitle')
            : t('projects.routines.newTitle')
        }
        description={t('projects.routines.dialogDesc')}
        className="w-[min(520px,calc(100vw-32px))]"
      >
        <form
          className="flex flex-col gap-3.5"
          data-project-routine-form="true"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          {!project &&
          !projectSlug &&
          !editing &&
          projects &&
          projects.length > 0 ? (
            <Field
              label={t('projects.routines.projectLabel')}
              htmlFor="proj-routine-project"
            >
              <Select
                id="proj-routine-project"
                label={t('projects.routines.projectLabel')}
                value={selectedSlug}
                options={projects.map((p) => {
                  const hostLabel = remoteHostDisplayLabel(p.hostId, p.hostName)
                  return {
                    value: projectRecordKey(p),
                    label: hostLabel ? `${p.name} · ${hostLabel}` : p.name,
                  }
                })}
                onChange={handleProjectChange}
              />
            </Field>
          ) : null}

          <Field
            label={t('projects.routines.nameLabel')}
            htmlFor="proj-routine-name"
          >
            <Input
              id="proj-routine-name"
              value={name}
              autoFocus
              placeholder={t('projects.routines.namePlaceholder')}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-medium text-ink">
              {t('projects.routines.triggerLabel')}
            </span>
            <MacSegmented
              label={t('projects.routines.triggerLabel')}
              value={triggerKind}
              fullWidth
              options={[
                { value: 'cron', label: t('projects.routines.triggerCron') },
                {
                  value: 'webhook',
                  label: t('projects.routines.triggerWebhook'),
                },
              ]}
              onChange={(next) => setTriggerKind(next as 'cron' | 'webhook')}
            />
          </div>

          {triggerKind === 'cron' ? (
            <>
              <Field
                label={t('projects.routines.cronExprLabel')}
                htmlFor="proj-routine-cron"
              >
                <Input
                  id="proj-routine-cron"
                  className="font-mono text-[12.5px]"
                  value={cronExpr}
                  placeholder={t('projects.routines.cronExprPlaceholder')}
                  spellCheck={false}
                  onChange={(e) => setCronExpr(e.target.value)}
                />
              </Field>
              <div className="flex flex-wrap gap-1.5">
                {CRON_PRESETS.map((preset) => (
                  <button
                    key={preset.expr}
                    type="button"
                    className="h-6 px-2 rounded-[6px] border border-hairline bg-canvas text-[11.5px] text-muted cursor-default hover:bg-menu-hover hover:text-ink"
                    onClick={() => setCronExpr(preset.expr)}
                  >
                    {t(preset.key)}
                  </button>
                ))}
              </div>
              <Field
                label={t('projects.routines.cronTzLabel')}
                htmlFor="proj-routine-tz"
              >
                <Input
                  id="proj-routine-tz"
                  className="font-mono text-[12.5px]"
                  value={cronTz}
                  placeholder={t('projects.routines.cronTzPlaceholder')}
                  spellCheck={false}
                  onChange={(e) => setCronTz(e.target.value)}
                />
              </Field>
            </>
          ) : (
            <>
              <Field
                label={t('projects.routines.webhookEventLabel')}
                htmlFor="proj-routine-wh-event"
              >
                <Input
                  id="proj-routine-wh-event"
                  className="font-mono text-[12.5px]"
                  value={webhookEvent}
                  placeholder={t('projects.routines.webhookEventPlaceholder')}
                  spellCheck={false}
                  onChange={(e) => setWebhookEvent(e.target.value)}
                />
              </Field>
              <div className="grid grid-cols-2 gap-2.5">
                <Field
                  label={t('projects.routines.webhookRepoLabel')}
                  htmlFor="proj-routine-wh-repo"
                >
                  <Input
                    id="proj-routine-wh-repo"
                    className="font-mono text-[12px]"
                    value={webhookRepo}
                    placeholder={t('projects.routines.webhookRepoPlaceholder')}
                    spellCheck={false}
                    onChange={(e) => setWebhookRepo(e.target.value)}
                  />
                </Field>
                <Field
                  label={t('projects.routines.webhookFilterLabel')}
                  htmlFor="proj-routine-wh-filter"
                >
                  <Input
                    id="proj-routine-wh-filter"
                    className="font-mono text-[12px]"
                    value={webhookFilter}
                    placeholder={t(
                      'projects.routines.webhookFilterPlaceholder',
                    )}
                    spellCheck={false}
                    onChange={(e) => setWebhookFilter(e.target.value)}
                  />
                </Field>
              </div>
            </>
          )}

          <Field
            label={t('projects.routines.promptLabel')}
            htmlFor="proj-routine-prompt"
            note={t('projects.routines.promptHint')}
          >
            <textarea
              id="proj-routine-prompt"
              rows={3}
              className="w-full px-3 py-2 rounded-[9px] border border-paper-edge bg-canvas text-ink text-[13px] leading-[1.5] outline-none focus:border-border-strong"
              placeholder={t('projects.routines.promptPlaceholder')}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </Field>

          <div
            className="flex flex-col gap-1.5"
            data-routine-target-section="true"
          >
            <span className="text-[12.5px] font-medium text-ink">
              {t('projects.routines.targetLabel')}
            </span>
            <MacSegmented
              label={t('projects.routines.targetLabel')}
              value={effectiveTarget}
              fullWidth
              options={[
                {
                  value: 'main',
                  label: t('projects.routines.targetMain'),
                },
                {
                  value: 'thread',
                  label: t('projects.routines.targetThread'),
                  disabled: !hasRepos,
                  title: !hasRepos
                    ? t('projects.routines.targetThreadRequiresRepo')
                    : undefined,
                },
              ]}
              onChange={(next) => {
                setTargetTouched(true)
                setRoutineTarget(next as ProjectRoutineTarget)
              }}
            />
            {!hasRepos ? (
              <p
                className="m-0 text-[11.5px] text-subtle"
                data-routine-thread-requires-repo="true"
              >
                {t('projects.routines.targetThreadRequiresRepo')}
              </p>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="flex-1 min-w-0">
              <Select
                label={t('projects.routines.engineLabel')}
                value={engine}
                options={[
                  {
                    value: '__default__',
                    label: t('projects.routines.engineDefault'),
                  },
                  ...ENGINES.map((id) => ({
                    value: id,
                    label: agentDisplayName(id),
                  })),
                ]}
                onChange={setEngine}
              />
            </div>
            <div className="inline-flex items-center gap-2 text-[12.5px] text-ink select-none">
              <label htmlFor="routine-enabled-switch">
                {t('projects.routines.enabledLabel')}
              </label>
              <Switch
                id="routine-enabled-switch"
                checked={enabled}
                onCheckedChange={setEnabled}
              />
            </div>
          </div>

          <ProjectFormDialogFooter
            error={action.error}
            pending={action.pending}
            submitDisabled={!canSubmit}
            submitLabel={t('projects.routines.saveButton')}
            submitDataAttr={{ 'data-project-routine-submit': 'true' }}
          />
        </form>
      </DialogContent>
    </Dialog>
  )
}
