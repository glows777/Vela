/**
 * Skill and Shared Artifact plugin sections for `Settings › Integrations`.
 */

import type { MessageKey, TranslateFn } from '../../shared/i18n/index.ts'
import type {
  IntegrationsSnapshot,
  IntegrationsUpdateItemResult,
  IntelligentUiEngineState,
  IntelligentUiSkillAction,
  IntelligentUiSkillReasonCode,
  IntelligentUiSkillSnapshot,
  IntelligentUiSkillTarget,
  ManagedSkillId,
} from '../../shared/integrations.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsAgentIntegration,
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { styles } from './settings-page-styles.ts'

type StaticSkillReasonCode = Exclude<
  IntelligentUiSkillReasonCode,
  'linked_shared' | 'native_shared' | 'shared_blocked'
>

type StaticSkillReasonMessageKey = Exclude<
  Extract<MessageKey, `settings.integrations.skill.reason.${string}`>,
  | 'settings.integrations.skill.reason.linkedShared'
  | 'settings.integrations.skill.reason.nativeShared'
  | 'settings.integrations.skill.reason.sharedBlocked'
>

const STATIC_SKILL_REASON_KEYS: Record<
  StaticSkillReasonCode,
  StaticSkillReasonMessageKey
> = {
  unsafe_parent: 'settings.integrations.skill.reason.unsafeParent',
  inspect_failed: 'settings.integrations.skill.reason.inspectFailed',
  unmanaged_entry: 'settings.integrations.skill.reason.unmanagedEntry',
  missing_skill_file: 'settings.integrations.skill.reason.missingSkillFile',
  unreadable_dir: 'settings.integrations.skill.reason.unreadableDir',
  locally_modified: 'settings.integrations.skill.reason.locallyModified',
  extra_files: 'settings.integrations.skill.reason.extraFiles',
  external_current: 'settings.integrations.skill.reason.externalCurrent',
  external_outdated: 'settings.integrations.skill.reason.externalOutdated',
  external_unavailable:
    'settings.integrations.skill.reason.externalUnavailable',
  shared_outdated: 'settings.integrations.skill.reason.sharedOutdated',
  linked_outdated: 'settings.integrations.skill.reason.linkedOutdated',
  linked_external_outdated:
    'settings.integrations.skill.reason.linkedExternalOutdated',
  external_symlink_current:
    'settings.integrations.skill.reason.externalSymlinkCurrent',
  external_symlink_outdated:
    'settings.integrations.skill.reason.externalSymlinkOutdated',
  external_symlink_unmanaged:
    'settings.integrations.skill.reason.externalSymlinkUnmanaged',
}

export type IntegrationBadgeTone = 'positive' | 'attention' | 'neutral'

export function integrationBadgeClass(tone: IntegrationBadgeTone): string {
  if (tone === 'positive') return cn(styles.badge, styles.badgeDefault)
  if (tone === 'attention') {
    return cn(styles.badge, 'bg-accent-soft text-accent-ink')
  }
  return styles.badge
}

/** Resolves an `updateAll` result entry to a localized human label without leaking raw IDs. */
export function formatUpdateItemLabel(
  entry: IntegrationsUpdateItemResult,
  snapshot: IntegrationsSnapshot,
  t: TranslateFn,
): string {
  const sep = entry.id.indexOf(':')
  const suffix = sep >= 0 ? entry.id.slice(sep + 1) : entry.id
  if (
    entry.category === 'intelligent-ui' ||
    entry.category === 'vela-project'
  ) {
    const skillSnapshot =
      entry.category === 'vela-project'
        ? snapshot.velaProject
        : snapshot.intelligentUi
    if (suffix === 'shared') {
      return entry.category === 'vela-project'
        ? t('settings.integrations.projectSkill.sharedLabel')
        : t('settings.integrations.skill.sharedTitle')
    }
    return (
      skillSnapshot.engines.find((item) => item.id === suffix)?.title ?? suffix
    )
  }
  if (entry.category === 'hooks') {
    if (suffix === 'agy') {
      return t('settings.integrations.hooks.agyTitle', { agy: 'agy' })
    }
    if (suffix === 'claude') {
      return t('settings.integrations.hooks.claudeExternalTitle')
    }
    if (suffix === 'codex') {
      return t('settings.integrations.hooks.codexExternalTitle')
    }
    return suffix
  }
  return (
    snapshot.openArtifacts.agents.find((item) => item.id === suffix)?.title ??
    suffix
  )
}

