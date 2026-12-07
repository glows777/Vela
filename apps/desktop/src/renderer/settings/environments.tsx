import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type {
  HostAssetCatalog,
  OwnerEnvironment,
  OwnerEnvironmentInput,
} from '../../shared/bridge.ts'
import { Field, Input } from '../components/field.tsx'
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
import styles from './settings-page.module.css'

type EnvEditorDraft = {
  editingExisting: boolean
  name: string
  image: string
  network: 'on' | 'off' | 'restricted'
  allowText: string
  envText: string
  skills: string[]
  mcp: string[]
  prompts: string[]
}

const NETWORK_OPTIONS: ReadonlyArray<{
  value: 'on' | 'off' | 'restricted'
  label: string
}> = [
  { value: 'restricted', label: 'Restricted (allowlist)' },
  { value: 'off', label: 'Off (offline)' },
  { value: 'on', label: 'On (unrestricted)' },
]

function toggleSelection(list: readonly string[], item: string): string[] {
  return list.includes(item)
    ? list.filter((entry) => entry !== item)
    : [...list, item]
}

function parseEnvLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) {
      throw new Error(`Env passthrough must use KEY=VALUE format: "${trimmed}"`)
    }
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1)
    if (!key) throw new Error(`Missing env variable name in "${trimmed}"`)
    out[key] = value
  }
  return out
}

function isForceRetryableError(message: string): boolean {
  return /retry with force:\s*true/i.test(message)
}

