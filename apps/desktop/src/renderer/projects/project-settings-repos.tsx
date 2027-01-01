/**
 * Borderless `Repositories` tab for `Project Settings`:
 * Connected Repositories + Worktree & Runtime settings.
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
import { formatHerdrCwd } from '../conversation-chrome/helpers.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import {
  ProjectErrorAlert,
  ProjectSettingsRow,
  useProjectDialogAsync,
} from './project-dialog-footer.tsx'
import { projectStyles } from './project-styles.ts'
import { updateProject } from './projects-actions.ts'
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
  const action = useProjectDialogAsync()

  useEffect(() => {
    setSetupScript(project.worktreeSetupScript)
  }, [project.worktreeSetupScript])

  const hostOptions = [
    { value: '__local__', label: t('projects.newProject.hostLocal') },
    ...(isRemote ? [] : machines)
      .filter((m) => Boolean(m.name.trim()))
      .map((m) => ({ value: m.name, label: `ssh · ${m.name}` })),
  ]

  const savePatch = (patch: Parameters<typeof updateProject>[1]) =>
    action.run(async () => {
      await updateProject(projectKey, patch)
      return true
    })

  const handleChooseFolder = async () => {
    if (isRemote) return
    try {
      const picked = await vela.chooseFolder()
      if (picked) {
        setNewPath(picked)
        setNewMachine('__local__')
      }
    } catch (cause) {
      action.setError(errorMessage(cause))
    }
  }

  const handleAddRepo = async () => {
    const cleanPath = newPath.trim()
    if (!cleanPath || action.pending) return
    const nextRepo: ProjectRepo = {
      id: `repo-${Date.now()}`,
      path: cleanPath,
      machine: isRemote || newMachine === '__local__' ? null : newMachine,
      defaultBranch: newBranch.trim() || 'main',
    }
    if (!(await savePatch({ repos: [...project.repos, nextRepo] }))) return
    setNewPath('')
    setNewMachine('__local__')
    setNewBranch('main')
    setAdding(false)
  }

  const commitSetupScript = () => {
    const clean = setupScript.trim()
    if (clean !== project.worktreeSetupScript) {
      void savePatch({ worktreeSetupScript: clean })
    }
  }

  return (
    <div data-settings-tab-panel="repositories">
      <ProjectErrorAlert message={action.error} className="mb-3" />

      <section className={styles.setSection}>
        <div className={styles.setSectionHead}>
          <div>
            <div className={styles.setSectionTitle}>
              {t('projects.settings.reposTitle')}
            </div>
            <div className={styles.setRowDesc}>
              {t('projects.settings.reposDesc')}
            </div>
          </div>
          <button
            type="button"
            className={`${projectStyles.btnOutline} h-[30px] px-[11px] flex-none`}
            disabled={action.pending}
            data-settings-add-repo-btn="true"
            onClick={() => setAdding((prev) => !prev)}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('projects.settings.repoAddButton')}</span>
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
                aria-label={t('projects.settings.repoAddPathLabel')}
                placeholder={
                  isRemote
                    ? t('projects.newProject.remoteRepoPathPlaceholder', {
                        host: remoteHostLabel,
                      })
                    : t('projects.newProject.repoPathPlaceholder')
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
                    label={t('projects.newProject.hostAria')}
                    value={newMachine}
                    options={hostOptions}
                    onChange={setNewMachine}
                  />
                </div>
              ) : null}
              <input
                type="text"
                className="w-[140px] h-[32px] px-2.5 rounded-[8px] border border-paper-edge bg-canvas text-ink font-mono text-[12px] outline-none focus:border-border-strong"
                aria-label={t('projects.settings.repoAddBranchLabel')}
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
                  disabled={!newPath.trim() || action.pending}
                  data-settings-add-repo-submit="true"
                  onClick={() => void handleAddRepo()}
                >
                  {t('projects.settings.repoAddConfirm')}
                </Button>
              </div>
            </div>
          </div>
        </Collapsible>

        {project.repos.length === 0 ? (
          <div className="py-2 text-[12.5px] text-subtle">
            {t('projects.settings.repoEmpty')}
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
                      {t('projects.settings.repoDefaultBranch', {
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
                        : t('projects.settings.repoHostLocal')}
                  </span>
                  <button
                    type="button"
                    className={projectStyles.iconBtn}
                    disabled={action.pending}
                    aria-label={t('projects.settings.repoRemoveAria', {
                      path: repo.path,
                    })}
                    data-settings-repo-remove={repo.id}
                    onClick={() =>
                      void savePatch({
                        repos: project.repos.filter((i) => i.id !== repo.id),
                      })
                    }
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
          {t('projects.settings.worktreeRuntimeTitle')}
        </div>

        <ProjectSettingsRow
          title={t('projects.settings.setupScriptTitle')}
          desc={t('projects.settings.setupScriptDesc')}
          htmlFor="settings-setup-script"
        >
          <input
            id="settings-setup-script"
            type="text"
            className={`${styles.setInput} font-mono text-[12px]`}
            value={setupScript}
            placeholder={DEFAULT_WORKTREE_SETUP_SCRIPT}
            disabled={action.pending}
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
        </ProjectSettingsRow>

        <ProjectSettingsRow
          title={t('projects.settings.autoSleepTitle')}
          desc={t('projects.settings.autoSleepDesc')}
        >
          <Switch
            checked={project.autoSleepIdleThreads}
            disabled={action.pending}
            aria-label={t('projects.settings.autoSleepTitle')}
            data-settings-autosleep-toggle="true"
            onCheckedChange={(autoSleepIdleThreads) =>
              void savePatch({ autoSleepIdleThreads })
            }
          />
        </ProjectSettingsRow>
      </section>
    </div>
  )
}
