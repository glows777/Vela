/**
 * Group 3 (`Vela Injected Prompt`) for `Settings › Integrations`:
 * Master `Inject Vela Desktop host context` switch, 5-engine mechanism table
 * with co-located Antigravity (`vela-desktop-host`) plugin controls, and
 * collapsible read-only static prompt preview.
 */

import { useEffect, useState } from 'react'
import type { HerdrAgyHostContextHookStatus } from '../../shared/herdr-machines.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
} from '../../shared/integrations.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Switch } from '../ui/switch.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import {
  DisclosureChevron,
  type IntegrationBadgeTone,
  integrationBadgeClass,
  StatusDotText,
} from './settings-integrations-shared.tsx'
import { hubStyles } from './settings-integrations-styles.ts'
import { styles } from './settings-page-styles.ts'

const PROMPT_FLAG_ENGINES = [
  {
    id: 'claude',
    title: 'Claude Code',
    flag: '--append-system-prompt',
    noteKey: 'settings.integrations.prompt.flagAppendNote',
  },
  {
    id: 'codex',
    title: 'Codex',
    flag: '-c developer_instructions=…',
    noteKey: 'settings.integrations.prompt.flagCodexNote',
  },
  {
    id: 'pi',
    title: 'pi',
    flag: '--append-system-prompt',
    noteKey: 'settings.integrations.prompt.flagAppendNote',
  },
  {
    id: 'vela',
    title: 'Vela CLI',
    flag: '--append-system-prompt',
    noteKey: 'settings.integrations.prompt.flagAppendNote',
  },
] as const

type PromptFlagEngine = (typeof PROMPT_FLAG_ENGINES)[number]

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

function PromptFlagEngineRow({
  engine,
  injectHostContext,
  t,
}: {
  engine: PromptFlagEngine
  injectHostContext: boolean
  t: TranslateFn
}) {
  return (
    <div data-prompt-engine={engine.id} className={hubStyles.subRow}>
      <div className={hubStyles.engineRowLeft}>
        <AgentIcon engine={engine.id} size={14} />
        <div className={styles.cardMain}>
          <div className={styles.cardTitle}>
            <span className={hubStyles.engineRowTitle}>{engine.title}</span>
            <code className="font-mono text-[11px] text-subtle">
              {engine.flag}
            </code>
          </div>
          <span className={styles.cardSub}>{t(engine.noteKey)}</span>
        </div>
      </div>
      <StatusDotText live={injectHostContext}>
        {injectHostContext
          ? t('settings.integrations.prompt.zeroDiskReady')
          : t('settings.integrations.prompt.followingMasterOff')}
      </StatusDotText>
    </div>
  )
}

