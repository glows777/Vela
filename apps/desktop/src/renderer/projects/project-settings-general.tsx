/**
 * Borderless `General` tab for `Project Settings`:
 * - `Name` (`248px`), `Goal` (multiline + `char / 8,000`)
 * - Hairline divider -> `Models & Engines` (`Coordinator` + `Default thread`)
 * - Hairline divider -> `Project-to-Project Messaging` (toggle + bilateral grants ONLY when count > 0)
 * - Hairline divider -> `Archive project` & `Delete project` (vermilion outline button)
 *
 * ANTI-REGRESSION #4: ZERO nested gray card boxes!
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
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Switch } from '../ui/switch.tsx'
import { ProjectEngineModelPicker } from './project-engine-picker.tsx'
import { projectStyles } from './project-styles.ts'
import { archiveProjectV2, updateProjectV2 } from './projects-actions.ts'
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setName(project.name)
    setGoal(project.goal)
    setError(null)
  }, [project.name, project.goal])

  const runUpdate = async (
    patch: Parameters<typeof updateProjectV2>[1],
    reloadAfter = false,
  ) => {
    setError(null)
    setBusy(true)
    try {
      await updateProjectV2(projectKey, patch)
      if (reloadAfter) await loadProjectDetail(projectKey)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const commitName = () => {
    const clean = name.trim()
    if (!clean) {
      setName(project.name)
      return
    }
    if (clean !== project.name) void runUpdate({ name: clean })
  }

  const commitGoal = () => {
    const bounded = goal.slice(0, PROJECT_GOAL_MAX_CHARS)
    if (bounded !== project.goal) void runUpdate({ goal: bounded })
  }

  const handleToggleP2P = (enabled: boolean) => {
    void runUpdate({ p2pEnabled: enabled }, true)
  }

  const handleRevokeGrant = async (grant: P2PGrant) => {
    setError(null)
    setBusy(true)
    try {
      await revokeProjectP2PGrant(
        formatProjectKey(project.hostId, grant.projects[0]),
        formatProjectKey(project.hostId, grant.projects[1]),
      )
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleArchive = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await archiveProjectV2(projectKey)
      onArchived(projectKey)
    } catch (cause) {
      setError(errorMessage(cause))
      setBusy(false)
    }
  }

  return (
    <div data-settings-tab-panel="general">
      {error ? (
        <div
          className="mb-3 px-3 py-2 rounded-[9px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
          role="alert"
        >
          {error}
        </div>
      ) : null}

      <section className={styles.setSection}>
        <div className={styles.setRow}>
          <div className={styles.setRowInfo}>
            <label htmlFor="settings-v2-name" className={styles.setRowTitle}>
              {t('projects.v2.settings.nameTitle')}
            </label>
          </div>
          <input
            id="settings-v2-name"
            type="text"
            className={styles.setInput}
            value={name}
            disabled={busy}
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
        </div>

        <div className={styles.setFieldBlock}>
          <div>
            <label htmlFor="settings-v2-goal" className={styles.setRowTitle}>
              {t('projects.v2.settings.goalTitle')}
            </label>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.goalDesc')}
            </div>
          </div>
          <textarea
            id="settings-v2-goal"
            className={styles.setTextarea}
            value={goal}
            maxLength={PROJECT_GOAL_MAX_CHARS}
            disabled={busy}
            placeholder={t('projects.v2.settings.goalPlaceholder')}
            data-settings-goal-input="true"
            onChange={(e) => setGoal(e.target.value)}
            onBlur={commitGoal}
          />
          <div className={styles.setCharCount} data-settings-goal-count="true">
            {t('projects.v2.settings.charCount', {
              count: goal.length.toLocaleString(),
              max: PROJECT_GOAL_MAX_CHARS.toLocaleString(),
            })}
          </div>
        </div>
      </section>

      <section className={styles.setSection}>
        <div className={styles.setSectionTitle}>
          {t('projects.v2.settings.modelsTitle')}
        </div>

        <div className={styles.setRow}>
          <div className={styles.setRowInfo}>
            <div className={styles.setRowTitle}>
              {t('projects.v2.settings.coordinatorTitle')}
            </div>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.coordinatorDesc')}
            </div>
          </div>
          <ProjectEngineModelPicker
            roleId="coordinator"
            value={project.engineDefaults.coordinator}
            herdrSnapshot={herdrSnapshot}
            disabled={busy}
            onChange={(coordinator) =>
              void runUpdate({ engineDefaults: { coordinator } })
            }
          />
        </div>

        <div className={styles.setRow}>
          <div className={styles.setRowInfo}>
            <div className={styles.setRowTitle}>
              {t('projects.v2.settings.defaultThreadTitle')}
            </div>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.defaultThreadDesc')}
            </div>
          </div>
          <ProjectEngineModelPicker
            roleId="defaultThread"
            value={project.engineDefaults.defaultThread}
            herdrSnapshot={herdrSnapshot}
            disabled={busy}
            onChange={(defaultThread) =>
              void runUpdate({ engineDefaults: { defaultThread } })
            }
          />
        </div>
      </section>

      <section className={styles.setSection}>
        <div className={styles.setSectionTitle}>
          {t('projects.v2.settings.p2pTitle')}
        </div>
        <div className={styles.setRow}>
          <div className={styles.setRowInfo}>
            <div className={styles.setRowTitle}>
              {t('projects.v2.settings.p2pToggleTitle')}
            </div>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.p2pDesc')}
            </div>
          </div>
          <Switch
            checked={project.p2pEnabled}
            disabled={busy}
            aria-label={t('projects.v2.settings.p2pToggleTitle')}
            data-settings-p2p-toggle="true"
            onCheckedChange={handleToggleP2P}
          />
        </div>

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
                    aria-label={t('projects.v2.settings.p2pRevokeAria', {
                      project: peerName,
                    })}
                    data-settings-p2p-revoke={peerSlug}
                    disabled={busy}
                    onClick={() => void handleRevokeGrant(grant)}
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
        <div className={styles.setRow}>
          <div className={styles.setRowInfo}>
            <div className={styles.setRowTitle}>
              {t('projects.v2.settings.archiveTitle')}
            </div>
            <div className={styles.setRowDesc}>
              {t('projects.v2.settings.archiveDesc')}
            </div>
          </div>
          <button
            type="button"
            className={`${projectStyles.btnOutline} h-[32px] px-[13px]`}
            disabled={busy}
            data-settings-archive-btn="true"
            onClick={() => void handleArchive()}
          >
            {t('projects.v2.settings.archiveButton')}
          </button>
        </div>

        {!isRemote ? (
          <div className={styles.setRow}>
            <div className={styles.setRowInfo}>
              <div className={styles.setRowTitle}>
                {t('projects.v2.settings.deleteTitle')}
              </div>
              <div className={styles.setRowDesc}>
                {t('projects.v2.settings.deleteDesc')}
              </div>
            </div>
            <button
              type="button"
              className={styles.btnDangerOutline}
              disabled={busy}
              data-settings-delete-btn="true"
              onClick={onRequestDelete}
            >
              {t('projects.v2.settings.deleteButton')}
            </button>
          </div>
        ) : null}
      </section>
    </div>
  )
}
