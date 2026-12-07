import { useEffect, useMemo, useState } from 'react'
import type {
  OwnerEnvironment,
  SettingsState,
  WorkspacePreference,
} from '../../shared/bridge.ts'
import { Input } from '../components/field.tsx'
import { shortHomePath } from '../format.ts'
import {
  listOwnerEnvironments,
  revealDesktopPath,
  updateWorkspacePreference,
} from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import {
  normalizeWorkspacePath,
  workspaceDisplayName,
} from './workspace-groups.ts'
import styles from './workspace-settings.module.css'

const GLOBAL_DEFAULT_MODEL = '__default__'

/** Compact 520px warm modal for editing a Workspace's display name, default model, and sandbox. */
export function WorkspaceSettingsDialog({
  open,
  cwd,
  pinned,
  settings,
  onOpenChange,
  onUnpin,
}: {
  open: boolean
  cwd?: string
  pinned: boolean
  settings: SettingsState
  onOpenChange: (open: boolean) => void
  onUnpin: (cwd: string) => void
}) {
  const key = cwd ? normalizeWorkspacePath(cwd) : ''
  const savedPref = key ? settings.workspacePreferences[key] : undefined
  const defaultFolderName = cwd ? workspaceDisplayName(cwd) : ''
  const [displayName, setDisplayName] = useState('')
  const [defaultModel, setDefaultModel] = useState(GLOBAL_DEFAULT_MODEL)
  const [environment, setEnvironment] = useState('local')
  const [environments, setEnvironments] = useState<OwnerEnvironment[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !cwd) return
    setDisplayName(savedPref?.name ?? defaultFolderName)
    setDefaultModel(savedPref?.defaultModel ?? GLOBAL_DEFAULT_MODEL)
    setEnvironment(savedPref?.environment ?? 'local')
    setError('')
    setPending(false)
    let cancelled = false
    void listOwnerEnvironments()
      .then((list) => {
        if (!cancelled) setEnvironments(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, cwd, savedPref, defaultFolderName])

  const modelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      {
        value: GLOBAL_DEFAULT_MODEL,
        label: settings.model
          ? `Default (${settings.model})`
          : 'Default (global)',
      },
    ]
    const seen = new Set<string>()
    for (const provider of settings.providers) {
      if (
        !provider.credential &&
        provider.name !== settings.model?.split('/')[0]
      ) {
        continue
      }
      for (const model of provider.models) {
        const ref = `${provider.name}/${model.id}`
        if (seen.has(ref)) continue
        seen.add(ref)
        opts.push({ value: ref, label: ref })
      }
    }
    if (defaultModel !== GLOBAL_DEFAULT_MODEL && !seen.has(defaultModel)) {
      opts.push({ value: defaultModel, label: defaultModel })
    }
    return opts
  }, [settings.model, settings.providers, defaultModel])

  const envOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: 'local', label: 'Local (Host machine)' },
    ]
    const seen = new Set<string>(['local'])
    for (const env of environments) {
      if (seen.has(env.name)) continue
      seen.add(env.name)
      opts.push({
        value: env.name,
        label: `Docker · environments.${env.name}`,
      })
    }
    if (!seen.has(environment)) {
      opts.push({ value: environment, label: environment })
    }
    return opts
  }, [environments, environment])

  if (!cwd) return null

  const titleName = savedPref?.name ?? defaultFolderName

  const handleSave = async () => {
    if (pending || !key) return
    setPending(true)
    setError('')
    try {
      const trimmedName = displayName.trim()
      const nextPref: WorkspacePreference = {}
      if (trimmedName && trimmedName !== defaultFolderName) {
        nextPref.name = trimmedName
      }
      if (defaultModel !== GLOBAL_DEFAULT_MODEL) {
        nextPref.defaultModel = defaultModel
      }
      if (environment !== 'local') {
        nextPref.environment = environment
      }
      await updateWorkspacePreference(
        key,
        settings.workspacePreferences,
        Object.keys(nextPref).length > 0 ? nextPref : null,
      )
      onOpenChange(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  const handleReveal = async () => {
    setError('')
    try {
      await revealDesktopPath(cwd)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={`${titleName} · Workspace Settings`}
        description={shortHomePath(cwd, settings.homeDir)}
      >
        <div className={styles.form}>
          <div className={styles.card}>
            <div className={styles.row}>
              <label className={styles.label} htmlFor="ws-display-name">
                Display name
              </label>
              <div className={styles.control}>
                <Input
                  id="ws-display-name"
                  value={displayName}
                  disabled={pending}
                  placeholder={defaultFolderName}
                  onChange={(event) => setDisplayName(event.target.value)}
                />
              </div>
            </div>
            <div className={styles.row}>
              <span className={styles.label}>Default model</span>
              <div className={styles.control}>
                <Select
                  id="ws-default-model"
                  label="Default model"
                  compact
                  value={defaultModel}
                  disabled={pending}
                  options={modelOptions}
                  onChange={setDefaultModel}
                />
              </div>
            </div>
            <div className={styles.row}>
              <span className={styles.label}>Execution environment</span>
              <div className={styles.control}>
                <Select
                  id="ws-environment"
                  label="Execution environment"
                  compact
                  value={environment}
                  disabled={pending}
                  options={envOptions}
                  onChange={setEnvironment}
                />
              </div>
            </div>
          </div>

          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}

          <div className={styles.actions}>
            <div className={styles.actionGroup}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={() => void handleReveal()}
              >
                Reveal in Finder
              </Button>
              {pinned ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    onUnpin(cwd)
                    onOpenChange(false)
                  }}
                >
                  Unpin
                </Button>
              ) : null}
            </div>
            <div className={styles.actionGroup}>
              <DialogClose asChild>
                <Button type="button" variant="secondary" disabled={pending}>
                  Cancel
                </Button>
              </DialogClose>
              <Button
                type="button"
                variant="primary"
                disabled={pending}
                onClick={() => void handleSave()}
              >
                {pending ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
