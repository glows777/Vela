/**
 * Shared create/edit Routine dialog for Vela Projects v2 (`Cron` or `GitHub Webhook`),
 * reused by both `Overview › Routines` and Global `Routines`.
 */

import * as SwitchPrimitive from '@radix-ui/react-switch'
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
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { Select } from '../ui/select.tsx'
import {
  ProjectFormDialogFooter,
  useProjectDialogAsync,
} from './project-dialog-footer.tsx'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import { upsertProjectRoutine } from './projects-resources-actions.ts'
import { shallowEqual, useProjectsSelector } from './projects-store.ts'

const ENGINES: readonly ProjectEngineId[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
]

const CRON_PRESETS = [
  { key: 'projects.v2.routines.cronPresetDaily', expr: '0 9 * * *' },
  { key: 'projects.v2.routines.cronPresetWeekdays', expr: '0 9 * * 1-5' },
  { key: 'projects.v2.routines.cronPresetHourly', expr: '0 * * * *' },
  { key: 'projects.v2.routines.cronPresetWeekly', expr: '0 22 * * 0' },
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

export function resolveInitialRoutineTarget(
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
    project?.slug ?? projectSlug ?? projects?.[0]?.slug ?? '',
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
  const [notifyMain, setNotifyMain] = useState(false)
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
  const resolvedFixedSlug = project?.slug ?? projectSlug ?? ''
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
      current.project?.slug ??
      current.projectSlug ??
      current.projects?.[0]?.slug ??
      ''
    const nextProject =
      (current.project?.slug === nextSlug ? current.project : undefined) ??
      current.projects?.find((p) => p.slug === nextSlug) ??
      current.storeProjects.find((p) => p.slug === nextSlug)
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
    setNotifyMain(Boolean(target?.notifyMain))
    setEnabled(target?.enabled ?? true)
    action.reset()
  }, [sessionKey, action.reset])

  const effectiveSlug =
    editing?.projectSlug ?? project?.slug ?? projectSlug ?? selectedSlug
  const activeProject =
    (project?.slug === effectiveSlug ? project : undefined) ??
    projects?.find((p) => p.slug === effectiveSlug) ??
    storeProjects.find((p) => p.slug === effectiveSlug)
  const hasRepos = activeProject ? activeProject.repos.length > 0 : true
  const effectiveTarget: ProjectRoutineTarget = hasRepos
    ? routineTarget
    : 'main'

  const handleProjectChange = (nextSlug: string) => {
    setSelectedSlug(nextSlug)
    const nextProject =
      projects?.find((p) => p.slug === nextSlug) ??
      storeProjects.find((p) => p.slug === nextSlug)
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
        ...(effectiveTarget === 'thread' ? { notifyMain } : {}),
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
            ? t('projects.v2.routines.editTitle')
            : t('projects.v2.routines.newTitle')
        }
        description={t('projects.v2.routines.dialogDesc')}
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
              label={t('projects.v2.routines.projectLabel')}
              htmlFor="proj-v2-routine-project"
            >
              <Select
                id="proj-v2-routine-project"
                label={t('projects.v2.routines.projectLabel')}
                value={selectedSlug}
                options={projects.map((p) => ({
                  value: p.slug,
                  label: p.name,
                }))}
                onChange={handleProjectChange}
              />
            </Field>
          ) : null}

          <Field
            label={t('projects.v2.routines.nameLabel')}
            htmlFor="proj-v2-routine-name"
          >
            <Input
              id="proj-v2-routine-name"
              value={name}
              autoFocus
              placeholder={t('projects.v2.routines.namePlaceholder')}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-medium text-ink">
              {t('projects.v2.routines.triggerLabel')}
            </span>
            <MacSegmented
              label={t('projects.v2.routines.triggerLabel')}
              value={triggerKind}
              fullWidth
              options={[
                { value: 'cron', label: t('projects.v2.routines.triggerCron') },
                {
                  value: 'webhook',
                  label: t('projects.v2.routines.triggerWebhook'),
                },
              ]}
              onChange={(next) => setTriggerKind(next as 'cron' | 'webhook')}
            />
          </div>

          {triggerKind === 'cron' ? (
            <>
              <Field
                label={t('projects.v2.routines.cronExprLabel')}
                htmlFor="proj-v2-routine-cron"
              >
                <Input
                  id="proj-v2-routine-cron"
                  className="font-mono text-[12.5px]"
                  value={cronExpr}
                  placeholder={t('projects.v2.routines.cronExprPlaceholder')}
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
                label={t('projects.v2.routines.cronTzLabel')}
                htmlFor="proj-v2-routine-tz"
              >
                <Input
                  id="proj-v2-routine-tz"
                  className="font-mono text-[12.5px]"
                  value={cronTz}
                  placeholder={t('projects.v2.routines.cronTzPlaceholder')}
                  spellCheck={false}
                  onChange={(e) => setCronTz(e.target.value)}
                />
              </Field>
            </>
          ) : (
            <>
              <Field
                label={t('projects.v2.routines.webhookEventLabel')}
                htmlFor="proj-v2-routine-wh-event"
              >
                <Input
                  id="proj-v2-routine-wh-event"
                  className="font-mono text-[12.5px]"
                  value={webhookEvent}
                  placeholder={t(
                    'projects.v2.routines.webhookEventPlaceholder',
                  )}
                  spellCheck={false}
                  onChange={(e) => setWebhookEvent(e.target.value)}
                />
              </Field>
              <div className="grid grid-cols-2 gap-2.5">
                <Field
                  label={t('projects.v2.routines.webhookRepoLabel')}
                  htmlFor="proj-v2-routine-wh-repo"
                >
                  <Input
                    id="proj-v2-routine-wh-repo"
                    className="font-mono text-[12px]"
                    value={webhookRepo}
                    placeholder={t(
                      'projects.v2.routines.webhookRepoPlaceholder',
                    )}
                    spellCheck={false}
                    onChange={(e) => setWebhookRepo(e.target.value)}
                  />
                </Field>
                <Field
                  label={t('projects.v2.routines.webhookFilterLabel')}
                  htmlFor="proj-v2-routine-wh-filter"
                >
                  <Input
                    id="proj-v2-routine-wh-filter"
                    className="font-mono text-[12px]"
                    value={webhookFilter}
                    placeholder={t(
                      'projects.v2.routines.webhookFilterPlaceholder',
                    )}
                    spellCheck={false}
                    onChange={(e) => setWebhookFilter(e.target.value)}
                  />
                </Field>
              </div>
            </>
          )}

          <Field
            label={t('projects.v2.routines.promptLabel')}
            htmlFor="proj-v2-routine-prompt"
            note={t('projects.v2.routines.promptHint')}
          >
            <textarea
              id="proj-v2-routine-prompt"
              rows={3}
              className="w-full px-3 py-2 rounded-[9px] border border-paper-edge bg-canvas text-ink text-[13px] leading-[1.5] outline-none focus:border-border-strong"
              placeholder={t('projects.v2.routines.promptPlaceholder')}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </Field>

          <div
            className="flex flex-col gap-1.5"
            data-routine-target-section="true"
          >
            <span className="text-[12.5px] font-medium text-ink">
              {t('projects.v2.routines.targetLabel')}
            </span>
            <MacSegmented
              label={t('projects.v2.routines.targetLabel')}
              value={effectiveTarget}
              fullWidth
              options={[
                {
                  value: 'main',
                  label: t('projects.v2.routines.targetMain'),
                },
                {
                  value: 'thread',
                  label: t('projects.v2.routines.targetThread'),
                  disabled: !hasRepos,
                  title: !hasRepos
                    ? t('projects.v2.routines.targetThreadRequiresRepo')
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
                {t('projects.v2.routines.targetThreadRequiresRepo')}
              </p>
            ) : null}
            <Collapsible open={effectiveTarget === 'thread'}>
              <div
                className="flex items-center justify-between gap-3 pt-2"
                data-routine-notify-main-row="true"
              >
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="routine-notify-main-switch"
                    className="block text-[12.5px] font-medium text-ink select-none"
                  >
                    {t('projects.v2.routines.notifyMainLabel')}
                  </label>
                  <p className="m-0 mt-0.5 text-[11.5px] text-subtle">
                    {t('projects.v2.routines.notifyMainHint')}
                  </p>
                </div>
                <SwitchPrimitive.Root
                  id="routine-notify-main-switch"
                  checked={notifyMain}
                  onCheckedChange={setNotifyMain}
                  data-routine-notify-main-switch="true"
                  className={styles.macSwitch}
                >
                  <SwitchPrimitive.Thumb className={styles.macSwitchThumb} />
                </SwitchPrimitive.Root>
              </div>
            </Collapsible>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="flex-1 min-w-0">
              <Select
                label={t('projects.v2.routines.engineLabel')}
                value={engine}
                options={[
                  {
                    value: '__default__',
                    label: t('projects.v2.routines.engineDefault'),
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
                {t('projects.v2.routines.enabledLabel')}
              </label>
              <SwitchPrimitive.Root
                id="routine-enabled-switch"
                checked={enabled}
                onCheckedChange={setEnabled}
                className={styles.macSwitch}
              >
                <SwitchPrimitive.Thumb className={styles.macSwitchThumb} />
              </SwitchPrimitive.Root>
            </div>
          </div>

          <ProjectFormDialogFooter
            error={action.error}
            pending={action.pending}
            submitDisabled={!canSubmit}
            submitLabel={t('projects.v2.routines.saveButton')}
            submitDataAttr={{ 'data-project-routine-submit': 'true' }}
          />
        </form>
      </DialogContent>
    </Dialog>
  )
}