/** Owner execution environments (`environments.*`) and host asset catalog (`environments.catalog()`). */
export function Environments() {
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

  const buildDefinition = (draft: EnvEditorDraft): OwnerEnvironmentInput => {
    const allow = draft.allowText
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    const env = parseEnvLines(draft.envText)
    return {
      type: 'docker',
      image: draft.image.trim(),
      network: draft.network,
      ...(allow.length > 0 ? { allow } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(draft.skills.length > 0 ? { skills: draft.skills } : {}),
      ...(draft.mcp.length > 0 ? { mcp: draft.mcp } : {}),
      ...(draft.prompts.length > 0 ? { prompts: draft.prompts } : {}),
    }
  }

  const submitEditor = async (trigger: HTMLButtonElement) => {
    if (!editor || pending) return
    setEditorError('')
    setNotice('')
    let definition: OwnerEnvironmentInput
    try {
      definition = buildDefinition(editor)
    } catch (cause) {
      setEditorError(errorMessage(cause))
      return
    }
    const name = editor.name.trim()
    if (!name || !definition.image) {
      setEditorError('Environment name and Docker image are required.')
      return
    }
    setPending(true)
    try {
      await saveOwnerEnvironment(name, definition)
      setEditor(undefined)
      setNotice(`✓ Saved environment "${name}"`)
      await refresh()
    } catch (cause) {
      const msg = errorMessage(cause)
      if (isForceRetryableError(msg)) {
        setConfirmForce({
          title: `Force save "${name}"`,
          description: msg,
          trigger,
          runForce: async () => {
            await saveOwnerEnvironment(name, definition, { force: true })
            setEditor(undefined)
            setNotice(`✓ Saved environment "${name}"`)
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
      setNotice(`✓ Restarted "${name}"`)
    } catch (cause) {
      const msg = errorMessage(cause)
      if (isForceRetryableError(msg)) {
        setConfirmForce({
          title: `Force restart "${name}"`,
          description: msg,
          trigger,
          runForce: async () => {
            await restartOwnerEnvironment(name, { force: true })
            setNotice(`✓ Restarted "${name}"`)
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
      setNotice(`✓ Deleted "${name}"`)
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
          <h2 className={styles.title2}>Environments</h2>
          <p className={styles.note}>
            Configure Docker sandboxes, network rules, and host asset allowlists
            (<code>environments.&lt;name&gt;</code>).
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
          Add environment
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

      <p className={styles.groupLabel}>Execution sandboxes</p>
      <div className={styles.card}>
        {loading && environments.length === 0 ? (
          <div className={styles.cardRow}>
            <span className={styles.note}>Loading environments…</span>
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
                      {def ? `docker · ${def.network ?? 'restricted'}` : 'host'}
                    </span>
                  </div>
                  <div className={styles.cardSub}>
                    {def
                      ? `Image ${def.image} · Skills: ${(def.skills ?? []).length} · MCP: ${(def.mcp ?? []).length} · Prompts: ${(def.prompts ?? []).length}`
                      : 'Runs directly on this computer without container isolation.'}
                  </div>
                  {env.credentials.length > 0 ? (
                    <div className={styles.credList}>
                      {env.credentials.map((cred) => (
                        <span key={cred.name} className={styles.credItem}>
                          {cred.name} ({cred.reference}) ·{' '}
                          {cred.present ? 'Present' : 'Missing'} ·{' '}
                          {cred.origins.join(', ') || 'No origins'}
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
                      Edit
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={`Restart ${env.name}`}
                      onClick={(event) =>
                        void handleRestart(env.name, event.currentTarget)
                      }
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      Restart
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={`Delete ${env.name}`}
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

      <p className={styles.groupLabel}>Host asset catalog</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              Host skills, MCP servers, and prompts
            </div>
            <div className={styles.cardSub}>
              {catalog
                ? `${catalog.skills.length} skills · ${catalog.mcp.length} MCP servers · ${catalog.prompts.length} host prompts · ${catalog.builtinTools.length} built-in tools`
                : 'Loading host catalog…'}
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
              ? `Edit environment · ${editor.name}`
              : 'Add Docker environment'
          }
          description="Owner credentials stay in config.json and are never modified from this modal."
        >
          {editor ? (
            <div className={styles.modalBody}>
              <Field label="Environment name" htmlFor="env-name-input">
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
              <Field label="Docker image" htmlFor="env-image-input">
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
              <Field label="Network policy" htmlFor="env-network-select">
                <Select
                  id="env-network-select"
                  label="Network policy"
                  value={editor.network}
                  disabled={pending}
                  options={NETWORK_OPTIONS}
                  onChange={(network) =>
                    setEditor((cur) => (cur ? { ...cur, network } : undefined))
                  }
                />
              </Field>
              {editor.network === 'restricted' ? (
                <Field
                  label="Allowed domains"
                  htmlFor="env-allow-input"
                  note="Comma-separated hosts allowed through restricted egress."
                >
                  <Input
                    id="env-allow-input"
                    value={editor.allowText}
                    disabled={pending}
                    placeholder="api.github.com, registry.npmjs.org"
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
                label="Env passthrough (KEY=VALUE per line)"
                htmlFor="env-vars-input"
              >
                <textarea
                  id="env-vars-input"
                  className={`${styles.codeArea} selectable`}
                  rows={3}
                  disabled={pending}
                  placeholder="NODE_ENV=development"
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
                  <span className={styles.tileLabel}>Allowed Skills (:ro)</span>
                  <div className={styles.tileGrid}>
                    {catalog.skills.map((skill) => (
                      <MacCheckboxTile
                        key={skill.name}
                        title={skill.name}
                        description={skill.description || 'Host skill'}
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
                    Allowed MCP & Host Prompts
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
                        description="Host prompt"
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
                    Cancel
                  </Button>
                </DialogClose>
                <Button
                  type="button"
                  variant="primary"
                  disabled={pending}
                  onClick={(event) => void submitEditor(event.currentTarget)}
                >
                  {pending ? 'Saving…' : 'Save environment'}
                </Button>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {confirmDelete ? (
        <ConfirmDialog
          title="Delete environment"
          description={`Remove environment "${confirmDelete.name}" from config.json? Any project or session referencing it must be rebound first.`}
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
              .catch((cause) => setError(errorMessage(cause)))
              .finally(() => setPending(false))
          }}
        />
      ) : null}
    </>
  )
}
