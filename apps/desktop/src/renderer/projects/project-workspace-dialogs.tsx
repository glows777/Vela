/**
 * Auxiliary dialogs for Projects v2 Main & Overview actions:
 * - `NewThreadDialog`: manually spawn an isolated Worktree Thread (`+` in Overview › Threads)
 * - `PreviousMainSessionsDialog`: read-only viewer for handed-off previous Main sessions
 * - `SendP2PMessageDialog`: compose a cross-project `notify` or `ask` message
 */

import { useEffect, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  ProjectEngineId,
  ProjectMainSessionRecord,
  ProjectRecord,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import { parseProjectForwardedMessage } from '../../shared/projects-forwarded.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { Field, Input } from '../components/field.tsx'
import { MessageView } from '../components/message.tsx'
import { herdrAssistantLabel } from '../herdr/herdr-transcript.tsx'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import {
  ProjectFormDialogFooter,
  useProjectDialogAsync,
} from './project-dialog-footer.tsx'
import { ProjectForwardedTurn } from './project-forwarded-turn.tsx'
import { sendP2PMessageV2, spawnProjectThread } from './projects-actions.ts'
import { projectRecordKey } from './projects-store.ts'

const ENGINES: readonly ProjectEngineId[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
]

export function NewThreadDialog({
  open,
  project,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  project: ProjectRecord
  onOpenChange: (open: boolean) => void
  onCreated: (thread: ProjectThreadRef) => void
}) {
  const { t } = useI18n()
  const projectKey = projectRecordKey(project)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [engine, setEngine] = useState<ProjectEngineId>(
    project.engineDefaults.defaultThread.engine,
  )
  const [repoId, setRepoId] = useState(project.repos[0]?.id ?? '')
  const action = useProjectDialogAsync()
  const defaultEngineRef = useRef(project.engineDefaults.defaultThread.engine)
  defaultEngineRef.current = project.engineDefaults.defaultThread.engine
  const defaultRepoIdRef = useRef(project.repos[0]?.id ?? '')
  defaultRepoIdRef.current = project.repos[0]?.id ?? ''

  useEffect(() => {
    if (!open || !projectKey) return
    setTitle('')
    setPrompt('')
    setEngine(defaultEngineRef.current)
    setRepoId(defaultRepoIdRef.current)
    action.reset()
  }, [open, projectKey, action.reset])

  const submit = async () => {
    const cleanTitle = title.trim()
    if (!cleanTitle || action.pending) return
    const created = await action.run(() =>
      spawnProjectThread(projectKey, {
        title: cleanTitle,
        ...(prompt.trim() ? { initialPrompt: prompt.trim() } : {}),
        ...(repoId ? { repoId } : {}),
        engineOverride: { engine },
      }),
    )
    if (created) {
      onOpenChange(false)
      onCreated(created)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('projects.v2.newThread.title')}
        description={t('projects.v2.newThread.desc')}
      >
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field
            label={t('projects.v2.newThread.titleLabel')}
            htmlFor="proj-v2-thread-title"
          >
            <Input
              id="proj-v2-thread-title"
              value={title}
              autoFocus
              placeholder={t('projects.v2.newThread.titlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>

          <Field
            label={t('projects.v2.newThread.engineLabel')}
            htmlFor="proj-v2-thread-engine"
          >
            <Select
              id="proj-v2-thread-engine"
              label={t('projects.v2.newThread.engineLabel')}
              value={engine}
              options={ENGINES.map((id) => ({
                value: id,
                label: agentDisplayName(id),
              }))}
              onChange={(val) => setEngine(val as ProjectEngineId)}
            />
          </Field>

          {project.repos.length > 1 ? (
            <Field
              label={t('projects.v2.newThread.repoLabel')}
              htmlFor="proj-v2-thread-repo"
            >
              <Select
                id="proj-v2-thread-repo"
                label={t('projects.v2.newThread.repoLabel')}
                value={repoId}
                options={project.repos.map((r) => ({
                  value: r.id,
                  label: `${formatHerdrCwd(r.path)}${r.machine ? ` (${r.machine})` : ''}`,
                }))}
                onChange={setRepoId}
              />
            </Field>
          ) : null}

          <Field
            label={t('projects.v2.newThread.promptLabel')}
            htmlFor="proj-v2-thread-prompt"
          >
            <textarea
              id="proj-v2-thread-prompt"
              rows={3}
              className="w-full px-3 py-2 rounded-[9px] border border-paper-edge bg-canvas text-ink text-[13px] leading-[1.5] outline-none focus:border-border-strong"
              placeholder={t('projects.v2.newThread.promptPlaceholder')}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </Field>

          <ProjectFormDialogFooter
            error={action.error}
            pending={action.pending}
            submitDisabled={!title.trim()}
            submitLabel={t('projects.v2.newThread.startButton')}
          />
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function PreviousMainSessionsDialog({
  open,
  sessions,
  onOpenChange,
}: {
  open: boolean
  sessions: readonly ProjectMainSessionRecord[]
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [loading, setLoading] = useState(false)

  const ordered = [...sessions].sort((a, b) => b.handedOffAt - a.handedOffAt)
  const selected =
    ordered.find((s) => s.id === selectedId) ?? ordered[0] ?? null
  const selectedAddress = selected?.terminalAddress ?? null

  useEffect(() => {
    if (!open || !selectedAddress) {
      setMessages([])
      return
    }
    let cancelled = false
    setLoading(true)
    void vela?.herdr
      ?.getTranscript(selectedAddress, false)
      .then((res) => {
        if (!cancelled) setMessages(res.messages ?? [])
      })
      .catch(() => {
        if (!cancelled) setMessages([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, selectedAddress])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('projects.v2.previousMains.title')}
        description={t('projects.v2.previousMains.desc')}
        className="w-[min(740px,calc(100vw-32px))] max-h-[82vh]"
      >
        {ordered.length === 0 ? (
          <p className="m-0 py-6 text-center text-[13px] text-subtle">
            {t('projects.v2.previousMains.empty')}
          </p>
        ) : (
          <div className="flex gap-4 min-h-[320px] max-h-[58vh]">
            <div className="w-[210px] flex-none flex flex-col gap-1 overflow-y-auto border-r border-r-hairline pr-3">
              {ordered.map((item) => {
                const isSelected = selected?.id === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="w-full px-2.5 py-2 rounded-[8px] border-0 bg-transparent text-left text-[12.5px] text-ink hover:bg-menu-hover data-[active=true]:bg-nav-selected data-[active=true]:font-semibold"
                    data-active={isSelected ? 'true' : undefined}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <div className="truncate">
                      {agentDisplayName(item.engine)}
                      {item.model ? ` · ${item.model}` : ''}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-subtle">
                      {new Date(item.handedOffAt).toLocaleString()}
                    </div>
                  </button>
                )
              })}
            </div>
            <div className="flex-1 min-w-0 overflow-y-auto flex flex-col gap-3 pr-1">
              {loading ? (
                <div className="flex items-center gap-2 py-8 justify-center text-muted text-[12.5px]">
                  <StatusMark state="loading" size={14} />
                  <span>{t('projects.loading.messages')}</span>
                </div>
              ) : messages.length === 0 ? (
                <p className="m-0 py-8 text-center text-[12.5px] text-subtle">
                  {t('projects.mainHistory.emptyMessages')}
                </p>
              ) : (
                messages.map((msg) => {
                  const forwarded =
                    msg.role === 'user'
                      ? parseProjectForwardedMessage(msg.text)
                      : null
                  if (forwarded) {
                    return (
                      <ProjectForwardedTurn
                        key={msg.id}
                        messageId={msg.id}
                        item={forwarded}
                      />
                    )
                  }
                  return (
                    <MessageView
                      key={msg.id}
                      message={msg}
                      assistantLabel={herdrAssistantLabel(
                        selected?.engine ?? 'vela',
                      )}
                      hideActions
                    />
                  )
                })
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function SendP2PMessageDialog({
  open,
  fromProject,
  otherProjects,
  onOpenChange,
}: {
  open: boolean
  fromProject: ProjectRecord
  otherProjects: readonly ProjectRecord[]
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const fromProjectKey = projectRecordKey(fromProject)
  const firstTargetKey = otherProjects[0]
    ? projectRecordKey(otherProjects[0])
    : ''
  const [targetKey, setTargetKey] = useState(firstTargetKey)
  const [mode, setMode] = useState<'notify' | 'ask'>('notify')
  const [body, setBody] = useState('')
  const action = useProjectDialogAsync()
  const otherProjectsRef = useRef(otherProjects)
  otherProjectsRef.current = otherProjects

  useEffect(() => {
    if (!open || !fromProjectKey) return
    const first = otherProjectsRef.current[0]
    setTargetKey(first ? projectRecordKey(first) : '')
    setMode('notify')
    setBody('')
    action.reset()
  }, [open, fromProjectKey, action.reset])

  useEffect(() => {
    if (!open) return
    setTargetKey((cur) =>
      otherProjects.some((p) => projectRecordKey(p) === cur)
        ? cur
        : otherProjects[0]
          ? projectRecordKey(otherProjects[0])
          : '',
    )
  }, [open, otherProjects])

  const submit = async () => {
    if (!targetKey || !body.trim() || action.pending) return
    const result = await action.run(async () => {
      await sendP2PMessageV2({
        fromProjectSlug: fromProjectKey,
        toProjectSlug: targetKey,
        mode,
        body: body.trim(),
      })
      return true
    })
    if (result) onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('projects.v2.p2pDialog.title')}
        description={t('projects.v2.p2pDialog.desc', {
          name: fromProject.name,
        })}
      >
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field
            label={t('projects.v2.p2pDialog.targetLabel')}
            htmlFor="p2p-target-project"
          >
            <Select
              id="p2p-target-project"
              label={t('projects.v2.p2pDialog.targetLabel')}
              value={targetKey}
              options={otherProjects.map((p) => ({
                value: projectRecordKey(p),
                label: p.name,
              }))}
              onChange={setTargetKey}
            />
          </Field>

          <Field
            label={t('projects.v2.p2pDialog.modeLabel')}
            htmlFor="p2p-message-mode"
          >
            <Select
              id="p2p-message-mode"
              label={t('projects.v2.p2pDialog.modeLabel')}
              value={mode}
              options={[
                {
                  value: 'notify',
                  label: t('projects.v2.p2pDialog.modeNotify'),
                },
                { value: 'ask', label: t('projects.v2.p2pDialog.modeAsk') },
              ]}
              onChange={(v) => setMode(v as 'notify' | 'ask')}
            />
          </Field>

          <Field
            label={t('projects.v2.p2pDialog.bodyLabel')}
            htmlFor="p2p-message-body"
          >
            <textarea
              id="p2p-message-body"
              rows={4}
              autoFocus
              className="w-full px-3 py-2 rounded-[9px] border border-paper-edge bg-canvas text-ink text-[13px] leading-[1.5] outline-none focus:border-border-strong"
              placeholder={t('projects.v2.p2pDialog.bodyPlaceholder')}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </Field>

          <ProjectFormDialogFooter
            error={action.error}
            pending={action.pending}
            submitDisabled={!targetKey || !body.trim()}
            submitLabel={t('projects.v2.p2pDialog.sendButton')}
          />
        </form>
      </DialogContent>
    </Dialog>
  )
}
