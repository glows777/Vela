/**
 * Host context hooks, packaged CLI launcher, and collapsible internal scripts
 * sections for `Settings › Integrations`.
 */

import { ArrowRight, ChevronDown, ChevronRight, FolderOpen } from 'lucide-react'
import { useState } from 'react'
import type { HerdrAgyHostContextHookStatus } from '../../shared/herdr-machines.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
  DesktopEngineHooksSnapshot,
  DesktopExternalHookItem,
  ManagedInternalScriptItem,
} from '../../shared/integrations.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { formatStorageBytes } from './logs-data.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import {
  type IntegrationBadgeTone,
  integrationBadgeClass,
} from './settings-integrations-skill.tsx'
import { styles } from './settings-page-styles.ts'
import type { SettingsSection } from './settings-section.ts'

function describeAgyHook(
  agy: HerdrAgyHostContextHookStatus,
  t: TranslateFn,
): {
  label: string
  tone: IntegrationBadgeTone
  detail: string
} {
  switch (agy.state) {
    case 'installed':
      return {
        label: t('settings.integrations.hooks.badgeInstalledVersion', {
          version: agy.installedVersion ?? agy.pluginVersion,
        }),
        tone: 'positive',
        detail: t('settings.integrations.hooks.agyDetailInstalled'),
      }
    case 'outdated': {
      const hasDistinctVersion = Boolean(
        agy.installedVersion && agy.installedVersion !== agy.pluginVersion,
      )
      return {
        label: hasDistinctVersion
          ? t('settings.integrations.hooks.badgeOutdatedVersion', {
              installed: agy.installedVersion ?? '',
              latest: agy.pluginVersion,
            })
          : t('settings.integrations.hooks.badgeOutdated'),
        tone: 'attention',
        detail: hasDistinctVersion
          ? t('settings.integrations.hooks.agyDetailOutdated', {
              installed: agy.installedVersion ?? '',
              latest: agy.pluginVersion,
            })
          : t('settings.integrations.hooks.agyDetailOutdatedUnknown', {
              latest: agy.pluginVersion,
            }),
      }
    }
    case 'unmanaged':
      return {
        label: t('settings.integrations.hooks.badgeCustom'),
        tone: 'neutral',
        detail:
          agy.detail || t('settings.integrations.hooks.agyDetailUnmanaged'),
      }
    default:
      return {
        label: t('settings.integrations.hooks.badgeNotInstalled'),
        tone: 'neutral',
        detail: t('settings.integrations.hooks.agyDetailAbsent'),
      }
  }
}

function describeExternalHookBadge(
  item: DesktopExternalHookItem,
  t: TranslateFn,
): { label: string; tone: IntegrationBadgeTone } {
  switch (item.state) {
    case 'installed':
      return {
        label: t('settings.integrations.hooks.badgeInstalled'),
        tone: 'positive',
      }
    case 'outdated':
      return {
        label: t('settings.integrations.hooks.badgeOutdated'),
        tone: 'attention',
      }
    case 'invalid_json':
      return {
        label: t('settings.integrations.hooks.badgeInvalidJson'),
        tone: 'attention',
      }
    default:
      return {
        label: t('settings.integrations.hooks.badgeNotInstalled'),
        tone: 'neutral',
      }
  }
}