function describeSkillReason(
  code: IntelligentUiSkillReasonCode | undefined,
  skillId: ManagedSkillId,
  t: TranslateFn,
): string | null {
  if (!code) return null
  if (code === 'linked_shared') {
    return t('settings.integrations.skill.reason.linkedShared', {
      skill: skillId,
    })
  }
  if (code === 'native_shared') {
    return t('settings.integrations.skill.reason.nativeShared', {
      skill: skillId,
    })
  }
  if (code === 'shared_blocked') {
    return t('settings.integrations.skill.reason.sharedBlocked', {
      skill: skillId,
    })
  }
  return t(STATIC_SKILL_REASON_KEYS[code])
}

function describeSkillBadge(
  state: IntelligentUiEngineState,
  t: TranslateFn,
): { label: string; tone: IntegrationBadgeTone } {
  switch (state) {
    case 'installed':
      return {
        label: t('settings.integrations.skill.badgeInstalled'),
        tone: 'positive',
      }
    case 'native':
      return {
        label: t('settings.integrations.skill.badgeNative'),
        tone: 'positive',
      }
    case 'linked':
      return {
        label: t('settings.integrations.skill.badgeLinked'),
        tone: 'positive',
      }
    case 'outdated':
      return {
        label: t('settings.integrations.skill.badgeOutdated'),
        tone: 'attention',
      }
    case 'external_current':
      return {
        label: t('settings.integrations.skill.badgeExternalCurrent'),
        tone: 'neutral',
      }
    case 'external_outdated':
      return {
        label: t('settings.integrations.skill.badgeExternalOutdated'),
        tone: 'neutral',
      }
    case 'unmanaged':
      return {
        label: t('settings.integrations.skill.badgeUnmanaged'),
        tone: 'neutral',
      }
    default:
      return {
        label: t('settings.integrations.skill.badgeAbsent'),
        tone: 'neutral',
      }
  }
}

function describeOpenArtifactsBadge(
  agent: OpenArtifactsAgentIntegration,
  t: TranslateFn,
): { label: string; tone: IntegrationBadgeTone } {
  switch (agent.state) {
    case 'installed':
      return {
        label: agent.version
          ? t('settings.artifacts.badgeInstalledVersion', {
              version: agent.version,
            })
          : t('settings.artifacts.badgeInstalled'),
        tone: 'positive',
      }
    case 'outdated':
      return {
        label: agent.version
          ? t('settings.artifacts.badgeOutdatedVersion', {
              version: agent.version,
            })
          : t('settings.artifacts.badgeOutdated'),
        tone: 'attention',
      }
    case 'broken':
      return {
        label: t('settings.artifacts.badgeBroken'),
        tone: 'attention',
      }
    case 'not_found':
      return {
        label: t('settings.artifacts.badgeNotDetected'),
        tone: 'neutral',
      }
    default:
      return {
        label: t('settings.artifacts.badgeNotInstalled'),
        tone: 'neutral',
      }
  }
}

function describeOpenArtifactsSub(
  agent: OpenArtifactsAgentIntegration,
  t: TranslateFn,
): string {
  if (agent.note) return agent.note
  if (!agent.found) return t('settings.artifacts.agentNotDetected')
  return agent.id === 'vela'
    ? t('settings.artifacts.agentVelaSkill')
    : t('settings.artifacts.agentPlugin')
}

