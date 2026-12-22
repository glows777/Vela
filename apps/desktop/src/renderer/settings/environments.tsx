import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  HostAssetCatalog,
  OwnerEnvironment,
  OwnerEnvironmentInput,
} from '../../shared/bridge.ts'
import { Field, Input } from '../components/field.tsx'
import { useI18n } from '../i18n.tsx'
import {
  deleteOwnerEnvironment,
  fetchHostAssetCatalog,
  listOwnerEnvironments,
  restartOwnerEnvironment,
  saveOwnerEnvironment,
} from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { MacCheckboxTile } from '../ui/mac-checkbox-tile.tsx'
import { Select } from '../ui/select.tsx'
import {
  buildEnvironmentDefinition,
  type EnvEditorDraft,
} from './environment-model.ts'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'

function toggleSelection(list: readonly string[], item: string): string[] {
  return list.includes(item)
    ? list.filter((entry) => entry !== item)
    : [...list, item]
}

function isForceRetryableError(message: string): boolean {
  return /retry with force:\s*true/i.test(message)
}

/** Owner execution environments (`environments.*`) and host asset catalog (`environments.catalog()`). */
export function Environments() {
  const { t } = useI18n()
  const [environments, setEnvironments] = useState<OwnerEnvironment[]>([])
  const [catalog, setCatalog] = useState<HostAssetCatalog | undefined>()
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [editor, setEditor] = useState<EnvEditorDraft | undefined>()
  const [editorError, setEditorError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState<{
    name: string
    trigger: HTMLButtonElement
  }>()
  const [confirmForce, setConfirmForce] = useState<{
    title: string
    description: string
    trigger: HTMLButtonElement
    runForce: () => Promise<void>
  }>()

  const networkOptions = useMemo<
    ReadonlyArray<{ value: 'on' | 'off' | 'restricted'; label: string }>
  >(
    () => [
      {
        value: 'restricted',
        label: t('settings.environments.networkRestricted'),
      },
      { value: 'off', label: t('settings.environments.networkOff') },
      { value: 'on', label: t('settings.environments.networkOn') },
    ],
    [t],
  )

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [envs, cat] = await Promise.all([
        listOwnerEnvironments(),
        fetchHostAssetCatalog(),
      ])
      setEnvironments(envs)
      setCatalog(cat)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const openNewEditor = () => {
    setEditorError('')
    setEditor({
      editingExisting: false,
      name: '',
      image: '',
      network: 'restricted',
      allowText: '',
      envText: '',
      skills: [],
      mcp: [],
      prompts: [],
    })
  }

  const openEditEditor = (env: OwnerEnvironment) => {
    const def = env.definition
    if (!def) return
    setEditorError('')
    setEditor({
      editingExisting: true,
      name: env.name,
      image: def.image,
      network: def.network ?? 'restricted',
      allowText: (def.allow ?? []).join(', '),
      envText: Object.entries(def.env ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join('\n'),
      skills: def.skills ?? [],
      mcp: def.mcp ?? [],
      prompts: def.prompts ?? [],
    })
  }

  const submitEditor = async (trigger: HTMLButtonElement) => {
    if (!editor || pending) return
    setEditorError('')
    setNotice('')
    let definition: OwnerEnvironmentInput
    try {
      definition = buildEnvironmentDefinition(editor, t)
    } catch (cause) {
      setEditorError(errorMessage(cause))
      return
    }
    const name = editor.name.trim()
    if (!name || !definition.image) {
      setEditorError(t('settings.environments.errorRequired'))
      return
    }
    setPending(true)
    try {
      await saveOwnerEnvironment(name, definition)
      setEditor(undefined)
      setNotice(t('settings.environments.savedNotice', { name }))
      await refresh()
    } catch (cause) {
      const msg = errorMessage(cause)
      if (isForceRetryableError(msg)) {
        setConfirmForce({
          title: t('settings.environments.forceSaveTitle', { name }),
          description: msg,
          trigger,
          runForce: async () => {
            await saveOwnerEnvironment(name, definition, { force: true })
            setEditor(undefined)
            setNotice(t('settings.environments.savedNotice', { name }))
            await refresh()
          },
        })
      } else {
        setEditorError(msg)
      }
    } finally {
      setPending(false)
    }
  }

  const handleRestart = async (name: string, trigger: HTMLButtonElement) => {
    if (pending) return
    setError('')
    setNotice('')
    setPending(true)
    try {
      await restartOwnerEnvironment(name)
      setNotice(t('settings.environments.restartedNotice', { name }))
    } catch (cause) {
      const msg = errorMessage(cause)
      if (isForceRetryableError(msg)) {
        setConfirmForce({
          title: t('settings.environments.forceRestartTitle', { name }),
          description: msg,
          trigger,
          runForce: async () => {
            await restartOwnerEnvironment(name, { force: true })
            setNotice(t('settings.environments.restartedNotice', { name }))
          },
        })
      } else {
        setError(msg)
      }
    } finally {
      setPending(false)
    }
  }

  const handleDelete = async (name: string) => {
    if (pending) return
    setError('')
    setNotice('')
    setPending(true)
    try {
      await deleteOwnerEnvironment(name)
      setNotice(t('settings.environments.deletedNotice', { name }))
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>{t('settings.environments.title')}</h2>
          <p className={styles.note}>
            {renderRichText(
              t('settings.environments.note', {
                configPath: richToken('cfg'),
              }),
              { cfg: <code>environments.&lt;name&gt;</code> },
            )}
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={pending}
          onClick={openNewEditor}
        >
          <Plus size={14} aria-hidden="true" />
          {t('settings.environments.addButton')}
        </Button>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className={styles.microFeedback} role="status">
          {notice}
        </p>
      ) : null}

      <p className={styles.groupLabel}>
        {t('settings.environments.sandboxesGroup')}
      </p>
      <div className={styles.card}>
        {loading && environments.length === 0 ? (
          <div className={styles.cardRow}>
            <span className={styles.note}>
              {t('settings.environments.loading')}
            </span>
          </div>
        ) : (
          environments.map((env) => {
            const def = env.definition
            return (
              <div key={env.name} className={styles.cardRow}>
                <div className={styles.cardMain}>
                  <div className={styles.cardTitle}>
                    <span>{env.name}</span>
                    <span className={styles.badge}>
                      {def
                        ? `docker · ${def.network ?? 'restricted'}`
                        : t('settings.environments.badgeHost')}
                    </span>
                  </div>
                  <div className={styles.cardSub}>
                    {def
                      ? t('settings.environments.dockerSummary', {
                          image: def.image,
                          skills: (def.skills ?? []).length,
                          mcp: (def.mcp ?? []).length,
                          prompts: (def.prompts ?? []).length,
                        })
                      : t('settings.environments.hostDesc')}
                  </div>
                  {env.credentials.length > 0 ? (
                    <div className={styles.credList}>
                      {env.credentials.map((cred) => (
                        <span key={cred.name} className={styles.credItem}>
                          {cred.name} ({cred.reference}) ·{' '}
                          {cred.present
                            ? t('settings.environments.credPresent')
                            : t('settings.environments.credMissing')}{' '}
                          ·{' '}
                          {cred.origins.join(', ') ||
                            t('settings.environments.credNoOrigins')}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
                {def ? (
                  <div className={styles.rowActions}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => openEditEditor(env)}
                    >
                      {t('common.action.edit')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={t('settings.environments.restartAria', {
                        name: env.name,
                      })}
                      onClick={(event) =>
                        void handleRestart(env.name, event.currentTarget)
                      }
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      {t('settings.environments.restart')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={t('settings.environments.deleteAria', {
                        name: env.name,
                      })}
                      onClick={(event) =>
                        setConfirmDelete({
                          name: env.name,
                          trigger: event.currentTarget,
                        })
                      }
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>

      <p className={styles.groupLabel}>
        {t('settings.environments.catalogGroup')}
      </p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              {t('settings.environments.catalogTitle')}
            </div>
            <div className={styles.cardSub}>
              {catalog
                ? t('settings.environments.catalogSummary', {
                    skills: catalog.skills.length,
                    mcp: catalog.mcp.length,
                    prompts: catalog.prompts.length,
                    tools: catalog.builtinTools.length,
                  })
                : loading
                  ? t('settings.environments.catalogLoading')
                  : t('settings.environments.catalogUnavailable')}
            </div>
            {catalog ? (
              <div className={styles.credList}>
                {catalog.skills.map((s) => (
                  <span key={`skill:${s.name}`} className={styles.credItem}>
                    skill: {s.name}
                  </span>
                ))}
                {catalog.mcp.map((m) => (
                  <span key={`mcp:${m.name}`} className={styles.credItem}>
                    mcp: {m.name} ({m.transport})
                  </span>
                ))}
                {catalog.prompts.map((p) => (
                  <span key={`prompt:${p.name}`} className={styles.credItem}>
                    prompt: {p.name}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <Dialog
        open={Boolean(editor)}
        onOpenChange={(open) => {
          if (!open) setEditor(undefined)
        }}
      >
        <DialogContent
          title={
            editor?.editingExisting
              ? t('settings.environments.editDialogTitle', {
                  name: editor.name,
                })
              : t('settings.environments.addDialogTitle')
          }
          description={t('settings.environments.dialogDesc')}
        >
          {editor ? (
            <form
              className={styles.modalBody}
              onSubmit={(event) => {
                event.preventDefault()
                const submitButton =
                  event.currentTarget.querySelector<HTMLButtonElement>(
                    'button[type="submit"]',
                  )
                if (submitButton) void submitEditor(submitButton)
              }}
            >
              <Field
                label={t('settings.environments.envName')}
                htmlFor="env-name-input"
              >
                <Input
                  id="env-name-input"
                  value={editor.name}
                  disabled={editor.editingExisting || pending}
                  placeholder="dev"
                  onChange={(event) =>
                    setEditor((cur) =>
                      cur ? { ...cur, name: event.target.value } : undefined,
                    )
                  }
                />
              </Field>
              <Field
                label={t('settings.environments.dockerImage')}
                htmlFor="env-image-input"
              >
                <Input
                  id="env-image-input"
                  value={editor.image}
                  disabled={pending}
                  placeholder="vela-sandbox:latest"
                  onChange={(event) =>
                    setEditor((cur) =>
                      cur ? { ...cur, image: event.target.value } : undefined,
                    )
                  }
                />
              </Field>
              <Field
                label={t('settings.environments.networkPolicy')}
                htmlFor="env-network-select"
              >
                <Select
                  id="env-network-select"
                  label={t('settings.environments.networkPolicy')}
                  value={editor.network}
                  disabled={pending}
                  options={networkOptions}
                  onChange={(network) =>
                    setEditor((cur) => (cur ? { ...cur, network } : undefined))
                  }
                />
              </Field>
              {editor.network === 'restricted' ? (
                <Field
                  label={t('settings.environments.allowedDomains')}
                  htmlFor="env-allow-input"
                  note={t('settings.environments.allowedDomainsNote')}
                >
                  <Input
                    id="env-allow-input"
                    value={editor.allowText}
                    disabled={pending}
                    placeholder={t(
                      'settings.environments.allowedDomainsPlaceholder',
                    )}
                    onChange={(event) =>
                      setEditor((cur) =>
                        cur
                          ? { ...cur, allowText: event.target.value }
                          : undefined,
                      )
                    }
                  />
                </Field>
              ) : null}
              <Field
                label={t('settings.environments.envPassthrough')}
                htmlFor="env-vars-input"
              >
                <textarea
                  id="env-vars-input"
                  className={`${styles.codeArea} selectable`}
                  rows={3}
                  disabled={pending}
                  placeholder={t(
                    'settings.environments.envPassthroughPlaceholder',
                  )}
                  value={editor.envText}
                  onChange={(event) =>
                    setEditor((cur) =>
                      cur ? { ...cur, envText: event.target.value } : undefined,
                    )
                  }
                />
              </Field>

              {catalog && catalog.skills.length > 0 ? (
                <div className={styles.tileSection}>
                  <span className={styles.tileLabel}>
                    {t('settings.environments.allowedSkills')}
                  </span>
                  <div className={styles.tileGrid}>
                    {catalog.skills.map((skill) => (
                      <MacCheckboxTile
                        key={skill.name}
                        title={skill.name}
                        description={
                          skill.description ||
                          t('settings.environments.hostSkill')
                        }
                        checked={editor.skills.includes(skill.name)}
                        onChange={() =>
                          setEditor((cur) =>
                            cur
                              ? {
                                  ...cur,
                                  skills: toggleSelection(
                                    cur.skills,
                                    skill.name,
                                  ),
                                }
                              : undefined,
                          )
                        }
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {catalog &&
              (catalog.mcp.length > 0 || catalog.prompts.length > 0) ? (
                <div className={styles.tileSection}>
                  <span className={styles.tileLabel}>
                    {t('settings.environments.allowedMcp')}
                  </span>
                  <div className={styles.tileGrid}>
                    {catalog.mcp.map((server) => (
                      <MacCheckboxTile
                        key={`mcp:${server.name}`}
                        title={server.name}
                        description={`MCP (${server.transport})`}
                        checked={editor.mcp.includes(server.name)}
                        onChange={() =>
                          setEditor((cur) =>
                            cur
                              ? {
                                  ...cur,
                                  mcp: toggleSelection(cur.mcp, server.name),
                                }
                              : undefined,
                          )
                        }
                      />
                    ))}
                    {catalog.prompts.map((prompt) => (
                      <MacCheckboxTile
                        key={`prompt:${prompt.name}`}
                        title={prompt.name}
                        description={t('settings.environments.hostPrompt')}
                        checked={editor.prompts.includes(prompt.name)}
                        onChange={() =>
                          setEditor((cur) =>
                            cur
                              ? {
                                  ...cur,
                                  prompts: toggleSelection(
                                    cur.prompts,
                                    prompt.name,
                                  ),
                                }
                              : undefined,
                          )
                        }
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {editorError ? (
                <p className={styles.error} role="alert">
                  {editorError}
                </p>
              ) : null}
              <div className={styles.modalActions}>
                <DialogClose asChild>
                  <Button type="button" variant="secondary" disabled={pending}>
                    {t('common.action.cancel')}
                  </Button>
                </DialogClose>
                <Button type="submit" variant="primary" disabled={pending}>
                  {pending
                    ? t('settings.environments.saving')
                    : t('settings.environments.saveButton')}
                </Button>
              </div>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>

      {confirmDelete ? (
        <ConfirmDialog
          title={t('settings.environments.deleteConfirmTitle')}
          description={t('settings.environments.deleteConfirmDesc', {
            name: confirmDelete.name,
          })}
          trigger={confirmDelete.trigger}
          onCancel={() => setConfirmDelete(undefined)}
          onConfirm={() => {
            const name = confirmDelete.name
            setConfirmDelete(undefined)
            void handleDelete(name)
          }}
        />
      ) : null}

      {confirmForce ? (
        <ConfirmDialog
          title={confirmForce.title}
          description={confirmForce.description}
          trigger={confirmForce.trigger}
          onCancel={() => setConfirmForce(undefined)}
          onConfirm={() => {
            const action = confirmForce.runForce
            setConfirmForce(undefined)
            setPending(true)
            void action()
              .catch((cause) => {
                const msg = errorMessage(cause)
                if (editor) setEditorError(msg)
                else setError(msg)
              })
              .finally(() => setPending(false))
          }}
        />
      ) : null}
    </>
  )
}
