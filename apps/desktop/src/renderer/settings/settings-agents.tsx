import { ChevronRight, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import type { HerdrSettings, HerdrSnapshot } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import {
  refreshHerdrSettings,
  updateHerdrSettings,
  useHerdrSettings,
} from '../herdr/herdr-settings-store.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Switch } from '../ui/switch.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { vela } from '../vela.ts'
import { HerdrAutoSleepRow } from './herdr-auto-sleep-row.tsx'
import { HerdrDefaultAgentRow } from './herdr-default-agent-row.tsx'
import { VelaModelsSection } from './models.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'
import {
  SettingsPaneHeader,
  useHerdrSnapshotState,
} from './settings-shared.tsx'
import { SkillExtractionSection } from './skill-extraction-section.tsx'

function formatRuntimeSummary(
  snapshot: HerdrSnapshot | null,
  liveCount: number,
  t: TranslateFn,
): {
  label: string
  detail?: string
  connected: boolean
} {
  if (!snapshot) {
    return {
      label: t('settings.herdr.statusChecking'),
      detail: t('settings.herdr.statusCheckingDetail'),
      connected: false,
    }
  }
  if (snapshot.connection === 'connected') {
    const version = snapshot.version
      ? `herdr-core ${snapshot.version}`
      : 'herdr-core'
    const core = snapshot.coreName ? ` (${snapshot.coreName})` : ''
    const terminals = t('settings.herdr.machines.liveTerminals', {
      count: liveCount,
    })
    return {
      label: t('settings.agents.connectedSummary', {
        version: `${version}${core}`,
        terminals,
      }),
      connected: true,
    }
  }
  if (snapshot.connection === 'disabled') {
    return {
      label: t('settings.herdr.statusDisabled'),
      detail: t('settings.herdr.statusDisabledDetail'),
      connected: false,
    }
  }
  if (snapshot.connection === 'unavailable') {
    return {
      label: t('settings.herdr.statusUnavailable'),
      detail: snapshot.error || t('settings.herdr.statusUnavailableDetail'),
      connected: false,
    }
  }
  return {
    label: t('settings.herdr.statusNotRunning'),
    detail: snapshot.error || t('settings.herdr.statusNotRunningDetail'),
    connected: false,
  }
}

/** `Settings › Agents & Models`: launch defaults, Vela CLI & utility models, and local runtime. */
export function SettingsAgents({
  settings,
  highlightRowId,
}: {
  settings: SettingsState
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const herdrSettings = useHerdrSettings()
  const [reconnecting, setReconnecting] = useState(false)
  const [socketOpen, setSocketOpen] = useState(false)
  const [copiedSocket, setCopiedSocket] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const snapshot = useHerdrSnapshotState(setError)
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    if (highlightRowId === 'row-herdr-runtime') {
      setSocketOpen(true)
    }
  }, [highlightRowId])

  useEffect(() => {
    mountedRef.current = true
    void refreshHerdrSettings()
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const totalLive = useMemo(
    () =>
      (snapshot?.terminals ?? []).filter((term) => term.state === 'live')
        .length,
    [snapshot],
  )
  const runtime = formatRuntimeSummary(snapshot, totalLive, t)

  const handleSaveSettings = async (patch: Partial<HerdrSettings>) => {
    setError(null)
    try {
      await updateHerdrSettings(patch)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    }
  }

  const handleReconnect = async () => {
    if (!vela?.herdr?.reconnect) return
    setError(null)
    setReconnecting(true)
    try {
      await vela.herdr.reconnect()
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setReconnecting(false)
    }
  }

  const handleCopySocket = async () => {
    const sock = snapshot?.socketPath
    if (!sock) return
    setError(null)
    try {
      await vela.copyMessageCode(sock)
      if (!mountedRef.current) return
      setCopiedSocket(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedSocket(false)
      }, 1500)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    }
  }

  return (
    <div data-settings-agents="true" className="flex flex-col gap-[10px]">
      <SettingsPaneHeader
        title={t('settings.agents.title')}
        note={t('settings.agents.note')}
        error={error}
      />

      <p className={styles.groupLabel}>
        <TurningText text={t('settings.agents.defaultsGroup')} delayMs={40} />
      </p>
      <div className={styles.card}>
        <HerdrDefaultAgentRow
          value={herdrSettings.defaultAgent}
          highlighted={highlightRowId === 'row-default-agent'}
          onChange={(defaultAgent) => void handleSaveSettings({ defaultAgent })}
        />
        <div
          id="row-bypass"
          data-search-hit={highlightRowId === 'row-bypass' ? 'true' : undefined}
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.bypassLabel')}
              checked={herdrSettings.bypassPermissionsByDefault}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ bypassPermissionsByDefault: checked })
              }
            />
            <span className={styles.cardSub}>
              {renderRichText(
                t('settings.herdr.bypassSub', {
                  agy: richToken('agy'),
                  pi: richToken('pi'),
                }),
                { agy: <code>agy</code>, pi: <code>pi</code> },
              )}
            </span>
          </div>
        </div>
        <HerdrAutoSleepRow
          value={herdrSettings.autoSleepMinutes}
          highlighted={highlightRowId === 'row-auto-sleep'}
          onChange={(autoSleepMinutes) =>
            void handleSaveSettings({ autoSleepMinutes })
          }
        />
      </div>

      <VelaModelsSection settings={settings} highlightRowId={highlightRowId} />

      <SkillExtractionSection
        settings={settings}
        highlightRowId={highlightRowId}
      />

      <p className={styles.groupLabel}>
        <TurningText text={t('settings.agents.runtimeGroup')} delayMs={80} />
      </p>
      <div className={styles.card}>
        <div
          id="row-herdr-runtime"
          data-herdr-runtime-row="true"
          data-search-hit={
            highlightRowId === 'row-herdr-runtime' ? 'true' : undefined
          }
          className={styles.disclosureWrap}
        >
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>
                <span>{t('settings.agents.runtimeLabel')}</span>
                <span
                  className={cn(
                    styles.statusInline,
                    runtime.connected && 'text-live-dot font-medium',
                  )}
                >
                  <span
                    className={cn(
                      styles.statusDot,
                      runtime.connected ? 'bg-live-dot' : 'bg-subtle',
                    )}
                    aria-hidden="true"
                  />
                  <span>{runtime.label}</span>
                </span>
              </div>
              {runtime.detail ? (
                <span className={styles.cardSub}>{runtime.detail}</span>
              ) : null}
            </div>
            <div className={styles.rowActions}>
              <Button
                variant="secondary"
                size="sm"
                loading={reconnecting}
                disabled={reconnecting || snapshot?.connection === 'disabled'}
                onClick={() => void handleReconnect()}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>{t('settings.herdr.reconnect')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={socketOpen}
                onClick={() => setSocketOpen((open) => !open)}
              >
                <span>{t('settings.agents.detailsBtn')}</span>
                <span
                  className={styles.disclosureChevron}
                  data-open={socketOpen ? 'true' : 'false'}
                  aria-hidden="true"
                >
                  <ChevronRight size={14} />
                </span>
              </Button>
            </div>
          </div>

          <Collapsible open={socketOpen}>
            <div
              data-herdr-socket-details="true"
              className={cn(
                styles.disclosureBody,
                'flex items-center justify-between gap-3',
              )}
            >
              <div className={styles.cardMain}>
                <span className={styles.cardSub}>
                  {t('settings.herdr.socketLabel')}
                </span>
                <code className={cn(styles.monoPath, 'selectable')}>
                  {snapshot?.socketPath ?? t('settings.herdr.socketUnset')}
                </code>
              </div>
              {snapshot?.socketPath ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t('settings.agents.copySocketAria')}
                  onClick={() => void handleCopySocket()}
                >
                  <CopyIcon copied={copiedSocket} size={12.5} />
                  <span>
                    {copiedSocket
                      ? t('common.action.copied')
                      : t('common.action.copy')}
                  </span>
                </Button>
              ) : null}
            </div>
          </Collapsible>
        </div>
      </div>
    </div>
  )
}
