import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  HostAssetCatalog,
  OwnerEnvironment,
  Project,
} from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import {
  fetchHostAssetCatalog,
  listOwnerEnvironments,
  restartOwnerEnvironment,
  saveOwnerEnvironment,
} from '../owner-api.ts'
import { errorMessage, updateProjectSettings } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { MacCheckboxTile } from '../ui/mac-checkbox-tile.tsx'
import { Select } from '../ui/select.tsx'
import { styles } from './project-settings-styles.ts'

function toggleList(list: readonly string[], item: string): string[] {
  return list.includes(item)
    ? list.filter((entry) => entry !== item)
    : [...list, item]
}

function isForceRetryableError(message: string): boolean {
  return /retry with force:\s*true/i.test(message)
}

export function ProjectSettingsEnvironment({ project }: { project: Project }) {
  const { t } = useI18n()
  const [environments, setEnvironments] = useState<OwnerEnvironment[]>([])
  const [catalog, setCatalog] = useState<HostAssetCatalog | undefined>()
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [savedNotice, setSavedNotice] = useState('')
  const [error, setError] = useState('')
  const [pendingForceSave, setPendingForceSave] = useState<{
    label: string
    runForce: () => Promise<void>
  }>()
  const [confirmForce, setConfirmForce] = useState<{
    title: string
    description: string
    trigger: HTMLButtonElement
    runForce: () => Promise<void>
  }>()
  const reqSeqRef = useRef(0)

  const currentEnvName = project.location?.environment ?? 'local'

  const loadData = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError('')
    try {
      const [envs, cat] = await Promise.all([
        listOwnerEnvironments(),
        fetchHostAssetCatalog(),
      ])
      if (reqSeqRef.current !== seq) return
      setEnvironments(envs)
      setCatalog(cat)
    } catch (cause) {
      if (reqSeqRef.current !== seq) return
      setError(errorMessage(cause))
    } finally {
      if (reqSeqRef.current === seq) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const selectedEnv = useMemo(
    () => environments.find((env) => env.name === currentEnvName),
    [environments, currentEnvName],
  )
  const selectedDef = selectedEnv?.definition ?? null

  const envOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: 'local', label: t('projects.settings.env.localHostOption') },
    ]
    const seen = new Set<string>(['local'])
    for (const env of environments) {
      if (!env.definition || seen.has(env.name)) continue
      seen.add(env.name)
      opts.push({ value: env.name, label: `Docker · ${env.name}` })
    }
    if (currentEnvName !== 'local' && !seen.has(currentEnvName)) {
      opts.push({
        value: currentEnvName,
        label: `Docker · ${currentEnvName}`,
      })
    }
    return opts
  }, [environments, currentEnvName, t])

  const handleEnvironmentSelect = async (nextEnv: string) => {
    if (pending || project.channel !== 'local') return
    setPending(true)
    setSavedNotice('')
    setError('')
    setPendingForceSave(undefined)
    try {
      await updateProjectSettings(project.id, { defaultEnvironment: nextEnv })
      setSavedNotice(t('projects.settings.savedBadge'))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  const updateSelectedEnvAssets = async (
    kind: 'skills' | 'mcp' | 'prompts',
    item: string,
  ) => {
    if (!selectedEnv || !selectedDef || pending) return
    const nextDef = {
      ...selectedDef,
      [kind]: toggleList(selectedDef[kind] ?? [], item),
    }
    const prevEnvs = environments
    setEnvironments((cur) =>
      cur.map((env) =>
        env.name === selectedEnv.name ? { ...env, definition: nextDef } : env,
      ),
    )
    setPending(true)
    setSavedNotice('')
    setError('')
    setPendingForceSave(undefined)
    try {
      await saveOwnerEnvironment(selectedEnv.name, nextDef)
      await loadData()
      setSavedNotice(t('projects.settings.savedBadge'))
    } catch (cause) {
      setEnvironments(prevEnvs)
      const msg = errorMessage(cause)
      setError(msg)
      if (isForceRetryableError(msg)) {
        setPendingForceSave({
          label: t('projects.settings.env.forceRecreate', {
            name: selectedEnv.name,
          }),
          runForce: async () => {
            await saveOwnerEnvironment(selectedEnv.name, nextDef, {
              force: true,
            })
            await loadData()
            setSavedNotice(t('projects.settings.savedBadge'))
          },
        })
      }
    } finally {
      setPending(false)
    }
  }

  const handleRestartEnv = async (trigger: HTMLButtonElement) => {
    if (!selectedEnv || pending) return
    setPending(true)
    setSavedNotice('')
    setError('')
    try {
      await restartOwnerEnvironment(selectedEnv.name)
      setSavedNotice(t('projects.settings.env.restartedBadge'))
    } catch (cause) {
      const msg = errorMessage(cause)
      if (isForceRetryableError(msg)) {
        setConfirmForce({
          title: t('projects.settings.env.forceRestartTitle', {
            name: selectedEnv.name,
          }),
          description: msg,
          trigger,
          runForce: async () => {
            await restartOwnerEnvironment(selectedEnv.name, { force: true })
            setSavedNotice(t('projects.settings.env.restartedBadge'))
          },
        })
      } else {
        setError(msg)
      }
    } finally {
      setPending(false)
    }
  }

  const envVarKeys = Object.keys(selectedDef?.env ?? {})
  const skills = catalog?.skills ?? []
  const mcpServers = catalog?.mcp ?? []
  const prompts = catalog?.prompts ?? []

  return (
    <div className={styles.tabBody}>
      {error ? (
        <div className={styles.errorBanner} role="alert">
          <div>{error}</div>
          {pendingForceSave ? (
            <div style={{ marginTop: 8 }}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={() => {
                  const action = pendingForceSave.runForce
                  setPendingForceSave(undefined)
                  setError('')
                  setPending(true)
                  void action()
                    .catch((cause) => setError(errorMessage(cause)))
                    .finally(() => setPending(false))
                }}
              >
                {pendingForceSave.label}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div>
        <div className={styles.groupHeadRow}>
          <span className={styles.groupLabel}>
            {t('projects.settings.env.groupTitle')}
          </span>
          {savedNotice ? (
            <span className={styles.statusBadge}>{savedNotice}</span>
          ) : null}
        </div>
        <div className={styles.card}>
          <div className={styles.row}>
            <div className={styles.rowText}>
              <span className={styles.rowTitle}>
                {t('projects.settings.env.envLabel')}
              </span>
              <span className={styles.rowSub}>
                {project.channel === 'local'
                  ? t('projects.settings.env.envLocalSub')
                  : t('projects.settings.env.envLarkSub')}
              </span>
            </div>
            {project.channel === 'local' ? (
              <div>
                <Select
                  id="proj-settings-env"
                  label={t('projects.settings.env.envSelectAria')}
                  compact
                  disabled={loading || pending}
                  value={currentEnvName}
                  options={envOptions}
                  onChange={(val) => void handleEnvironmentSelect(val)}
                />
              </div>
            ) : (
              <span className={styles.activeBadge}>{currentEnvName}</span>
            )}
          </div>
          {selectedDef ? (
            <div className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.rowTitle}>
                  {t('projects.settings.env.envPassthrough')}
                </span>
                <span className={`${styles.rowSub} ${styles.mono}`}>
                  {envVarKeys.length > 0
                    ? envVarKeys.join(' · ')
                    : t('projects.settings.env.noneConfigured')}
                </span>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={(event) => void handleRestartEnv(event.currentTarget)}
              >
                <RefreshCw size={12} aria-hidden="true" />
                {t('projects.settings.env.restartButton')}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      {currentEnvName === 'local' ? (
        <p className={styles.emptyCopy}>
          {t('projects.settings.env.localHint')}
        </p>
      ) : (
        <>
          <div>
            <div className={styles.groupLabel}>
              {t('projects.settings.env.allowedSkills')}
            </div>
            <div className={styles.card}>
              {!selectedDef ? (
                <p className={styles.emptyCopy}>
                  {loading
                    ? t('projects.settings.env.loadingSkills')
                    : t('projects.settings.env.loadDefError')}
                </p>
              ) : skills.length === 0 ? (
                <p className={styles.emptyCopy}>
                  {t('projects.settings.env.noSkills')}
                </p>
              ) : (
                <div className={styles.cardBody}>
                  <div className={styles.checkGrid}>
                    {skills.map((skill) => (
                      <MacCheckboxTile
                        key={skill.name}
                        title={skill.name}
                        description={
                          skill.description || `~/.vela/skills/${skill.name}`
                        }
                        checked={(selectedDef.skills ?? []).includes(
                          skill.name,
                        )}
                        disabled={pending}
                        onChange={() =>
                          void updateSelectedEnvAssets('skills', skill.name)
                        }
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div>
            <div className={styles.groupLabel}>
              {t('projects.settings.env.allowedMcp')}
            </div>
            <div className={styles.card}>
              {!selectedDef ? (
                <p className={styles.emptyCopy}>
                  {loading
                    ? t('projects.settings.env.loadingMcp')
                    : t('projects.settings.env.loadDefError')}
                </p>
              ) : mcpServers.length === 0 && prompts.length === 0 ? (
                <p className={styles.emptyCopy}>
                  {t('projects.settings.env.noMcp')}
                </p>
              ) : (
                <div className={styles.cardBody}>
                  <div className={styles.checkGrid}>
                    {mcpServers.map((srv) => (
                      <MacCheckboxTile
                        key={`mcp:${srv.name}`}
                        title={srv.name}
                        description={`MCP (${srv.transport})`}
                        checked={(selectedDef.mcp ?? []).includes(srv.name)}
                        disabled={pending}
                        onChange={() =>
                          void updateSelectedEnvAssets('mcp', srv.name)
                        }
                      />
                    ))}
                    {prompts.map((prompt) => (
                      <MacCheckboxTile
                        key={`prompt:${prompt.name}`}
                        title={prompt.name}
                        description={t('projects.settings.env.hostPrompt')}
                        checked={(selectedDef.prompts ?? []).includes(
                          prompt.name,
                        )}
                        disabled={pending}
                        onChange={() =>
                          void updateSelectedEnvAssets('prompts', prompt.name)
                        }
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}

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
    </div>
  )
}
