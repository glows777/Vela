/**
 * Borderless `General` tab for `Project Settings`:
 * Name, Goal, Models & Engines, Project-to-Project Messaging, Archive & Delete.
 */

import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import {
  type P2PGrant,
  PROJECT_GOAL_MAX_CHARS,
  type ProjectRecord,
} from '../../shared/projects.ts'
import {
  formatProjectKey,
  isLocalProjectHostId,
  type ProjectKey,
} from '../../shared/remote-hosts.ts'
import { useI18n } from '../i18n.tsx'
import { Switch } from '../ui/switch.tsx'
import {
  ProjectErrorAlert,
  ProjectSettingsRow,
  useProjectDialogAsync,
} from './project-dialog-footer.tsx'
import { ProjectEngineModelPicker } from './project-engine-picker.tsx'
import { projectStyles } from './project-styles.ts'
import { archiveProject, updateProject } from './projects-actions.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import { revokeProjectP2PGrant } from './projects-resources-actions.ts'
import { loadProjectDetail, projectRecordKey } from './projects-store.ts'

export function ProjectSettingsGeneralTab({
  project,
  p2pGrants,
  projectNameBySlug,
  herdrSnapshot,
  onRequestDelete,
  onArchived,
}: {
  project: ProjectRecord
  p2pGrants: readonly P2PGrant[]
  projectNameBySlug: ReadonlyMap<string, string>
  herdrSnapshot?: HerdrSnapshot
  onRequestDelete: () => void
  onArchived: (projectKey: ProjectKey) => void
}) {
  const { t } = useI18n()
  const projectKey = projectRecordKey(project)
  const isRemote = !isLocalProjectHostId(project.hostId)
  const [name, setName] = useState(project.name)
  const [goal, setGoal] = useState(project.goal)
  const action = useProjectDialogAsync()

  useEffect(() => {
    setName(project.name)
    setGoal(project.goal)
    action.setError('')
  }, [project.name, project.goal, action.setError])

  const runUpdate = (
    patch: Parameters<typeof updateProject>[1],
    reloadAfter = false,
  ) =>
    void action.run(async () => {
      await updateProject(projectKey, patch)
      if (reloadAfter) await loadProjectDetail(projectKey)
    })

  const commitName = () => {
    const clean = name.trim()
    if (!clean) setName(project.name)
    else if (clean !== project.name) runUpdate({ name: clean })
  }

  const commitGoal = () => {
    const bounded = goal.slice(0, PROJECT_GOAL_MAX_CHARS)
    if (bounded !== project.goal) runUpdate({ goal: bounded })
  }

  return (
    <div data-settings-tab-panel="general">
      <ProjectErrorAlert message={action.error} className="mb-3" />

      <section className={styles.setSection}>
        <ProjectSettingsRow
          title={t('projects.settings.nameTitle')}
          htmlFor="settings-name"
        >
          <input
            id="settings-name"
            type="text"
            className={styles.setInput}
            value={name}
            disabled={action.pending}
            data-settings-name-input="true"
            onChange={(e) => setName(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitName()
              }
            }}
          />
        </ProjectSettingsRow>

        <div className={styles.setFieldBlock}>
          <div>
            <label htmlFor="settings-goal" className={styles.setRowTitle}>
              {t('projects.settings.goalTitle')}
            </label>
            <div className={styles.setRowDesc}>
              {t('projects.settings.goalDesc')}
            </div>
          </div>
          <textarea
            id="settings-goal"
            className={styles.setTextarea}
            value={goal}
            maxLength={PROJECT_GOAL_MAX_CHARS}
            disabled={action.pending}
            placeholder={t('projects.settings.goalPlaceholder')}
            data-settings-goal-input="true"
            onChange={(e) => setGoal(e.target.value)}
            onBlur={commitGoal}
          />
          <div className={styles.setCharCount} data-settings-goal-count="true">
            {t('projects.settings.charCount', {
              count: goal.length.toLocaleString(),
              max: PROJECT_GOAL_MAX_CHARS.toLocaleString(),
            })}
          </div>
        </div>
      </section>

      <section className={styles.setSection}>
        <div className={styles.setSectionTitle}>
          {t('projects.settings.modelsTitle')}
        </div>

        <ProjectSettingsRow
          title={t('projects.settings.coordinatorTitle')}
          desc={t('projects.settings.coordinatorDesc')}
        >
          <ProjectEngineModelPicker
            roleId="coordinator"
            value={project.engineDefaults.coordinator}
            herdrSnapshot={herdrSnapshot}
            disabled={action.pending}
            onChange={(coordinator) =>
              runUpdate({ engineDefaults: { coordinator } })
            }
          />
        </ProjectSettingsRow>

        <ProjectSettingsRow
          title={t('projects.settings.defaultThreadTitle')}
          desc={t('projects.settings.defaultThreadDesc')}
        >
          <ProjectEngineModelPicker
            roleId="defaultThread"
            value={project.engineDefaults.defaultThread}
            herdrSnapshot={herdrSnapshot}
            disabled={action.pending}
            onChange={(defaultThread) =>
              runUpdate({ engineDefaults: { defaultThread } })
            }
          />
        </ProjectSettingsRow>
      </section>

      <section className={styles.setSection}>
        <div className={styles.setSectionTitle}>
          {t('projects.settings.p2pTitle')}
        </div>
        <ProjectSettingsRow
          title={t('projects.settings.p2pToggleTitle')}
          desc={t('projects.settings.p2pDesc')}
        >
          <Switch
            checked={project.p2pEnabled}
            disabled={action.pending}
            aria-label={t('projects.settings.p2pToggleTitle')}
            data-settings-p2p-toggle="true"
            onCheckedChange={(p2pEnabled) => runUpdate({ p2pEnabled }, true)}
          />
        </ProjectSettingsRow>

        {p2pGrants.length > 0 ? (
          <div
            className="flex flex-wrap gap-2 pt-0.5"
            data-settings-p2p-grants="true"
          >
            {p2pGrants.map((grant) => {
              const peerSlug =
                grant.projects[0] === project.slug
                  ? grant.projects[1]
                  : grant.projects[0]
              const peerName = projectNameBySlug.get(peerSlug) ?? peerSlug
              return (
                <span
                  key={grant.key}
                  className={styles.pairPill}
                  data-settings-p2p-grant={peerSlug}
                >
                  <span>
                    {project.name} ↔ {peerName}
                  </span>
                  <button
                    type="button"
                    className="grid place-items-center size-[18px] p-0 border-0 rounded-[5px] bg-transparent text-muted hover:bg-sidebar-hover hover:text-ink"
                    aria-label={t('projects.settings.p2pRevokeAria', {
                      project: peerName,
                    })}
                    data-settings-p2p-revoke={peerSlug}
                    disabled={action.pending}
                    onClick={() =>
                      void action.run(() =>
                        revokeProjectP2PGrant(
                          formatProjectKey(project.hostId, grant.projects[0]),
                          formatProjectKey(project.hostId, grant.projects[1]),
                        ),
                      )
                    }
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              )
            })}
          </div>
        ) : null}
      </section>

      <section className={styles.setSection}>
        <ProjectSettingsRow
          title={t('projects.settings.archiveTitle')}
          desc={t('projects.settings.archiveDesc')}
        >
          <button
            type="button"
            className={`${projectStyles.btnOutline} h-[32px] px-[13px]`}
            disabled={action.pending}
            data-settings-archive-btn="true"
            onClick={() =>
              void action.run(async () => {
                await archiveProject(projectKey)
                onArchived(projectKey)
              })
            }
          >
            {t('projects.settings.archiveButton')}
          </button>
        </ProjectSettingsRow>

        {!isRemote ? (
          <ProjectSettingsRow
            title={t('projects.settings.deleteTitle')}
            desc={t('projects.settings.deleteDesc')}
          >
            <button
              type="button"
              className={styles.btnDangerOutline}
              disabled={action.pending}
              data-settings-delete-btn="true"
              onClick={onRequestDelete}
            >
              {t('projects.settings.deleteButton')}
            </button>
          </ProjectSettingsRow>
        ) : null}
      </section>
    </div>
  )
}