function SkillActionButtons({
  skillId,
  target,
  path,
  actions,
  busyKey,
  anyBusy,
  onAction,
  onRequestReplace,
  t,
}: {
  skillId: ManagedSkillId
  target: IntelligentUiSkillTarget
  path: string
  actions: readonly IntelligentUiSkillAction[]
  busyKey: string | null
  anyBusy: boolean
  onAction: (
    target: IntelligentUiSkillTarget,
    action: IntelligentUiSkillAction,
  ) => void
  onRequestReplace: (
    target: IntelligentUiSkillTarget,
    path: string,
    trigger: HTMLButtonElement | null,
  ) => void
  t: TranslateFn
}) {
  if (actions.length === 0) return null
  return (
    <div className={styles.rowActions}>
      {actions.includes('install') ? (
        <Button
          variant="secondary"
          size="sm"
          loading={busyKey === `skill:${skillId}:${target}:install`}
          disabled={anyBusy}
          onClick={() => onAction(target, 'install')}
        >
          {t('settings.artifacts.install')}
        </Button>
      ) : null}
      {actions.includes('update') ? (
        <Button
          variant="primary"
          size="sm"
          loading={busyKey === `skill:${skillId}:${target}:update`}
          disabled={anyBusy}
          onClick={() => onAction(target, 'update')}
        >
          {t('settings.artifacts.update')}
        </Button>
      ) : null}
      {actions.includes('replace') ? (
        <Button
          variant="secondary"
          size="sm"
          loading={busyKey === `skill:${skillId}:${target}:replace`}
          disabled={anyBusy}
          onClick={(event) =>
            onRequestReplace(target, path, event.currentTarget)
          }
        >
          {t('settings.integrations.skill.replace')}
        </Button>
      ) : null}
      {actions.includes('remove') ? (
        <Button
          variant="ghost"
          size="sm"
          loading={busyKey === `skill:${skillId}:${target}:remove`}
          disabled={anyBusy}
          onClick={() => onAction(target, 'remove')}
        >
          {t('common.action.remove')}
        </Button>
      ) : null}
    </div>
  )
}

export function ManagedSkillSection({
  skillId = 'intelligent-ui',
  snapshot,
  busyKey,
  anyBusy,
  onAction,
  onRequestReplace,
  t,
}: {
  skillId?: ManagedSkillId
  snapshot: IntelligentUiSkillSnapshot
  busyKey: string | null
  anyBusy: boolean
  onAction: (
    target: IntelligentUiSkillTarget,
    action: IntelligentUiSkillAction,
  ) => void
  onRequestReplace: (
    target: IntelligentUiSkillTarget,
    path: string,
    trigger: HTMLButtonElement | null,
  ) => void
  t: TranslateFn
}) {
  const isProjectSkill = skillId === 'vela-project'
  const groupTitle = isProjectSkill
    ? t('settings.integrations.projectSkill.group')
    : t('settings.integrations.skill.group')
  const groupDesc = isProjectSkill
    ? t('settings.integrations.projectSkill.desc')
    : t('settings.integrations.skill.desc')
  const unavailableText = isProjectSkill
    ? t('settings.integrations.projectSkill.unavailable')
    : t('settings.integrations.skill.unavailable')
  const sharedBadge = describeSkillBadge(snapshot.shared.state, t)
  const sharedReason =
    describeSkillReason(snapshot.shared.reasonCode, skillId, t) ??
    t('settings.integrations.skill.sharedDefaultDesc')

  return (
    <>
      <p className={styles.groupLabel}>{groupTitle}</p>
      <p className={cn(styles.cardSub, 'm-0 pl-[2px]')}>{groupDesc}</p>
      <div
        data-integrations-skill={skillId}
        data-integrations-intelligent-ui={
          skillId === 'intelligent-ui' ? 'true' : undefined
        }
        data-integrations-vela-project={
          skillId === 'vela-project' ? 'true' : undefined
        }
        className={styles.card}
      >
        {!snapshot.available ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {snapshot.error || unavailableText}
            </span>
          </div>
        ) : (
          <>
            <div
              data-skill-id={skillId}
              data-skill-target="shared"
              className={styles.cardRow}
            >
              <div className={styles.cardMain}>
                <div className={styles.cardTitle}>
                  <span>{t('settings.integrations.skill.sharedTitle')}</span>
                  <span
                    data-skill-state={snapshot.shared.state}
                    className={integrationBadgeClass(sharedBadge.tone)}
                  >
                    {sharedBadge.label}
                  </span>
                  {snapshot.bundledShortHash ? (
                    <span className={cn(styles.badge, 'font-mono')}>
                      {snapshot.bundledShortHash}
                    </span>
                  ) : null}
                </div>
                <code className={cn(styles.monoPath, 'selectable')}>
                  {snapshot.shared.path}
                </code>
                <span className={styles.cardSub}>{sharedReason}</span>
              </div>
              <SkillActionButtons
                skillId={skillId}
                target="shared"
                path={snapshot.shared.path}
                actions={snapshot.shared.actions}
                busyKey={busyKey}
                anyBusy={anyBusy}
                onAction={onAction}
                onRequestReplace={onRequestReplace}
                t={t}
              />
            </div>

            {snapshot.engines.map((engine) => {
              const badge = describeSkillBadge(engine.state, t)
              const reason = describeSkillReason(engine.reasonCode, skillId, t)
              return (
                <div
                  key={engine.id}
                  data-skill-id={skillId}
                  data-skill-target={engine.id}
                  className={styles.cardRow}
                >
                  <div className={styles.cardMain}>
                    <div className={styles.cardTitle}>
                      <span>{engine.title}</span>
                      <span
                        data-skill-state={engine.state}
                        className={integrationBadgeClass(badge.tone)}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <code className={cn(styles.monoPath, 'selectable')}>
                      {engine.path}
                    </code>
                    {reason ? (
                      <span className={styles.cardSub}>{reason}</span>
                    ) : null}
                  </div>
                  <SkillActionButtons
                    skillId={skillId}
                    target={engine.id}
                    path={
                      engine.reasonCode === 'linked_external_outdated'
                        ? snapshot.shared.path
                        : engine.path
                    }
                    actions={engine.actions}
                    busyKey={busyKey}
                    anyBusy={anyBusy}
                    onAction={onAction}
                    onRequestReplace={onRequestReplace}
                    t={t}
                  />
                </div>
              )
            })}
          </>
        )}
      </div>
    </>
  )
}

