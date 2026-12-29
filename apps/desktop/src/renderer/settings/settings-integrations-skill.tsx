/**
 * Group 1 (`Vela Managed Skill`) section for `Settings › Integrations`.
 */

import { FolderOpen } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { MessageKey, TranslateFn } from '../../shared/i18n/index.ts'
import type {
  IntelligentUiEngineState,
  IntelligentUiEngineStatus,
  IntelligentUiSkillAction,
  IntelligentUiSkillReasonCode,
  IntelligentUiSkillSnapshot,
  IntelligentUiSkillTarget,
  ManagedSkillId,
} from '../../shared/integrations.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Switch } from '../ui/switch.tsx'
import {
  DisclosureChevron,
  ENGINE_SHORT_LABELS,
  EngineChip,
  type EngineChipState,
  INTEGRATIONS_ENGINE_ORDER,
  type IntegrationBadgeTone,
  integrationBadgeClass,
  orderById,
  StatusDotText,
} from './settings-integrations-shared.tsx'
import { hubStyles } from './settings-integrations-styles.ts'
import { styles } from './settings-page-styles.ts'

const SHARED_SKILLS_PATH = '~/.agents/skills'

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
        tone: 'attention',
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

function skillChipSpec(
  engine: IntelligentUiEngineStatus,
  sharedPath: string,
  t: TranslateFn,
): {
  chipState: EngineChipState
  pressed: boolean
  title: string
  action?: IntelligentUiSkillAction
  replacePath?: string
} {
  if (engine.nativeShared) {
    return {
      chipState: 'native',
      pressed: true,
      title: t('settings.integrations.skill.chipNativeTitle', {
        engine: engine.title,
      }),
    }
  }
  if (engine.state === 'outdated') {
    return {
      chipState: 'drifted',
      pressed: true,
      title: t('settings.integrations.skill.chipOutdatedTitle', {
        engine: engine.title,
      }),
      action: engine.actions.includes('update') ? 'update' : undefined,
    }
  }
  if (
    engine.state === 'external_outdated' ||
    engine.state === 'unmanaged' ||
    (engine.state === 'external_current' && engine.actions.includes('replace'))
  ) {
    const canReplace = engine.actions.includes('replace')
    return {
      chipState: engine.state === 'external_current' ? 'active' : 'drifted',
      pressed: engine.state === 'external_current',
      title: canReplace
        ? t('settings.integrations.skill.chipReplaceTitle', {
            engine: engine.title,
          })
        : `${engine.title}: ${describeSkillBadge(engine.state, t).label}`,
      action: canReplace ? 'replace' : undefined,
      replacePath:
        engine.reasonCode === 'linked_external_outdated'
          ? sharedPath
          : engine.path,
    }
  }
  if (engine.state === 'linked' || engine.state === 'installed') {
    return {
      chipState: 'active',
      pressed: true,
      title: t('settings.integrations.skill.chipLinkedTitle', {
        engine: engine.title,
      }),
      action: engine.actions.includes('remove') ? 'remove' : undefined,
    }
  }
  return {
    chipState: 'off',
    pressed: false,
    title: t('settings.integrations.skill.chipAbsentTitle', {
      engine: engine.title,
    }),
    action: engine.actions.includes('install') ? 'install' : undefined,
  }
}

