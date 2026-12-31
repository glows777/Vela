/**
 * Group 4 (`External Terminal Hooks, CLI & Scripts`) for `Settings › Integrations`.
 */

import { FolderOpen } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
  DesktopEngineHooksSnapshot,
  DesktopExternalHookItem,
  ManagedInternalScriptItem,
} from '../../shared/integrations.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Switch } from '../ui/switch.tsx'
import { formatStorageBytes } from './logs-data.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import {
  DisclosureChevron,
  type IntegrationBadgeTone,
  integrationBadgeClass,
  StatusDotText,
} from './settings-integrations-shared.tsx'
import { hubStyles } from './settings-integrations-styles.ts'
import { styles } from './settings-page-styles.ts'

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

function renderDiffLines(diff: string) {
  const counts = new Map<string, number>()
  return diff.split('\n').map((line) => {
    const occurrence = (counts.get(line) ?? 0) + 1
    counts.set(line, occurrence)
    return (
      <span
        key={`${line}:${occurrence}`}
        className={cn(
          'block',
          line.startsWith('+') && !line.startsWith('+++')
            ? 'text-live-dot'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'text-accent-ink'
              : undefined,
        )}
      >
        {line}
      </span>
    )
  })
}

function DisclosureTriggerButton({
  open,
  onToggle,
  title,
  subtitle,
  trailing,
}: {
  open: boolean
  onToggle: () => void
  title: string
  subtitle: string
  trailing?: React.ReactNode
}) {
  return (
    <button
      type="button"
      className={styles.disclosureTrigger}
      aria-expanded={open}
      onClick={onToggle}
    >
      <div className={styles.cardMain}>
        <span className={styles.cardTitle}>{title}</span>
        <span className={styles.cardSub}>{subtitle}</span>
      </div>
      {trailing ?? <DisclosureChevron open={open} />}
    </button>
  )
}

