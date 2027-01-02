/**
 * 5-Engine Safety Guards & Custom `.vela/guards/` Trusted Repositories section
 * (`#row-safety-guards`) for `Settings › Integrations`.
 *
 * Strictly manages Vela's coexisting safety guard hooks/extensions across
 * `claude`, `codex`, `agy`, `vela`, and `pi` plus the `0600` trusted-repos
 * allowlist under `<velaDir>/guards/trusted-repos.json`, never touching `~/.agents/`.
 */

import { FolderOpen, ShieldAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  SafetyGuardAction,
  SafetyGuardEngineId,
  SafetyGuardEngineStatus,
  SafetyGuardSnapshot,
  SafetyGuardTarget,
} from '../../shared/integrations.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { renderRichText, richToken } from './rich-text.tsx'
import {
  DisclosureChevron,
  ENGINE_SHORT_LABELS,
  EngineChip,
  type EngineChipState,
  INTEGRATIONS_ENGINE_ORDER,
  type IntegrationBadgeTone,
  IntegrationsChipControls,
  IntegrationsDisclosureLead,
  IntegrationsMissingBar,
  integrationBadgeClass,
  orderById,
  StatusDotText,
} from './settings-integrations-shared.tsx'
import { hubStyles } from './settings-integrations-styles.ts'
import { styles } from './settings-page-styles.ts'

export type RepoTrustOutcome = {
  ok: boolean
  error?: string
  superseded?: boolean
}

function describeSafetyGuardBadge(
  engine: SafetyGuardEngineStatus,
  t: TranslateFn,
): { label: string; tone: IntegrationBadgeTone } {
  switch (engine.state) {
    case 'installed':
      return {
        label: t('settings.integrations.safetyGuards.badgeInstalled'),
        tone: 'positive',
      }
    case 'outdated':
      return {
        label: t('settings.integrations.safetyGuards.badgeOutdated'),
        tone: 'attention',
      }
    case 'invalid_json':
      return {
        label: t('settings.integrations.safetyGuards.badgeInvalidJson'),
        tone: 'attention',
      }
    case 'unmanaged':
      return {
        label: t('settings.integrations.safetyGuards.badgeUnmanaged'),
        tone: 'neutral',
      }
    default:
      return {
        label: t('settings.integrations.safetyGuards.badgeAbsent'),
        tone: 'neutral',
      }
  }
}

function safetyGuardChipSpec(
  engine: SafetyGuardEngineStatus,
  t: TranslateFn,
): {
  chipState: EngineChipState
  pressed: boolean
  title: string
  action?: SafetyGuardAction
  expandOnly?: boolean
} {
  if (engine.state === 'installed') {
    return {
      chipState: 'active',
      pressed: true,
      title: t('settings.integrations.safetyGuards.chipInstalledTitle', {
        engine: engine.title,
      }),
      action: engine.actions.includes('remove') ? 'remove' : undefined,
    }
  }
  if (engine.state === 'outdated') {
    return {
      chipState: 'drifted',
      pressed: true,
      title: t('settings.integrations.safetyGuards.chipOutdatedTitle', {
        engine: engine.title,
      }),
      action: engine.actions.includes('update') ? 'update' : undefined,
    }
  }
  if (engine.state === 'invalid_json' || engine.state === 'unmanaged') {
    return {
      chipState: 'drifted',
      pressed: false,
      title: t('settings.integrations.safetyGuards.chipAttentionTitle', {
        engine: engine.title,
      }),
      expandOnly: true,
    }
  }
  return {
    chipState: 'off',
    pressed: false,
    title: t('settings.integrations.safetyGuards.chipAbsentTitle', {
      engine: engine.title,
    }),
    action: engine.actions.includes('install') ? 'install' : undefined,
  }
}

function resolveTrustedReposDisplayPath(customGuardsDir: string): string {
  const sep = customGuardsDir.includes('\\') ? '\\' : '/'
  const trimmed = customGuardsDir.replace(/[\\/]+$/, '')
  return `${trimmed}${sep}trusted-repos.json`
}

