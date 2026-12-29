/**
 * Borderless `Repositories` tab for `Project Settings`:
 * - `Connected Repositories`: flat hairline rows (folder icon + monospace path +
 *   default branch + `local` / `ssh · <host>` pill + remove, `+ Add repo`
 *   supporting local folder picker & remote SSH)
 * - Hairline divider -> `Worktree & Runtime` (`Worktree setup script`
 *   `.vela/worktree-setup.sh` + `Auto-sleep idle threads` toggle)
 */

import { Folder, Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { HerdrMachine } from '../../shared/herdr.ts'
import {
  DEFAULT_WORKTREE_SETUP_SCRIPT,
  type ProjectRecord,
  type ProjectRepo,
} from '../../shared/projects.ts'
import { isLocalProjectHostId } from '../../shared/remote-hosts.ts'
import { errorMessage } from '../errors.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { projectStyles } from './project-styles.ts'
import { updateProjectV2 } from './projects-actions.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import { projectRecordKey } from './projects-store.ts'
import { remoteHostDisplayLabel } from './remote-hosts-store.ts'

export function ProjectSettingsReposTab({
  project,
  machines = [],
}: {
  project: ProjectRecord
  machines?: readonly HerdrMachine[]
}) {
  const { t } = useI18n()
  const projectKey = projectRecordKey(project)
  const isRemote = !isLocalProjectHostId(project.hostId)
  const remoteHostLabel = isRemote
    ? (remoteHostDisplayLabel(project.hostId, project.hostName) ??
      project.hostId ??
      '')
    : ''
  const [adding, setAdding] = useState(false)
  const [newPath, setNewPath] = useState('')
  const [newMachine, setNewMachine] = useState('__local__')
  const [newBranch, setNewBranch] = useState('main')
  const [setupScript, setSetupScript] = useState(project.worktreeSetupScript)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setSetupScript(project.worktreeSetupScript)
  }, [project.worktreeSetupScript])

  const remoteMachines = isRemote
    ? []
    : machines.filter((m) => Boolean(m.name.trim()))
  const hostOptions = [
    { value: '__local__', label: t('projects.v2.newProject.hostLocal') },
    ...remoteMachines.map((m) => ({ value: m.name, label: `ssh · ${m.name}` })),
  ]

  const savePatch = async (
    patch: Parameters<typeof updateProjectV2>[1],
  ): Promise<boolean> => {
    setError(null)
    setBusy(true)
    try {
      await updateProjectV2(projectKey, patch)
      return true
    } catch (cause) {
      setError(errorMessage(cause))
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleChooseFolder = async () => {
    if (isRemote) return
    try {
      const picked = await vela.chooseFolder()
      if (picked) {
        setNewPath(picked)
        setNewMachine('__local__')
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const handleAddRepo = async () => {
    const cleanPath = newPath.trim()
    if (!cleanPath || busy) return
    const nextRepo: ProjectRepo = {
      id: `repo-${Date.now()}`,
      path: cleanPath,
      machine: isRemote || newMachine === '__local__' ? null : newMachine,
      defaultBranch: newBranch.trim() || 'main',
    }
    const ok = await savePatch({ repos: [...project.repos, nextRepo] })
    if (!ok) return
    setNewPath('')
    setNewMachine('__local__')
    setNewBranch('main')
    setAdding(false)
  }

  const handleRemoveRepo = (repoId: string) => {
    const nextRepos = project.repos.filter((item) => item.id !== repoId)
    void savePatch({ repos: nextRepos })
  }

  const commitSetupScript = () => {
    const clean = setupScript.trim()
    if (clean !== project.worktreeSetupScript) {
      void savePatch({ worktreeSetupScript: clean })
    }
  }

  return (
    <div data-settings-tab-panel="repositories">
      {error ? (
        <div
          className="mb-3 px-3 py-2 rounded-[9px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
          role="alert"
        >
          {error}
        </div>
      ) : null}

      <section className={styles.setSection}>
        <div className={styles.setSectionHead}>
          <div>
            <div className={styles.setSectionTitle}>
              {t('projects.v2.settings.reposTitle')}
            </div>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.reposDesc')}
            </div>
          </div>
          <button
            type="button"
            className={`${projectStyles.btnOutline} h-[30px] px-[11px] flex-none`}
            disabled={busy}
            data-settings-add-repo-btn="true"
            onClick={() => setAdding((prev) => !prev)}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('projects.v2.settings.repoAddButton')}</span>
          </button>
        </div>

        <Collapsible open={adding}>
          <div
            className="flex flex-col gap-2.5 py-3 border-y border-y-hairline"
            data-settings-add-repo-form="true"
          >
            <div className="flex items-center gap-2">
              <input
                type="text"
                className="flex-1 min-w-0 h-[34px] px-[11px] rounded-[9px] border border-paper-edge bg-canvas text-ink font-mono text-[12.5px] outline-none focus:border-border-strong"
                aria-label={t('projects.v2.settings.repoAddPathLabel')}
                placeholder={
                  isRemote
                    ? t('projects.v2.newProject.remoteRepoPathPlaceholder', {
                        host: remoteHostLabel,
                      })
                    : t('projects.v2.newProject.repoPathPlaceholder')
                }
                value={newPath}
                spellCheck={false}
                data-settings-add-repo-path="true"
                onChange={(e) => setNewPath(e.target.value)}
              />
              {!isRemote && newMachine === '__local__' ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-settings-repo-choose-folder="true"
                  onClick={() => void handleChooseFolder()}
                >
                  {t('nav.newProject.chooseFolder')}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {!isRemote ? (
                <div className="w-[160px]">
                  <Select
                    label={t('projects.v2.newProject.hostAria')}
                    value={newMachine}
                    options={hostOptions}
                    onChange={setNewMachine}
                  />
                </div>
              ) : null}
              <input
                type="text"
                className="w-[140px] h-[32px] px-2.5 rounded-[8px] border border-paper-edge bg-canvas text-ink font-mono text-[12px] outline-none focus:border-border-strong"
                aria-label={t('projects.v2.settings.repoAddBranchLabel')}
                value={newBranch}
                spellCheck={false}
                onChange={(e) => setNewBranch(e.target.value)}
              />
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setAdding(false)}
                >
                  {t('common.action.cancel')}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={!newPath.trim() || busy}
                  data-settings-add-repo-submit="true"
                  onClick={() => void handleAddRepo()}
                >
                  {t('projects.v2.settings.repoAddConfirm')}
                </Button>
              </div>
            </div>
          </div>
        </Collapsible>

        {project.repos.length === 0 ? (
          <div className="py-2 text-[12.5px] text-subtle">
            {t('projects.v2.settings.repoEmpty')}
          </div>
        ) : (
          <div className={styles.setFlatList}>
            {project.repos.map((repo) => (
              <div
                key={repo.id}
                className={styles.setFlatRow}
                data-settings-repo-row={repo.id}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Folder
                    size={15}
                    className="text-muted flex-none"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <div
                      className="font-mono text-[13px] font-medium text-ink truncate"
                      title={repo.path}
                    >
                      {formatHerdrCwd(repo.path)}
                    </div>
                    <div className={styles.setRowDesc}>
                      {t('projects.v2.settings.repoDefaultBranch', {
                        branch: repo.defaultBranch,
                      })}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 flex-none">
                  <span className={styles.hostPill}>
                    {repo.machine
                      ? `ssh · ${repo.machine}`
                      : isRemote
                        ? remoteHostLabel
                        : t('projects.v2.settings.repoHostLocal')}
                  </span>
                  <button
                    type="button"
                    className={projectStyles.iconBtn}
                    disabled={busy}
                    aria-label={t('projects.v2.settings.repoRemoveAria', {
                      path: repo.path,
                    })}
                    data-settings-repo-remove={repo.id}
                    onClick={() => handleRemoveRepo(repo.id)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={styles.setSection}>
        <div className={styles.setSectionTitle}>
          {t('projects.v2.settings.worktreeRuntimeTitle')}
        </div>

        <div className={styles.setRow}>
          <div className={styles.setRowInfo}>
            <label
              htmlFor="settings-v2-setup-script"
              className={styles.setRowTitle}
            >
              {t('projects.v2.settings.setupScriptTitle')}
            </label>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.setupScriptDesc')}
            </div>
          </div>
          <input
            id="settings-v2-setup-script"
            type="text"
            className={`${styles.setInput} font-mono text-[12px]`}
            value={setupScript}
            placeholder={DEFAULT_WORKTREE_SETUP_SCRIPT}
            disabled={busy}
            spellCheck={false}
            data-settings-setup-script="true"
            onChange={(e) => setSetupScript(e.target.value)}
            onBlur={commitSetupScript}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitSetupScript()
              }
            }}
          />
        </div>

        <div className={styles.setRow}>
          <div className={styles.setRowInfo}>
            <div className={styles.setRowTitle}>
              {t('projects.v2.settings.autoSleepTitle')}
            </div>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.autoSleepDesc')}
            </div>
          </div>
          <Switch
            checked={project.autoSleepIdleThreads}
            disabled={busy}
            aria-label={t('projects.v2.settings.autoSleepTitle')}
            data-settings-autosleep-toggle="true"
            onCheckedChange={(checked) =>
              void savePatch({ autoSleepIdleThreads: checked })
            }
          />
        </div>
      </section>
    </div>
  )
}