/** External terminal status hooks disclosure (Claude Code / Codex CLI with Diff preview + `<Switch />`). */
export function HostHooksSection({
  hooks,
  busyKey,
  anyBusy,
  onAction,
  highlighted = false,
  defaultOpen = false,
  embedded = false,
  t,
}: {
  hooks: DesktopEngineHooksSnapshot
  busyKey: string | null
  anyBusy: boolean
  onAction: (id: DesktopEngineHookId, action: DesktopEngineHookAction) => void
  highlighted?: boolean
  defaultOpen?: boolean
  embedded?: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>(
    {},
  )

  useEffect(() => {
    if (highlighted) setOpen(true)
  }, [highlighted])

  const installedCount = hooks.external.filter(
    (item) => item.state === 'installed' || item.state === 'outdated',
  ).length

  const toggleDiff = (id: string) => {
    setExpandedDiffs((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const content = (
    <div
      id="row-hooks"
      data-integrations-hooks="true"
      data-search-hit={highlighted ? 'true' : undefined}
      className={embedded ? styles.disclosureWrap : styles.card}
    >
      <DisclosureTriggerButton
        open={open}
        onToggle={() => setOpen((cur) => !cur)}
        title={t('settings.integrations.hooks.extTitle')}
        subtitle={t('settings.integrations.hooks.extDesc')}
        trailing={
          <div className={styles.rowActions}>
            <StatusDotText live={installedCount > 0}>
              {t('settings.integrations.hooks.extInstalledCount', {
                installed: installedCount,
                total: hooks.external.length || 2,
              })}
            </StatusDotText>
            <DisclosureChevron open={open} />
          </div>
        }
      />

      <Collapsible open={open}>
        <div>
          {hooks.external.map((item) => {
            const badge = describeExternalHookBadge(item, t)
            const hasDiff = item.diff.trim().length > 0
            const diffOpen = Boolean(expandedDiffs[item.id])
            const title =
              item.id === 'claude'
                ? t('settings.integrations.hooks.claudeExternalTitle')
                : t('settings.integrations.hooks.codexExternalTitle')
            const checked =
              item.state === 'installed' || item.state === 'outdated'
            const canInstall = item.actions.includes('install')
            const canRemove = item.actions.includes('remove')
            const switchDisabled =
              anyBusy ||
              item.state === 'invalid_json' ||
              (checked ? !canRemove : !canInstall)

            return (
              <div
                key={item.id}
                data-integration-hook={item.id}
                className={hubStyles.subRowStack}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className={hubStyles.engineRowLeft}>
                    <AgentIcon engine={item.id} size={14} />
                    <div className={styles.cardMain}>
                      <div className={styles.cardTitle}>
                        <span className={hubStyles.engineRowTitle}>
                          {title}
                        </span>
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
                            t(
                              'settings.integrations.hooks.invalidJsonFallback',
                            )}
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
                  </div>

                  <div className={styles.rowActions}>
                    {hasDiff ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-expanded={diffOpen}
                        onClick={() => toggleDiff(item.id)}
                      >
                        {diffOpen
                          ? t('settings.integrations.hooks.hideDiff')
                          : t('settings.integrations.hooks.previewDiff')}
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
                    <Switch
                      data-exthook-switch={item.id}
                      checked={checked}
                      disabled={switchDisabled}
                      aria-label={t(
                        'settings.integrations.hooks.extSwitchAria',
                        { engine: item.title },
                      )}
                      onCheckedChange={(nextChecked) => {
                        if (nextChecked && canInstall) {
                          onAction(item.id, 'install')
                        } else if (!nextChecked && canRemove) {
                          onAction(item.id, 'remove')
                        }
                      }}
                    />
                  </div>
                </div>

                {hasDiff ? (
                  <Collapsible open={diffOpen}>
                    <pre data-hook-diff={item.id} className={hubStyles.diffPre}>
                      {renderDiffLines(item.diff)}
                    </pre>
                  </Collapsible>
                ) : null}
              </div>
            )
          })}
        </div>
      </Collapsible>
    </div>
  )

  if (embedded) return content
  return (
    <>
      <p className={styles.groupLabel}>
        {t('settings.integrations.hooks.group')}
      </p>
      {content}
    </>
  )
}

/** `vela` CLI launcher row (standalone or embedded in Group 4 card). */
export function CliLauncherSection({
  status,
  error,
  busyKey,
  anyBusy,
  onAction,
  highlighted = false,
  embedded = false,
  t,
}: {
  status: TerminalStatus | null
  error?: string
  busyKey: string | null
  anyBusy: boolean
  onAction: (action: TerminalAction) => void
  highlighted?: boolean
  embedded?: boolean
  t: TranslateFn
}) {
  const inner = (
    <div
      id="row-cli-launcher"
      data-integrations-cli="true"
      data-search-hit={highlighted ? 'true' : undefined}
      className={embedded ? styles.disclosureWrap : styles.card}
    >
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
                    busyKey === `cli:${status.installed ? 'remove' : 'install'}`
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
            <div className={hubStyles.subRow}>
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
  )

  if (embedded) return inner
  return (
    <>
      <p className={styles.groupLabel}>{t('settings.terminal.cliGroup')}</p>
      {inner}
    </>
  )
}

/** Read-only internal runtime scripts disclosure (`<Collapsible />`, standalone or embedded in Group 4 card). */
export function ManagedScriptsSection({
  scripts,
  onReveal,
  embedded = false,
  t,
}: {
  scripts: readonly ManagedInternalScriptItem[]
  onReveal: (path: string) => void
  embedded?: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(false)

  const inner = (
    <div
      data-integrations-managed-scripts="true"
      className={embedded ? styles.disclosureWrap : styles.card}
    >
      <DisclosureTriggerButton
        open={open}
        onToggle={() => setOpen((cur) => !cur)}
        title={t('settings.integrations.scripts.toggle', {
          count: scripts.length,
        })}
        subtitle={t('settings.integrations.scripts.desc')}
      />

      <Collapsible open={open}>
        <div>
          {scripts.map((script) => {
            const title =
              script.id === 'pi-telemetry'
                ? t('settings.integrations.scripts.piTelemetryTitle')
                : t('settings.integrations.scripts.herdrShellRestTitle')
            return (
              <div
                key={script.id}
                data-managed-script={script.id}
                className={hubStyles.subRow}
              >
                <div className={styles.cardMain}>
                  <div className={styles.cardTitle}>
                    <span className={hubStyles.engineRowTitle}>{title}</span>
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
        </div>
      </Collapsible>
    </div>
  )

  if (embedded) return inner
  return (
    <>
      <p className={styles.groupLabel}>
        {t('settings.integrations.scripts.group')}
      </p>
      {inner}
    </>
  )
}