export function SafetyGuardsSection({
  snapshot,
  busyKey,
  anyBusy,
  onAction,
  onInstallMissing,
  onSetRepoTrust,
  onPickDirectory,
  highlighted = false,
  defaultOpen = false,
  defaultCustomOpen = false,
  t,
}: {
  snapshot: SafetyGuardSnapshot
  busyKey: string | null
  anyBusy: boolean
  onAction: (target: SafetyGuardTarget, action: SafetyGuardAction) => void
  onInstallMissing: (targets: SafetyGuardEngineId[]) => void
  onSetRepoTrust: (
    repoPath: string,
    trusted: boolean,
  ) => Promise<RepoTrustOutcome>
  onPickDirectory?: () => Promise<string | undefined>
  highlighted?: boolean
  defaultOpen?: boolean
  defaultCustomOpen?: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [customOpen, setCustomOpen] = useState(
    defaultCustomOpen ||
      snapshot.trustedGuardRepos.length > 0 ||
      snapshot.skippedUntrustedGuardPaths.length > 0,
  )
  const [repoInput, setRepoInput] = useState('')
  const [repoError, setRepoError] = useState<string | null>(null)
  const [pickingDir, setPickingDir] = useState(false)
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (highlighted) setOpen(true)
  }, [highlighted])

  const orderedEngines = orderById(snapshot.engines, INTEGRATIONS_ENGINE_ORDER)
  const activeCount = orderedEngines.filter(
    (engine) => engine.state === 'installed' || engine.state === 'outdated',
  ).length
  const issueCount = orderedEngines.filter(
    (engine) =>
      engine.state === 'outdated' ||
      engine.state === 'invalid_json' ||
      engine.state === 'unmanaged',
  ).length
  const missingInstallable = orderedEngines.filter(
    (engine) => engine.state === 'absent' && engine.actions.includes('install'),
  )

  const pickDirectoryFn =
    onPickDirectory ??
    (typeof vela?.chooseFolder === 'function'
      ? () => vela.chooseFolder()
      : undefined)

  const submitTrustRepo = async (rawPath: string) => {
    if (anyBusy || submittingRef.current) return
    const trimmed = rawPath.trim()
    if (!trimmed) {
      setRepoError(t('settings.integrations.safetyGuards.enterPathError'))
      return
    }
    submittingRef.current = true
    setRepoError(null)
    try {
      const outcome = await onSetRepoTrust(trimmed, true)
      if (!mountedRef.current || outcome.superseded) return
      if (outcome.ok) {
        setRepoInput('')
        setRepoError(null)
      } else if (outcome.error) {
        setRepoError(outcome.error)
      }
    } finally {
      submittingRef.current = false
    }
  }

  const handleBrowse = async () => {
    if (!pickDirectoryFn || anyBusy || pickingDir || submittingRef.current)
      return
    setPickingDir(true)
    try {
      const picked = await pickDirectoryFn()
      if (!mountedRef.current) return
      if (picked?.trim()) {
        setRepoInput(picked.trim())
        setRepoError(null)
      }
    } catch (cause) {
      if (mountedRef.current) setRepoError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setPickingDir(false)
    }
  }

  const handleRevoke = async (repoPath: string) => {
    if (anyBusy || submittingRef.current) return
    submittingRef.current = true
    setRepoError(null)
    try {
      const outcome = await onSetRepoTrust(repoPath, false)
      if (!mountedRef.current || outcome.superseded) return
      if (!outcome.ok && outcome.error) {
        setRepoError(outcome.error)
      }
    } finally {
      submittingRef.current = false
    }
  }

  const allowlistPath = resolveTrustedReposDisplayPath(snapshot.customGuardsDir)

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          {t('settings.integrations.safetyGuards.group')}
        </p>
        <span className={hubStyles.groupHint}>
          {t('settings.integrations.safetyGuards.groupHint')}
        </span>
      </div>

      <div
        id="row-safety-guards"
        data-integrations-safety-guards="true"
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        <div className={hubStyles.legendBar}>
          <span>{t('settings.integrations.safetyGuards.legendHint')}</span>
          <div className={hubStyles.legendCols} aria-hidden="true">
            {INTEGRATIONS_ENGINE_ORDER.map((id) => (
              <span key={id}>{ENGINE_SHORT_LABELS[id]}</span>
            ))}
          </div>
        </div>

        <div className={styles.disclosureWrap}>
          <div className={hubStyles.disclosureRow}>
            <IntegrationsDisclosureLead
              open={open}
              onToggle={() => setOpen((cur) => !cur)}
              title={
                <>
                  <span>{t('settings.integrations.safetyGuards.title')}</span>
                  <span className={cn(styles.badge, 'font-mono')}>
                    v{snapshot.version}
                  </span>
                  {issueCount > 0 ? (
                    <span className={integrationBadgeClass('attention')}>
                      {t('settings.integrations.safetyGuards.attentionCount', {
                        count: issueCount,
                      })}
                    </span>
                  ) : (
                    <StatusDotText live={activeCount > 0}>
                      {t('settings.integrations.safetyGuards.activeCount', {
                        active: activeCount,
                        total: orderedEngines.length || 5,
                      })}
                    </StatusDotText>
                  )}
                </>
              }
              subtitle={t('settings.integrations.safetyGuards.desc')}
            />

            <IntegrationsChipControls
              ariaLabel={t('settings.integrations.safetyGuards.group')}
              expandAriaLabel={t(
                'settings.integrations.safetyGuards.expandAria',
              )}
              open={open}
              onToggleOpen={() => setOpen((cur) => !cur)}
            >
              {orderedEngines.map((engine) => {
                const spec = safetyGuardChipSpec(engine, t)
                return (
                  <EngineChip
                    key={engine.id}
                    engine={engine.id}
                    state={spec.chipState}
                    title={spec.title}
                    pressed={spec.pressed}
                    disabled={anyBusy}
                    dataAttr={{ 'data-safety-guard-chip': engine.id }}
                    onClick={
                      spec.expandOnly
                        ? () => setOpen(true)
                        : spec.action
                          ? () => onAction(engine.id, spec.action!)
                          : undefined
                    }
                  />
                )
              })}
            </IntegrationsChipControls>
          </div>

          <Collapsible open={open}>
            <div>
              {missingInstallable.length > 0 ? (
                <IntegrationsMissingBar
                  barAttr={{ 'data-safety-guard-install-missing-bar': 'true' }}
                  buttonAttr={{ 'data-safety-guard-install-missing': 'true' }}
                  text={t('settings.integrations.safetyGuards.missingBar', {
                    count: missingInstallable.length,
                  })}
                  actionLabel={t(
                    'settings.integrations.safetyGuards.installMissing',
                    { count: missingInstallable.length },
                  )}
                  loading={busyKey === 'safety-guard:install-missing'}
                  disabled={anyBusy}
                  onAction={() =>
                    onInstallMissing(
                      missingInstallable.map((engine) => engine.id),
                    )
                  }
                />
              ) : null}

              {orderedEngines.map((engine) => {
                const badge = describeSafetyGuardBadge(engine, t)
                const checked =
                  engine.state === 'installed' || engine.state === 'outdated'
                const canInstall = engine.actions.includes('install')
                const canUpdate = engine.actions.includes('update')
                const canRemove = engine.actions.includes('remove')
                const isBlockedState =
                  engine.state === 'invalid_json' ||
                  engine.state === 'unmanaged'
                const switchDisabled =
                  anyBusy ||
                  isBlockedState ||
                  (checked ? !canRemove : !canInstall)

                return (
                  <div
                    key={engine.id}
                    data-safety-guard-engine={engine.id}
                    className={cn(
                      hubStyles.subRow,
                      'flex-wrap sm:flex-nowrap items-start sm:items-center',
                    )}
                  >
                    <div className={hubStyles.engineRowLeft}>
                      <AgentIcon engine={engine.id} size={14} />
                      <div className={styles.cardMain}>
                        <div className={styles.cardTitle}>
                          <span className={hubStyles.engineRowTitle}>
                            {engine.title}
                          </span>
                          <span
                            data-safety-guard-state={engine.state}
                            className={integrationBadgeClass(badge.tone)}
                          >
                            {badge.label}
                          </span>
                        </div>
                        <code className={cn(styles.monoPath, 'selectable')}>
                          {engine.path}
                        </code>
                        {engine.state === 'invalid_json' ? (
                          <span className={styles.error} role="alert">
                            {engine.error ||
                              t(
                                'settings.integrations.safetyGuards.invalidJsonFallback',
                              )}
                          </span>
                        ) : engine.state === 'unmanaged' ? (
                          <span className={styles.error} role="alert">
                            {engine.error ||
                              t(
                                'settings.integrations.safetyGuards.unmanagedFallback',
                              )}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className={styles.rowActions}>
                      {canInstall ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          data-safety-guard-action={`${engine.id}:install`}
                          loading={
                            busyKey === `safety-guard:${engine.id}:install`
                          }
                          disabled={anyBusy}
                          onClick={() => onAction(engine.id, 'install')}
                        >
                          {t('settings.artifacts.install')}
                        </Button>
                      ) : null}
                      {canUpdate ? (
                        <Button
                          variant="primary"
                          size="sm"
                          data-safety-guard-action={`${engine.id}:update`}
                          loading={
                            busyKey === `safety-guard:${engine.id}:update`
                          }
                          disabled={anyBusy}
                          onClick={() => onAction(engine.id, 'update')}
                        >
                          {t('settings.artifacts.update')}
                        </Button>
                      ) : null}
                      {canRemove ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          data-safety-guard-action={`${engine.id}:remove`}
                          loading={
                            busyKey === `safety-guard:${engine.id}:remove`
                          }
                          disabled={anyBusy}
                          onClick={() => onAction(engine.id, 'remove')}
                        >
                          {t('common.action.remove')}
                        </Button>
                      ) : null}
                      <Switch
                        data-safety-guard-switch={engine.id}
                        checked={checked}
                        disabled={switchDisabled}
                        aria-label={t(
                          'settings.integrations.safetyGuards.switchAria',
                          { engine: engine.title },
                        )}
                        onCheckedChange={(nextChecked) => {
                          if (nextChecked && canInstall) {
                            onAction(engine.id, 'install')
                          } else if (!nextChecked && canRemove) {
                            onAction(engine.id, 'remove')
                          }
                        }}
                      />
                    </div>
                  </div>
                )
              })}

              {/* Inset collapsible Custom `.vela/guards/` & Trusted Repositories */}
              <div
                data-safety-guard-custom-section="true"
                className="border-t-[0.5px] border-t-hairline bg-surface-subtle"
              >
                <button
                  type="button"
                  data-safety-guard-custom-toggle="true"
                  className="w-full flex items-center justify-between gap-3 py-[10px] px-[16px] border-0 bg-transparent text-left cursor-default transition-colors duration-[110ms] ease-standard hover:bg-menu-hover"
                  aria-expanded={customOpen}
                  onClick={() => setCustomOpen((cur) => !cur)}
                >
                  <div className={styles.cardMain}>
                    <div className={styles.cardTitle}>
                      <span className="text-[12.5px]">
                        {t('settings.integrations.safetyGuards.customTitle')}
                      </span>
                      <span className={styles.badge}>
                        {t('settings.integrations.safetyGuards.trustedCount', {
                          count: snapshot.trustedGuardRepos.length,
                        })}
                      </span>
                      {snapshot.customGuardCount > 0 ? (
                        <span className={integrationBadgeClass('positive')}>
                          {t(
                            'settings.integrations.safetyGuards.customActiveCount',
                            { count: snapshot.customGuardCount },
                          )}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <DisclosureChevron open={customOpen} />
                </button>

                <Collapsible open={customOpen}>
                  <div className="px-[16px] pb-[14px] flex flex-col gap-3">
                    <p className={cn(styles.cardSub, 'm-0')}>
                      {renderRichText(
                        t('settings.integrations.safetyGuards.customDesc', {
                          globalDir: richToken('globalDir'),
                          allowlist: richToken('allowlist'),
                        }),
                        {
                          globalDir: (
                            <code className="font-mono text-[11px] selectable">
                              {snapshot.customGuardsDir}
                            </code>
                          ),
                          allowlist: (
                            <code className="font-mono text-[11px] selectable">
                              {allowlistPath}
                            </code>
                          ),
                        },
                      )}
                    </p>

                    {snapshot.skippedUntrustedGuardPaths.length > 0 ? (
                      <div
                        data-skipped-untrusted-guards="true"
                        className="rounded-[9px] border border-need-ring bg-need-soft px-[12px] py-[9px] flex flex-col gap-1.5"
                      >
                        <div className="flex items-center gap-1.5 text-[12px] font-medium text-accent-ink">
                          <ShieldAlert
                            size={13.5}
                            className="flex-none"
                            aria-hidden="true"
                          />
                          <span>
                            {t(
                              'settings.integrations.safetyGuards.skippedTitle',
                              {
                                count:
                                  snapshot.skippedUntrustedGuardPaths.length,
                              },
                            )}
                          </span>
                        </div>
                        <ul className="m-0 pl-0 list-none flex flex-col gap-1">
                          {snapshot.skippedUntrustedGuardPaths.map((p) => (
                            <li key={p}>
                              <code className="font-mono text-[11px] text-ink wrap-anywhere selectable">
                                {p}
                              </code>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {snapshot.trustedGuardRepos.length === 0 ? (
                      <span
                        data-trusted-repos-empty="true"
                        className={styles.cardSub}
                      >
                        {t('settings.integrations.safetyGuards.trustedEmpty')}
                      </span>
                    ) : (
                      <div
                        data-trusted-repos-list="true"
                        className="rounded-[9px] bg-paper border-[0.5px] border-hairline overflow-hidden"
                      >
                        {snapshot.trustedGuardRepos.map((repo) => (
                          <div
                            key={repo}
                            data-trusted-repo-row={repo}
                            className="flex items-center justify-between gap-3 py-[8px] px-[12px] [&+&]:border-t-[0.5px] [&+&]:border-t-hairline"
                          >
                            <code
                              className={cn(
                                styles.monoPath,
                                'min-w-0 flex-1 selectable',
                              )}
                            >
                              {repo}
                            </code>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="flex-none"
                              data-revoke-trusted-repo={repo}
                              loading={
                                busyKey === `safety-guard:trust:revoke:${repo}`
                              }
                              disabled={anyBusy}
                              onClick={() => void handleRevoke(repo)}
                            >
                              {t('settings.integrations.safetyGuards.revoke')}
                            </Button>
                          </div>
                        ))}
                      </div>
                    )}

                    <form
                      className="flex flex-wrap items-center gap-2"
                      onSubmit={(event) => {
                        event.preventDefault()
                        void submitTrustRepo(repoInput)
                      }}
                    >
                      <input
                        type="text"
                        data-trust-repo-input="true"
                        value={repoInput}
                        disabled={anyBusy}
                        aria-invalid={repoError ? 'true' : undefined}
                        aria-describedby={
                          repoError
                            ? 'safety-guard-trust-repo-error'
                            : undefined
                        }
                        aria-label={t(
                          'settings.integrations.safetyGuards.repoInputAria',
                        )}
                        placeholder={t(
                          'settings.integrations.safetyGuards.repoInputPlaceholder',
                        )}
                        className="flex-1 min-w-[200px] h-[30px] px-[10px] rounded-[8px] border-[0.5px] border-paper-edge bg-paper text-ink font-mono text-[12px] outline-none placeholder:text-subtle transition-[border-color,box-shadow] duration-[120ms] ease-standard focus-visible:border-border-strong focus-visible:shadow-[0_0_0_3px_var(--vela-focus-ring)] selectable"
                        onChange={(event) => {
                          setRepoInput(event.target.value)
                          if (repoError) setRepoError(null)
                        }}
                      />
                      {pickDirectoryFn ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          data-trust-repo-browse="true"
                          disabled={anyBusy || pickingDir}
                          onClick={() => void handleBrowse()}
                        >
                          <FolderOpen size={13} aria-hidden="true" />
                          <span>
                            {t(
                              'settings.integrations.safetyGuards.browseFolder',
                            )}
                          </span>
                        </Button>
                      ) : null}
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        data-trust-repo-submit="true"
                        loading={busyKey === 'safety-guard:trust:add'}
                        disabled={anyBusy}
                      >
                        {t('settings.integrations.safetyGuards.trustRepo')}
                      </Button>
                    </form>

                    {repoError ? (
                      <p
                        id="safety-guard-trust-repo-error"
                        data-trust-repo-error="true"
                        className={styles.error}
                        role="alert"
                      >
                        {repoError}
                      </p>
                    ) : null}
                  </div>
                </Collapsible>
              </div>
            </div>
          </Collapsible>
        </div>
      </div>
    </>
  )
}