function SkillExplicitActions({
  skillId,
  target,
  path,
  actions,
  includeInstall,
  includeRemove,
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
  includeInstall: boolean
  includeRemove: boolean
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
  const showInstall = includeInstall && actions.includes('install')
  const showUpdate = actions.includes('update')
  const showReplace = actions.includes('replace')
  const showRemove = includeRemove && actions.includes('remove')
  if (!showInstall && !showUpdate && !showReplace && !showRemove) return null
  return (
    <div className={styles.rowActions}>
      {showInstall ? (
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
      {showUpdate ? (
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
      {showReplace ? (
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
      {showRemove ? (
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

/** Group 1 · Vela Managed Skill (`#row-skill-iui`) with 5-engine chip strip + in-place `<Switch />` rows. */
export function ManagedSkillSection({
  skillId = 'intelligent-ui',
  snapshot,
  busyKey,
  anyBusy,
  onAction,
  onInstallMissing,
  onRequestReplace,
  onReveal,
  highlighted = false,
  defaultOpen = true,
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
  onInstallMissing?: () => void
  onRequestReplace: (
    target: IntelligentUiSkillTarget,
    path: string,
    trigger: HTMLButtonElement | null,
  ) => void
  onReveal?: (path: string) => void
  highlighted?: boolean
  defaultOpen?: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => {
    if (highlighted) setOpen(true)
  }, [highlighted])

  const orderedEngines = orderById(snapshot.engines, INTEGRATIONS_ENGINE_ORDER)
  const sharedPresent = snapshot.shared.state !== 'absent'
  const readyCount = sharedPresent
    ? orderedEngines.filter(
        (engine) =>
          engine.state === 'native' ||
          engine.state === 'linked' ||
          engine.state === 'installed' ||
          engine.state === 'external_current',
      ).length
    : 0
  const missingNonNative = orderedEngines.filter(
    (engine) =>
      !engine.nativeShared &&
      engine.state === 'absent' &&
      engine.actions.includes('install'),
  )
  const sharedBadge = describeSkillBadge(snapshot.shared.state, t)
  const sharedReason =
    describeSkillReason(snapshot.shared.reasonCode, skillId, t) ??
    t('settings.integrations.skill.sharedDefaultDesc')

  return (
    <>
      <div className={styles.groupHeadRow}>
        <div className={hubStyles.groupHeadMeta}>
          <p className={cn(styles.groupLabel, 'm-0')}>
            {t('settings.integrations.skill.group')}
          </p>
          <code className="font-mono text-[11px] text-subtle">
            {SHARED_SKILLS_PATH}
          </code>
        </div>
        <span className={hubStyles.groupHint}>
          {t('settings.integrations.skill.groupHint')}
        </span>
      </div>

      <div
        id="row-skill-iui"
        data-integrations-skill={skillId}
        data-integrations-intelligent-ui={
          skillId === 'intelligent-ui' ? 'true' : undefined
        }
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        {!snapshot.available ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {snapshot.error || t('settings.integrations.skill.unavailable')}
            </span>
          </div>
        ) : (
          <>
            <div className={hubStyles.legendBar}>
              <span>{t('settings.integrations.skill.legendHint')}</span>
              <div className={hubStyles.legendCols} aria-hidden="true">
                {INTEGRATIONS_ENGINE_ORDER.map((id) => (
                  <span key={id}>{ENGINE_SHORT_LABELS[id]}</span>
                ))}
              </div>
            </div>

            <div className={styles.disclosureWrap}>
              <div className={hubStyles.disclosureRow}>
                <button
                  type="button"
                  className="flex flex-1 flex-col gap-[2px] min-w-0 border-0 bg-transparent p-0 text-left cursor-default"
                  aria-expanded={open}
                  onClick={() => setOpen((cur) => !cur)}
                >
                  <div className={styles.cardTitle}>
                    <span className="font-mono text-[13px]">{skillId}</span>
                    <span className={styles.badge}>
                      {t('settings.integrations.skill.builtInBadge')}
                    </span>
                    {!sharedPresent ? (
                      <span className={styles.badge}>
                        {t('settings.integrations.skill.badgeAbsent')}
                      </span>
                    ) : snapshot.shared.state === 'outdated' ||
                      snapshot.hasOutdatedManaged ? (
                      <span className={integrationBadgeClass('attention')}>
                        {t('settings.integrations.skill.badgeOutdated')}
                      </span>
                    ) : (
                      <StatusDotText live={readyCount > 0}>
                        {t('settings.integrations.skill.readyCount', {
                          ready: readyCount,
                          total: orderedEngines.length || 5,
                        })}
                      </StatusDotText>
                    )}
                  </div>
                  <span className={styles.cardSub}>
                    {t('settings.integrations.skill.desc')}
                  </span>
                </button>

                <div className={styles.rowActions}>
                  {!sharedPresent ? (
                    <Button
                      variant="primary"
                      size="sm"
                      data-iui-install-all="true"
                      loading={
                        busyKey === `skill:${skillId}:install-missing` ||
                        busyKey === `skill:${skillId}:shared:install`
                      }
                      disabled={anyBusy}
                      onClick={() =>
                        onInstallMissing
                          ? onInstallMissing()
                          : onAction('shared', 'install')
                      }
                    >
                      {t('settings.integrations.skill.installAndLink')}
                    </Button>
                  ) : (
                    <fieldset
                      className={cn(hubStyles.chipStrip, 'm-0 p-0 border-0')}
                      aria-label={t('settings.integrations.skill.group')}
                    >
                      {orderedEngines.map((engine) => {
                        const spec = skillChipSpec(
                          engine,
                          snapshot.shared.path,
                          t,
                        )
                        return (
                          <EngineChip
                            key={engine.id}
                            engine={engine.id}
                            state={spec.chipState}
                            title={spec.title}
                            pressed={spec.pressed}
                            disabled={anyBusy}
                            dataAttr={{ 'data-iui-chip': engine.id }}
                            onClick={
                              spec.action
                                ? (trigger) => {
                                    if (spec.action === 'replace') {
                                      onRequestReplace(
                                        engine.id,
                                        spec.replacePath ?? engine.path,
                                        trigger,
                                      )
                                    } else {
                                      onAction(engine.id, spec.action!)
                                    }
                                  }
                                : undefined
                            }
                          />
                        )
                      })}
                    </fieldset>
                  )}
                  <button
                    type="button"
                    className={hubStyles.disclosureIconBtn}
                    aria-expanded={open}
                    aria-label={t('settings.integrations.skill.expandAria', {
                      skill: skillId,
                    })}
                    onClick={() => setOpen((cur) => !cur)}
                  >
                    <DisclosureChevron open={open} />
                  </button>
                </div>
              </div>

              <Collapsible open={open}>
                <div>
                  <div
                    data-skill-id={skillId}
                    data-skill-target="shared"
                    className={hubStyles.subRow}
                  >
                    <div className={styles.cardMain}>
                      <div className={styles.cardTitle}>
                        <span className="text-[12px] text-subtle">
                          {t('settings.integrations.skill.sharedTitle')}
                        </span>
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
                    <div className={styles.rowActions}>
                      {sharedPresent &&
                      missingNonNative.length > 0 &&
                      onInstallMissing ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          data-iui-link-missing="true"
                          loading={
                            busyKey === `skill:${skillId}:install-missing`
                          }
                          disabled={anyBusy}
                          onClick={onInstallMissing}
                        >
                          {t('settings.integrations.skill.linkMissing', {
                            count: missingNonNative.length,
                          })}
                        </Button>
                      ) : null}
                      {!sharedPresent && onInstallMissing ? (
                        <span className="text-[11.5px] text-subtle">
                          {t('settings.integrations.skill.installOnDemandHint')}
                        </span>
                      ) : null}
                      <SkillExplicitActions
                        skillId={skillId}
                        target="shared"
                        path={snapshot.shared.path}
                        actions={snapshot.shared.actions}
                        includeInstall={!onInstallMissing}
                        includeRemove
                        busyKey={busyKey}
                        anyBusy={anyBusy}
                        onAction={onAction}
                        onRequestReplace={onRequestReplace}
                        t={t}
                      />
                      {sharedPresent && onReveal ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onReveal(snapshot.shared.path)}
                        >
                          <FolderOpen size={12.5} aria-hidden="true" />
                          <span>{t('settings.logs.reveal')}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {orderedEngines.map((engine) => {
                    const badge = describeSkillBadge(engine.state, t)
                    const reason = describeSkillReason(
                      engine.reasonCode,
                      skillId,
                      t,
                    )
                    const checked =
                      engine.state === 'linked' ||
                      engine.state === 'installed' ||
                      engine.state === 'outdated'
                    const canToggleOn = engine.actions.includes('install')
                    const canToggleOff = engine.actions.includes('remove')
                    const switchDisabled =
                      anyBusy || (checked ? !canToggleOff : !canToggleOn)
                    const replacePath =
                      engine.reasonCode === 'linked_external_outdated'
                        ? snapshot.shared.path
                        : engine.path

                    return (
                      <div
                        key={engine.id}
                        data-skill-id={skillId}
                        data-skill-target={engine.id}
                        className={hubStyles.subRow}
                      >
                        <div className={hubStyles.engineRowLeft}>
                          <AgentIcon engine={engine.id} size={14} />
                          <div className={styles.cardMain}>
                            <div className={styles.cardTitle}>
                              <span className={hubStyles.engineRowTitle}>
                                {engine.title}
                              </span>
                              <code className="font-mono text-[11px] text-subtle selectable wrap-anywhere">
                                {engine.path}
                              </code>
                            </div>
                            {reason ? (
                              <span className={styles.cardSub}>{reason}</span>
                            ) : null}
                          </div>
                        </div>

                        <div className={styles.rowActions}>
                          <span
                            data-skill-state={engine.state}
                            className={integrationBadgeClass(badge.tone)}
                          >
                            {!sharedPresent && engine.nativeShared
                              ? t('settings.integrations.skill.awaitingSource')
                              : badge.label}
                          </span>
                          <SkillExplicitActions
                            skillId={skillId}
                            target={engine.id}
                            path={replacePath}
                            actions={engine.actions}
                            includeInstall={false}
                            includeRemove={false}
                            busyKey={busyKey}
                            anyBusy={anyBusy}
                            onAction={onAction}
                            onRequestReplace={onRequestReplace}
                            t={t}
                          />
                          {!engine.nativeShared ? (
                            <Switch
                              data-iui-switch={engine.id}
                              checked={checked}
                              disabled={switchDisabled}
                              aria-label={t(
                                'settings.integrations.skill.switchAria',
                                { engine: engine.title, skill: skillId },
                              )}
                              onCheckedChange={(nextChecked) => {
                                if (nextChecked && canToggleOn) {
                                  onAction(engine.id, 'install')
                                } else if (!nextChecked && canToggleOff) {
                                  onAction(engine.id, 'remove')
                                }
                              }}
                            />
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </Collapsible>
            </div>
          </>
        )}
      </div>
    </>
  )
}