export function HostHooksSection({
  hooks,
  busyKey,
  anyBusy,
  onAction,
  onNavigate,
  t,
}: {
  hooks: DesktopEngineHooksSnapshot
  busyKey: string | null
  anyBusy: boolean
  onAction: (id: DesktopEngineHookId, action: DesktopEngineHookAction) => void
  onNavigate?: (section: SettingsSection) => void
  t: TranslateFn
}) {
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>(
    {},
  )
  const agyInfo = describeAgyHook(hooks.agy, t)

  const toggleDiff = (id: string) => {
    setExpandedDiffs((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  return (
    <>
      <p className={styles.groupLabel}>
        {t('settings.integrations.hooks.group')}
      </p>
      <p className={cn(styles.cardSub, 'm-0 pl-[2px]')}>
        {t('settings.integrations.hooks.desc')}
      </p>
      <div data-integrations-hooks="true" className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>{t('settings.integrations.hooks.desktopFlagsTitle')}</span>
              <span className={styles.badge}>
                {t('settings.integrations.hooks.badgeZeroDisk')}
              </span>
            </div>
            <span className={styles.cardSub}>
              {renderRichText(
                t('settings.integrations.hooks.desktopFlagsDesc', {
                  flag: richToken('flag'),
                }),
                { flag: <code>--no-daemon</code> },
              )}
            </span>
          </div>
          {onNavigate ? (
            <div className={styles.rowActions}>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onNavigate('herdr')}
              >
                <span>{t('settings.integrations.hooks.openHerdr')}</span>
                <ArrowRight size={12.5} aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </div>

        <div data-integration-hook="agy" className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>
                {renderRichText(
                  t('settings.integrations.hooks.agyTitle', {
                    agy: richToken('agy'),
                  }),
                  { agy: <code>agy</code> },
                )}
              </span>
              <span
                data-hook-state={hooks.agy.state}
                className={integrationBadgeClass(agyInfo.tone)}
              >
                {agyInfo.label}
              </span>
            </div>
            <code className={cn(styles.monoPath, 'selectable')}>
              {hooks.agy.path}
            </code>
            <span className={styles.cardSub}>{agyInfo.detail}</span>
          </div>
          <div className={styles.rowActions}>
            {hooks.agy.state === 'absent' ? (
              <Button
                variant="secondary"
                size="sm"
                loading={busyKey === 'hook:agy:install'}
                disabled={anyBusy}
                onClick={() => onAction('agy', 'install')}
              >
                {t('settings.artifacts.install')}
              </Button>
            ) : null}
            {hooks.agy.state === 'outdated' ? (
              <Button
                variant="primary"
                size="sm"
                loading={busyKey === 'hook:agy:update'}
                disabled={anyBusy}
                onClick={() => onAction('agy', 'update')}
              >
                {t('settings.artifacts.update')}
              </Button>
            ) : null}
            {hooks.agy.state === 'installed' ||
            hooks.agy.state === 'outdated' ? (
              <Button
                variant="ghost"
                size="sm"
                loading={busyKey === 'hook:agy:remove'}
                disabled={anyBusy}
                onClick={() => onAction('agy', 'remove')}
              >
                {t('common.action.remove')}
              </Button>
            ) : null}
          </div>
        </div>

        {hooks.external.map((item) => {
          const badge = describeExternalHookBadge(item, t)
          const hasDiff = item.diff.trim().length > 0
          const diffOpen = Boolean(expandedDiffs[item.id])
          const title =
            item.id === 'claude'
              ? t('settings.integrations.hooks.claudeExternalTitle')
              : t('settings.integrations.hooks.codexExternalTitle')
          return (
            <div
              key={item.id}
              data-integration-hook={item.id}
              className={styles.cardRow}
            >
              <div className={styles.cardMain}>
                <div className="flex items-start justify-between gap-3">
                  <div className={styles.cardMain}>
                    <div className={styles.cardTitle}>
                      <span>{title}</span>
                      <span
                        data-hook-state={item.state}
                        className={integrationBadgeClass(badge.tone)}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <code className={cn(styles.monoPath, 'selectable')}>
                      {item.path}
                    </code>
                    {item.state === 'invalid_json' ? (
                      <span className={styles.error}>
                        {item.error ||
                          t('settings.integrations.hooks.invalidJsonFallback')}
                      </span>
                    ) : (
                      <span className={styles.cardSub}>
                        {item.id === 'claude'
                          ? renderRichText(
                              t(
                                'settings.integrations.hooks.claudeExternalDesc',
                                { cmd: richToken('cmd') },
                              ),
                              { cmd: <code>vela setup hooks</code> },
                            )
                          : renderRichText(
                              t(
                                'settings.integrations.hooks.codexExternalDesc',
                                {
                                  cmd: richToken('cmd'),
                                  flag: richToken('flag'),
                                },
                              ),
                              {
                                cmd: <code>vela setup hooks</code>,
                                flag: <code>--no-daemon</code>,
                              },
                            )}
                      </span>
                    )}
                  </div>
                  <div className={styles.rowActions}>
                    {hasDiff ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-expanded={diffOpen}
                        onClick={() => toggleDiff(item.id)}
                      >
                        {diffOpen ? (
                          <ChevronDown size={13} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} aria-hidden="true" />
                        )}
                        <span>
                          {diffOpen
                            ? t('settings.integrations.hooks.hideDiff')
                            : t('settings.integrations.hooks.previewDiff')}
                        </span>
                      </Button>
                    ) : null}
                    {item.actions.includes('install') ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={busyKey === `hook:${item.id}:install`}
                        disabled={anyBusy}
                        onClick={() => onAction(item.id, 'install')}
                      >
                        {t('settings.artifacts.install')}
                      </Button>
                    ) : null}
                    {item.actions.includes('update') ? (
                      <Button
                        variant="primary"
                        size="sm"
                        loading={busyKey === `hook:${item.id}:update`}
                        disabled={anyBusy}
                        onClick={() => onAction(item.id, 'update')}
                      >
                        {t('settings.artifacts.update')}
                      </Button>
                    ) : null}
                    {item.actions.includes('remove') ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={busyKey === `hook:${item.id}:remove`}
                        disabled={anyBusy}
                        onClick={() => onAction(item.id, 'remove')}
                      >
                        {t('common.action.remove')}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {hasDiff && diffOpen ? (
                  <pre
                    data-hook-diff={item.id}
                    className="m-0 mt-2 p-2.5 overflow-x-auto rounded-[var(--vela-radius-md)] border border-hairline bg-canvas text-ink font-mono text-[11.5px] leading-[1.45] selectable"
                  >
                    {item.diff}
                  </pre>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    </>
  )
}

export function CliLauncherSection({
  status,
  error,
  busyKey,
  anyBusy,
  onAction,
  t,
}: {
  status: TerminalStatus | null
  error?: string
  busyKey: string | null
  anyBusy: boolean
  onAction: (action: TerminalAction) => void
  t: TranslateFn
}) {
  return (
    <>
      <p className={styles.groupLabel}>{t('settings.terminal.cliGroup')}</p>
      <div data-integrations-cli="true" className={styles.card}>
        {status ? (
          <>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <span className={styles.cardTitle}>
                  {t('settings.terminal.launcher')}
                </span>
                <code className={cn(styles.monoPath, 'selectable')}>
                  {status.target}
                </code>
                <span className={styles.cardSub}>
                  {status.active
                    ? renderRichText(
                        t('settings.terminal.pathFound', {
                          active: richToken('active'),
                          checkCmd: richToken('cmd'),
                        }),
                        {
                          active: <code>{status.active}</code>,
                          cmd: <code>command -v vela</code>,
                        },
                      )
                    : renderRichText(
                        t('settings.terminal.pathMissing', {
                          checkCmd: richToken('cmd'),
                        }),
                        {
                          cmd: <code>command -v vela</code>,
                        },
                      )}
                </span>
                {status.conflict ? (
                  <span className={styles.cardSub}>{status.conflict}</span>
                ) : null}
                {status.installed && !status.active ? (
                  <span className={styles.cardSub}>
                    {t('settings.terminal.addPathHint')}
                  </span>
                ) : null}
              </div>
              {!status.conflict ? (
                <div className={styles.rowActions}>
                  <Button
                    variant={status.installed ? 'ghost' : 'secondary'}
                    size="sm"
                    loading={
                      busyKey ===
                      `cli:${status.installed ? 'remove' : 'install'}`
                    }
                    disabled={anyBusy}
                    onClick={() =>
                      onAction(status.installed ? 'remove' : 'install')
                    }
                  >
                    {status.installed
                      ? t('settings.terminal.removeLauncher')
                      : t('settings.terminal.installLauncher')}
                  </Button>
                </div>
              ) : null}
            </div>
            {status.conflict ? (
              <div className={styles.cardRow}>
                <div className={styles.cardMain}>
                  <span className={styles.cardTitle}>
                    {t('settings.terminal.bundledCommand')}
                  </span>
                  <code className={cn(styles.monoPath, 'selectable')}>
                    {status.command}
                  </code>
                </div>
              </div>
            ) : null}
          </>
        ) : error ? (
          <div className={styles.cardRow}>
            <span className={styles.error} role="alert">
              {error}
            </span>
          </div>
        ) : (
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>
                <span>{t('settings.terminal.launcher')}</span>
                <span className={styles.badge}>
                  {t('settings.integrations.cli.devOnlyBadge')}
                </span>
              </div>
              <span className={styles.cardSub}>
                {t('settings.integrations.cli.devOnlyDetail')}
              </span>
            </div>
          </div>
        )}
      </div>
    </>
  )
}

export function ManagedScriptsSection({
  scripts,
  onReveal,
  t,
}: {
  scripts: readonly ManagedInternalScriptItem[]
  onReveal: (path: string) => void
  t: TranslateFn
}) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <p className={styles.groupLabel}>
        {t('settings.integrations.scripts.group')}
      </p>
      <div data-integrations-managed-scripts="true" className={styles.card}>
        <div className={styles.cardRow}>
          <button
            type="button"
            className="flex flex-1 items-center justify-between gap-2 border-0 bg-transparent p-0 text-left text-ink text-[length:var(--vela-text-sm)] font-medium"
            aria-expanded={open}
            onClick={() => setOpen((cur) => !cur)}
          >
            <span>
              {t('settings.integrations.scripts.toggle', {
                count: scripts.length,
              })}
            </span>
            {open ? (
              <ChevronDown
                size={15}
                className="text-muted"
                aria-hidden="true"
              />
            ) : (
              <ChevronRight
                size={15}
                className="text-muted"
                aria-hidden="true"
              />
            )}
          </button>
        </div>

        {open ? (
          <>
            <div className={styles.cardRow}>
              <span className={styles.cardSub}>
                {t('settings.integrations.scripts.desc')}
              </span>
            </div>
            {scripts.map((script) => {
              const title =
                script.id === 'pi-telemetry'
                  ? t('settings.integrations.scripts.piTelemetryTitle')
                  : t('settings.integrations.scripts.herdrShellRestTitle')
              return (
                <div
                  key={script.id}
                  data-managed-script={script.id}
                  className={styles.cardRow}
                >
                  <div className={styles.cardMain}>
                    <div className={styles.cardTitle}>
                      <span>{title}</span>
                      <span className={styles.badge}>
                        {script.exists
                          ? formatStorageBytes(script.sizeBytes ?? 0)
                          : t('settings.integrations.scripts.notCreated')}
                      </span>
                    </div>
                    <code className={cn(styles.monoPath, 'selectable')}>
                      {script.path}
                    </code>
                  </div>
                  {script.exists ? (
                    <div className={styles.rowActions}>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => onReveal(script.path)}
                      >
                        <FolderOpen size={13} aria-hidden="true" />
                        <span>{t('settings.logs.reveal')}</span>
                      </Button>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </>
        ) : null}
      </div>
    </>
  )
}
