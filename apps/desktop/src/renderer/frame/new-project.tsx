import { useCallback, useEffect, useRef, useState } from 'react'
import type { OwnerEnvironment, Project } from '../../shared/bridge.ts'
import { Field, Input } from '../components/field.tsx'
import { useI18n } from '../i18n.tsx'
import { listOwnerEnvironments } from '../owner-api.ts'
import {
  confirmLarkGroup,
  errorMessage,
  openProject,
  useStoreSelector,
} from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx'
import { vela } from '../vela.ts'
import { styles } from './new-project-styles.ts'

export function NewProjectDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (project: Project) => void
}) {
  const { t } = useI18n()
  const projects = useStoreSelector((state) => state.projects)
  const [source, setSource] = useState('local')
  const [step, setStep] = useState<
    'list' | 'mention' | 'confirm' | 'saving' | 'cancelling'
  >('list')
  const [group, setGroup] = useState<{ chatId: string; name?: string }>()
  const active = useRef(false)
  const [folder, setFolder] = useState('')
  const [name, setName] = useState('')
  const [environment, setEnvironment] = useState('local')
  const [environments, setEnvironments] = useState<OwnerEnvironment[]>([])
  const [envLoading, setEnvLoading] = useState(false)
  const [envError, setEnvError] = useState('')
  const envReqSeq = useRef(0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  const loadEnvironments = useCallback(async () => {
    const seq = ++envReqSeq.current
    setEnvLoading(true)
    setEnvError('')
    try {
      const envs = await listOwnerEnvironments()
      if (envReqSeq.current === seq) {
        setEnvironments(envs)
      }
    } catch (cause) {
      if (envReqSeq.current === seq) {
        setEnvironments([])
        setEnvError(errorMessage(cause))
      }
    } finally {
      if (envReqSeq.current === seq) {
        setEnvLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!open) {
      envReqSeq.current += 1
      setEnvLoading(false)
      return
    }
    setSource('local')
    setStep('list')
    setFolder('')
    setName('')
    setEnvironment('local')
    setEnvironments([])
    setEnvError('')
    setError('')
    void loadEnvironments()
    return () => {
      envReqSeq.current += 1
    }
  }, [open, loadEnvironments])

  useEffect(
    () => () => {
      if (active.current) void vela.cancelLarkSetup().catch(() => {})
    },
    [],
  )

  const discover = async () => {
    if (active.current) return
    active.current = true
    setStep('mention')
    setError('')
    try {
      const found = await vela.discoverLarkGroup()
      if (!active.current) return
      if (found) {
        setGroup(found)
        setStep('confirm')
      } else {
        setError(t('nav.newProject.larkNotDetected'))
        setStep('list')
        active.current = false
      }
    } catch (cause) {
      if (active.current) {
        setError(errorMessage(cause))
        setStep('list')
        active.current = false
      }
    }
  }

  const cancel = async (close: boolean) => {
    if (step === 'saving' || step === 'cancelling') return
    if (active.current) {
      active.current = false
      setStep('cancelling')
      try {
        await vela.cancelLarkSetup()
      } catch (cause) {
        setError(errorMessage(cause))
        setStep('list')
        return
      }
    }
    setStep('list')
    if (close) onOpenChange(false)
  }

  const enable = async () => {
    if (!group) return
    setStep('saving')
    try {
      const project = await confirmLarkGroup(group.chatId)
      onOpenChange(false)
      onCreated(project)
    } catch (cause) {
      setError(errorMessage(cause))
      setStep('list')
    } finally {
      active.current = false
    }
  }

  const choose = async () => {
    try {
      const picked = await vela.chooseFolder()
      if (picked) setFolder(picked)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const create = async () => {
    if (!folder.trim() || pending) return
    setPending(true)
    try {
      const project = await openProject({
        cwd: folder.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(environment !== 'local' ? { environment } : {}),
      })
      onOpenChange(false)
      onCreated(project)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : void cancel(true))}
    >
      <DialogContent
        title={t('nav.newProject.title')}
        description={
          source === 'local'
            ? t('nav.newProject.descLocal')
            : t('nav.newProject.descLark')
        }
      >
        <Tabs
          value={source}
          onValueChange={(value) => {
            setSource(value)
            setError('')
          }}
        >
          <TabsList aria-label={t('nav.newProject.sourceAria')}>
            <TabsTrigger value="local" disabled={step !== 'list'}>
              {t('common.channel.local')}
            </TabsTrigger>
            <TabsTrigger value="lark" disabled={pending}>
              {t('common.channel.lark')}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="local">
            <form
              className={styles.form}
              onSubmit={(event) => {
                event.preventDefault()
                void create()
              }}
            >
              <Field
                label={t('nav.newProject.folderPath')}
                htmlFor="project-folder"
              >
                <div className={styles.row}>
                  <Input
                    id="project-folder"
                    className={styles.grow}
                    value={folder}
                    onChange={(event) => setFolder(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => void choose()}
                  >
                    {t('nav.newProject.chooseFolder')}
                  </Button>
                </div>
              </Field>
              <Field
                label={t('nav.newProject.nameLabel')}
                htmlFor="project-name"
                note={t('nav.newProject.nameNote')}
              >
                <Input
                  id="project-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t('nav.newProject.namePlaceholder')}
                  autoComplete="off"
                />
              </Field>
              <Field
                label={t('nav.newProject.envLabel')}
                htmlFor="project-environment"
              >
                <Select
                  id="project-environment"
                  label={t('nav.newProject.envLabel')}
                  value={environment}
                  disabled={pending || envLoading}
                  options={[
                    { value: 'local', label: t('nav.newProject.envHost') },
                    ...environments
                      .filter((env) => env.definition && env.name !== 'local')
                      .map((env) => ({
                        value: env.name,
                        label: `Docker · ${env.name}`,
                      })),
                  ]}
                  onChange={setEnvironment}
                />
                <Collapsible open={Boolean(envError)} animateOnMount>
                  {envError ? (
                    <div className={styles.envErrorRow} role="alert">
                      <span className={styles.error}>
                        {t('nav.newProject.envLoadError', { error: envError })}
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={pending || envLoading}
                        onClick={() => void loadEnvironments()}
                      >
                        {envLoading
                          ? t('common.status.retryingEllipsis')
                          : t('common.action.retry')}
                      </Button>
                    </div>
                  ) : null}
                </Collapsible>
              </Field>
              <Collapsible open={Boolean(error)} animateOnMount>
                {error ? (
                  <p className={styles.error} role="alert">
                    {error}
                  </p>
                ) : null}
              </Collapsible>
              <footer className={styles.actions}>
                <DialogClose asChild>
                  <Button type="button" variant="secondary">
                    {t('common.action.cancel')}
                  </Button>
                </DialogClose>
                <Button
                  type="submit"
                  loading={pending}
                  disabled={folder.trim() === ''}
                >
                  {t('nav.newProject.createProject')}
                </Button>
              </footer>
            </form>
          </TabsContent>
          <TabsContent value="lark">
            <div className={styles.form}>
              {step === 'list' ? (
                <>
                  {projects
                    .filter((project) => project.channel === 'lark')
                    .map((project) => (
                      <Button
                        key={project.id}
                        variant="secondary"
                        onClick={() => {
                          onOpenChange(false)
                          onCreated(project)
                        }}
                      >
                        {project.name ?? <code>{project.id}</code>}
                      </Button>
                    ))}
                  <Button onClick={() => void discover()}>
                    {t('nav.newProject.addGroup')}
                  </Button>
                </>
              ) : (
                <>
                  {step === 'mention' ? (
                    <p role="status">{t('nav.newProject.larkMentionHint')}</p>
                  ) : null}
                  {group && (step === 'confirm' || step === 'saving') ? (
                    <Field
                      label={
                        group.name
                          ? t('nav.newProject.larkGroup')
                          : t('nav.newProject.larkGroupId')
                      }
                      htmlFor="lark-candidate-id"
                      note={t('nav.newProject.larkConfirmNote')}
                    >
                      <output id="lark-candidate-id">
                        {group.name ? (
                          <>
                            <span>{group.name}</span>{' '}
                          </>
                        ) : null}
                        <code>{group.chatId}</code>
                      </output>
                    </Field>
                  ) : null}
                  <footer className={styles.actions}>
                    <Button
                      variant="secondary"
                      disabled={step === 'saving' || step === 'cancelling'}
                      onClick={() => void cancel(false)}
                    >
                      {t('common.action.cancel')}
                    </Button>
                    {step === 'confirm' || step === 'saving' ? (
                      <Button
                        loading={step === 'saving'}
                        onClick={() => void enable()}
                      >
                        {t('nav.newProject.enableGroup')}
                      </Button>
                    ) : null}
                  </footer>
                </>
              )}
              <Collapsible open={Boolean(error)} animateOnMount>
                {error ? (
                  <p className={styles.error} role="alert">
                    {error}
                  </p>
                ) : null}
              </Collapsible>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