export function OpenArtifactsIntegrationsSection({
  snapshot,
  disabled = false,
  busyKey,
  anyBusy,
  onAction,
  t,
}: {
  snapshot: OpenArtifactsAgentIntegrationsSnapshot
  disabled?: boolean
  busyKey: string | null
  anyBusy: boolean
  onAction: (
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ) => void
  t: TranslateFn
}) {
  return (
    <>
      <p className={styles.groupLabel}>{t('settings.artifacts.agentsGroup')}</p>
      <p className={cn(styles.cardSub, 'm-0 pl-[2px]')}>
        {t('settings.artifacts.agentsDesc')}
      </p>
      {!disabled && snapshot.error ? (
        <p className={styles.error} role="alert">
          {snapshot.error}
        </p>
      ) : null}
      <div data-settings-artifacts-agents="true" className={styles.card}>
        {disabled ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {t('settings.artifacts.agentsDisabled')}
            </span>
          </div>
        ) : !snapshot.available ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {snapshot.error
                ? t('settings.artifacts.agentCheckFailed')
                : t('settings.artifacts.statusNotInstalledDetail')}
            </span>
          </div>
        ) : (
          <>
            {snapshot.nodeWarning ? (
              <div data-agent-node-warning="true" className={styles.cardRow}>
                <span className={styles.cardSub}>{snapshot.nodeWarning}</span>
              </div>
            ) : null}
            {snapshot.agents.map((agent) => {
              const badge = describeOpenArtifactsBadge(agent, t)
              return (
                <div
                  key={agent.id}
                  data-agent-integration-row={agent.id}
                  className={styles.cardRow}
                >
                  <div className={styles.cardMain}>
                    <div className={styles.cardTitle}>
                      <span>{agent.title}</span>
                      <span
                        data-agent-integration-state={agent.state}
                        className={integrationBadgeClass(badge.tone)}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <span className={styles.cardSub}>
                      {describeOpenArtifactsSub(agent, t)}
                    </span>
                  </div>
                  {agent.actions.length > 0 ? (
                    <div className={styles.rowActions}>
                      {agent.actions.includes('install') ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={busyKey === `oa:${agent.id}:install`}
                          disabled={anyBusy}
                          onClick={() => onAction(agent.id, 'install')}
                        >
                          {t('settings.artifacts.install')}
                        </Button>
                      ) : null}
                      {agent.actions.includes('update') ? (
                        <Button
                          variant="primary"
                          size="sm"
                          loading={busyKey === `oa:${agent.id}:update`}
                          disabled={anyBusy}
                          onClick={() => onAction(agent.id, 'update')}
                        >
                          {agent.state === 'broken'
                            ? t('settings.artifacts.repair')
                            : t('settings.artifacts.update')}
                        </Button>
                      ) : null}
                      {agent.actions.includes('uninstall') ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={busyKey === `oa:${agent.id}:uninstall`}
                          disabled={anyBusy}
                          onClick={() => onAction(agent.id, 'uninstall')}
                        >
                          {t('common.action.remove')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </>
        )}
      </div>
    </>
  )
}