/** Group 3 · Vela Injected Prompt (`#row-host-context`) with co-located Antigravity host plugin & prompt preview. */
export function HostContextPromptSection({
  injectHostContext,
  onToggleHostContext,
  agy,
  agyAttentionBroken = false,
  hostContextPreview,
  busyKey,
  anyBusy,
  onHookAction,
  highlighted = false,
  defaultOpen = false,
  t,
}: {
  injectHostContext: boolean
  onToggleHostContext: (enabled: boolean) => void
  agy: HerdrAgyHostContextHookStatus
  agyAttentionBroken?: boolean
  hostContextPreview: string
  busyKey: string | null
  anyBusy: boolean
  onHookAction: (
    id: DesktopEngineHookId,
    action: DesktopEngineHookAction,
  ) => void
  highlighted?: boolean
  defaultOpen?: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [previewOpen, setPreviewOpen] = useState(false)

  useEffect(() => {
    if (highlighted) setOpen(true)
  }, [highlighted])

  const agyInfo = describeAgyHook(agy, t)
  const agyReady = agy.state === 'installed' || agy.state === 'outdated'
  const readyCount = 4 + (agyReady ? 1 : 0)

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          {t('settings.integrations.prompt.group')}
        </p>
        <span className={hubStyles.groupHint}>
          {t('settings.integrations.prompt.groupHint')}
        </span>
      </div>

      <div
        id="row-host-context"
        data-settings-herdr-host-context="true"
        data-integrations-prompt="true"
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        <div className={hubStyles.disclosureRow}>
          <button
            type="button"
            className="flex flex-1 flex-col gap-[2px] min-w-0 border-0 bg-transparent p-0 text-left cursor-default"
            aria-expanded={open}
            onClick={() => setOpen((cur) => !cur)}
          >
            <div className={styles.cardTitle}>
              <span>{t('settings.herdr.hostContextLabel')}</span>
              {!injectHostContext ? (
                <span className={styles.badge}>
                  {t('settings.integrations.prompt.offBadge')}
                </span>
              ) : agy.state === 'outdated' ? (
                <span className={integrationBadgeClass('attention')}>
                  {t('settings.integrations.prompt.agyUpdateBadge')}
                </span>
              ) : agy.state === 'absent' && agyAttentionBroken ? (
                <span className={integrationBadgeClass('attention')}>
                  {t('settings.integrations.prompt.agyMissingBadge')}
                </span>
              ) : (
                <StatusDotText live>
                  {t('settings.integrations.prompt.readyCount', {
                    ready: readyCount,
                    total: 5,
                  })}
                </StatusDotText>
              )}
            </div>
            <span className={styles.cardSub}>
              {t('settings.integrations.prompt.desc')}
            </span>
          </button>

          <div className={styles.rowActions}>
            <Switch
              data-host-context-switch="true"
              checked={injectHostContext}
              disabled={anyBusy}
              aria-label={t('settings.herdr.hostContextLabel')}
              onCheckedChange={onToggleHostContext}
            />
            <button
              type="button"
              className={hubStyles.disclosureIconBtn}
              aria-expanded={open}
              aria-label={t('settings.integrations.prompt.expandAria')}
              onClick={() => setOpen((cur) => !cur)}
            >
              <DisclosureChevron open={open} />
            </button>
          </div>
        </div>

        <Collapsible open={open}>
          <div>
            {PROMPT_FLAG_ENGINES.slice(0, 2).map((engine) => (
              <PromptFlagEngineRow
                key={engine.id}
                engine={engine}
                injectHostContext={injectHostContext}
                t={t}
              />
            ))}

            {/* Co-located Antigravity SessionStart Hook plugin */}
            <div
              data-integration-hook="agy"
              data-prompt-engine="agy"
              className={hubStyles.subRow}
            >
              <div className={hubStyles.engineRowLeft}>
                <AgentIcon engine="agy" size={14} />
                <div className={styles.cardMain}>
                  <div className={styles.cardTitle}>
                    <span className={hubStyles.engineRowTitle}>
                      {renderRichText(
                        t('settings.integrations.hooks.agyTitle', {
                          agy: richToken('agy'),
                        }),
                        { agy: <code>agy</code> },
                      )}
                    </span>
                    <span
                      data-hook-state={agy.state}
                      className={integrationBadgeClass(agyInfo.tone)}
                    >
                      {agyInfo.label}
                    </span>
                  </div>
                  <code className={cn(styles.monoPath, 'selectable')}>
                    {agy.path}
                  </code>
                  <span className={styles.cardSub}>{agyInfo.detail}</span>
                </div>
              </div>
              <div className={styles.rowActions}>
                {agy.state === 'absent' ? (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={busyKey === 'hook:agy:install'}
                    disabled={anyBusy}
                    onClick={() => onHookAction('agy', 'install')}
                  >
                    {t('settings.artifacts.install')}
                  </Button>
                ) : null}
                {agy.state === 'outdated' ? (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={busyKey === 'hook:agy:update'}
                    disabled={anyBusy}
                    onClick={() => onHookAction('agy', 'update')}
                  >
                    {t('settings.artifacts.update')}
                  </Button>
                ) : null}
                {agy.state === 'installed' || agy.state === 'outdated' ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    loading={busyKey === 'hook:agy:remove'}
                    disabled={anyBusy}
                    onClick={() => onHookAction('agy', 'remove')}
                  >
                    {t('common.action.remove')}
                  </Button>
                ) : null}
              </div>
            </div>

            {PROMPT_FLAG_ENGINES.slice(2).map((engine) => (
              <PromptFlagEngineRow
                key={engine.id}
                engine={engine}
                injectHostContext={injectHostContext}
                t={t}
              />
            ))}

            {/* Collapsible read-only injected prompt preview */}
            <div className={hubStyles.subRowStack}>
              <div className="flex items-center justify-between gap-3">
                <span className={styles.cardSub}>
                  {t('settings.integrations.prompt.previewHint')}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  data-host-context-preview-toggle="true"
                  aria-expanded={previewOpen}
                  onClick={() => setPreviewOpen((cur) => !cur)}
                >
                  {previewOpen
                    ? t('settings.integrations.prompt.previewHide')
                    : t('settings.integrations.prompt.previewShow')}
                </Button>
              </div>
              <Collapsible open={previewOpen}>
                <pre
                  data-host-context-preview="true"
                  className={hubStyles.promptPre}
                >
                  {hostContextPreview}
                </pre>
              </Collapsible>
            </div>
          </div>
        </Collapsible>
      </div>
    </>
  )
}
