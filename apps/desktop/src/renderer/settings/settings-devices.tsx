/**
 * `Settings › Devices & Mobile`: Remote SSH / `--via` machines and dual-state
 * Mobile Host Bridge (3-step setup rail while unpaired vs calm running summary
 * with collapsible pairing/token management when connected).
 */

import { Check, ChevronRight, RefreshCw } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { MobileBridgeState } from '../../shared/mobile-bridge.ts'
import type { RemoteHostId } from '../../shared/remote-hosts.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Switch } from '../ui/switch.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { vela } from '../vela.ts'
import { HerdrMachinesSection } from './herdr-machines-section.tsx'
import { RemoteHostsSection } from './remote-hosts-section.tsx'
import { RemoteScreenHostSection } from './remote-screen-host-section.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import { MobilePairingStep } from './settings-mobile-pairing.tsx'
import { styles } from './settings-page-styles.ts'
import {
  SettingsPaneHeader,
  useHerdrSnapshotState,
  useMobileBridgeSubscription,
} from './settings-shared.tsx'

const STATUS_DOT = 'size-[6px] flex-none rounded-full'
const ALERT_ERROR =
  'm-0 py-[9px] px-[12px] rounded-[8px] bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.45]'

function MobileStepRow({
  step,
  status,
  isLast = false,
  children,
}: {
  step: 1 | 2 | 3
  status: 'done' | 'current' | 'upcoming'
  isLast?: boolean
  children: ReactNode
}) {
  return (
    <div
      className="vela-mobile-step relative flex items-start gap-3.5 px-4 py-3.5 [&+.vela-mobile-step]:border-t-[0.5px] [&+.vela-mobile-step]:border-t-hairline"
      data-mobile-step={step}
      data-mobile-step-status={status}
    >
      <div
        className="relative flex flex-none flex-col items-center self-stretch pt-0.5"
        aria-hidden="true"
      >
        <span
          data-mobile-step-circle={step}
          className={cn(
            'relative z-[1] grid size-[22px] flex-none place-items-center rounded-full font-mono text-[11px] font-semibold leading-none',
            status === 'done'
              ? 'bg-live-dot text-on-button'
              : status === 'current'
                ? 'bg-button text-on-button'
                : 'bg-fill-quiet text-subtle',
          )}
        >
          {status === 'done' ? <Check size={12} strokeWidth={2.5} /> : step}
        </span>
        {!isLast ? (
          <span
            data-mobile-step-rail={step}
            className={cn(
              'pointer-events-none absolute top-[24px] bottom-[-32px] left-1/2 w-[1.5px] -translate-x-1/2',
              status === 'done' ? 'bg-live-dot/45' : 'bg-tree-guide',
            )}
          />
        ) : null}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">{children}</div>
    </div>
  )
}

function formatBridgeStatus(
  state: MobileBridgeState | null,
  t: TranslateFn,
): { label: string; detail: string; tone: 'live' | 'warn' | 'muted' } {
  if (!state) {
    return {
      label: t('settings.mobile.statusChecking'),
      detail: t('settings.mobile.statusCheckingDetail'),
      tone: 'muted',
    }
  }
  if (state.status === 'error') {
    if (state.errorCode === 'port_in_use') {
      return {
        label: t('settings.mobile.statusPortBusy', { port: state.port }),
        detail: t('settings.mobile.statusPortBusyDetail', {
          address: state.localBindAddress,
        }),
        tone: 'warn',
      }
    }
    return {
      label: t('settings.mobile.statusError'),
      detail: state.errorMessage || t('settings.mobile.statusErrorDetail'),
      tone: 'warn',
    }
  }
  if (state.status === 'starting') {
    return {
      label: t('settings.mobile.statusStarting'),
      detail: state.localBindAddress,
      tone: 'muted',
    }
  }
  if (state.status === 'running') {
    const clients =
      state.connectedClients > 0
        ? t('settings.mobile.statusRunningClients', {
            count: state.connectedClients,
          })
        : t('settings.mobile.statusWaitingPhone')
    return {
      label: t('settings.mobile.statusRunning', { clients }),
      detail: state.localBindAddress,
      tone: 'live',
    }
  }
  return {
    label: t('settings.mobile.statusOff'),
    detail: t('settings.mobile.statusOffDetail'),
    tone: 'muted',
  }
}

export function SettingsDevices({
  settings,
  highlightRowId,
  onOpenRemoteScreen,
}: {
  settings?: SettingsState
  highlightRowId?: string | null
  onOpenRemoteScreen?: (hostId: RemoteHostId) => void
}) {
  const { t } = useI18n()
  const mobileBridge = vela?.mobileBridge
  const [machineError, setMachineError] = useState<string | null>(null)
  const herdrSnapshot = useHerdrSnapshotState(setMachineError)
  const [state, setState] = useState<MobileBridgeState | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [tailscaleBusy, setTailscaleBusy] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [pairOpen, setPairOpen] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useMobileBridgeSubscription(
    (next) => {
      setState(next)
      setLoaded(true)
    },
    (message) => setActionError(message),
  )

  const liveCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const terminal of herdrSnapshot?.terminals ?? []) {
      if (terminal.state !== 'live') continue
      const key = terminal.machine ?? ''
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [herdrSnapshot])
  const localLive = liveCounts.get('') ?? 0
  const herdrConnected = herdrSnapshot?.connection === 'connected'

  const showFeedback = (message: string) => {
    setActionError(null)
    setFeedback(message)
  }

  const handleRefresh = async () => {
    if (!mobileBridge || !loaded) return
    setActionError(null)
    setRefreshing(true)
    try {
      const next = await mobileBridge.refresh()
      if (mountedRef.current) {
        setState(next)
        showFeedback(t('settings.mobile.refreshedFeedback'))
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }

  const handleToggleBridge = async (nextEnabled: boolean) => {
    if (!mobileBridge || !loaded) return
    setActionError(null)
    setFeedback(null)
    setConfirmRotate(false)
    setToggling(true)
    try {
      const next = await mobileBridge.setEnabled(nextEnabled)
      if (!mountedRef.current) return
      setState(next)
      if (nextEnabled && next.status === 'running') {
        showFeedback(
          t('settings.mobile.bridgeStartedFeedback', {
            address: next.localBindAddress,
          }),
        )
      } else if (!nextEnabled) {
        showFeedback(t('settings.mobile.bridgeStoppedFeedback'))
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setToggling(false)
    }
  }

  const handleEnableTailscale = async () => {
    if (!mobileBridge || !loaded) return
    setActionError(null)
    setFeedback(null)
    setTailscaleBusy(true)
    try {
      const next = await mobileBridge.enableTailscale()
      if (!mountedRef.current) return
      setState(next)
      showFeedback(
        t('settings.mobile.tailscaleEnabledFeedback', {
          port: next.tailscale.httpsPort,
          address: next.localBindAddress,
        }),
      )
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setTailscaleBusy(false)
    }
  }

  const handleDisableTailscale = async () => {
    if (!mobileBridge || !loaded) return
    setActionError(null)
    setFeedback(null)
    setTailscaleBusy(true)
    try {
      const next = await mobileBridge.disableTailscale()
      if (!mountedRef.current) return
      setState(next)
      if (next.tailscale.status !== 'connected') {
        showFeedback(
          t('settings.mobile.tailscaleDisabledFeedback', {
            port: next.tailscale.httpsPort,
          }),
        )
      } else {
        setActionError(
          t('settings.mobile.tailscaleStillActiveError', {
            port: next.tailscale.httpsPort,
          }),
        )
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setTailscaleBusy(false)
    }
  }

  const handleConfirmRotate = async () => {
    if (!mobileBridge || !loaded) return
    setActionError(null)
    setFeedback(null)
    setRotating(true)
    try {
      const next = await mobileBridge.rotateToken()
      if (!mountedRef.current) return
      setState(next)
      setConfirmRotate(false)
      showFeedback(t('settings.mobile.rotatedFeedback'))
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setRotating(false)
    }
  }

  const handleCopy = async (id: string, value: string, message?: string) => {
    try {
      await vela.copyMessageCode(value)
      if (!mountedRef.current) return
      setCopiedId(id)
      if (message) showFeedback(message)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setCopiedId((current) => (current === id ? null : current))
        }
      }, 1500)
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    }
  }

  const statusInfo = formatBridgeStatus(state, t)
  const running = state?.status === 'running'
  const ts = state?.tailscale
  const tsConnected = ts?.status === 'connected' && Boolean(ts.httpsUrl)
  const tsUnavailable = ts?.status === 'unavailable'
  const isPairedCalmState =
    running && tsConnected && (state?.connectedClients ?? 0) > 0
  const effectiveActionError =
    actionError ?? (!mobileBridge ? t('settings.mobile.ipcUnavailable') : null)

  const renderTailscaleContent = () => (
    <div className="flex flex-wrap items-center justify-between gap-3 w-full">
      <div className={styles.cardMain}>
        <span className={styles.cardTitle}>
          {t('settings.mobile.tailscaleTitle')}
        </span>
        <span
          className={cn(
            styles.cardSub,
            'inline-flex flex-wrap items-center gap-1.5',
          )}
        >
          <span
            className={cn(
              STATUS_DOT,
              tsConnected
                ? 'bg-live-dot'
                : tsUnavailable
                  ? 'bg-accent'
                  : 'bg-subtle',
            )}
            aria-hidden="true"
          />
          {tsConnected && ts?.httpsUrl ? (
            ts.canDisable ? (
              <>
                <span className={cn(styles.monoPath, 'selectable')}>
                  {ts.httpsUrl}
                </span>
                <span className="opacity-45" aria-hidden="true">
                  ·
                </span>
                <span>{t('settings.mobile.tailscalePrivate')}</span>
              </>
            ) : (
              <>
                <span className={cn(styles.monoPath, 'selectable')}>
                  {ts.httpsUrl}
                </span>
                <span className="opacity-45" aria-hidden="true">
                  ·
                </span>
                <span>
                  {renderRichText(
                    t('settings.mobile.tailscaleManagedOutside', {
                      port: richToken('port'),
                    }),
                    { port: <code>:{ts.httpsPort}</code> },
                  )}
                </span>
              </>
            )
          ) : tsUnavailable ? (
            <span>
              {ts?.error || t('settings.mobile.tailscaleUnavailable')}
            </span>
          ) : (
            <span>
              {renderRichText(
                t('settings.mobile.tailscaleNotConfigured', {
                  port: richToken('port'),
                }),
                { port: <code>:{ts?.httpsPort ?? 8443}</code> },
              )}
            </span>
          )}
        </span>
      </div>
      <div className={styles.rowActions}>
        {tsConnected && ts?.httpsUrl ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                void handleCopy(
                  'ts-url',
                  ts.httpsUrl!,
                  t('settings.mobile.tailscaleCopiedFeedback'),
                )
              }
            >
              <CopyIcon copied={copiedId === 'ts-url'} size={12} />
              <span>
                {copiedId === 'ts-url'
                  ? t('common.action.copied')
                  : t('settings.mobile.copyUrl')}
              </span>
            </Button>
            {ts.canDisable ? (
              <Button
                variant="ghost"
                size="sm"
                className="text-accent-ink hover:bg-accent-soft hover:text-accent-ink"
                loading={tailscaleBusy}
                disabled={!loaded || tailscaleBusy}
                onClick={() => void handleDisableTailscale()}
              >
                <span>{t('settings.mobile.disable')}</span>
              </Button>
            ) : null}
          </>
        ) : (
          <Button
            variant="primary"
            size="sm"
            loading={tailscaleBusy}
            disabled={!loaded || tailscaleBusy}
            onClick={() => void handleEnableTailscale()}
          >
            <span>{t('settings.mobile.enableTailscale')}</span>
          </Button>
        )}
      </div>
    </div>
  )

  const renderPairingStep = (currentState: MobileBridgeState) => (
    <MobilePairingStep
      state={currentState}
      loaded={loaded}
      rotating={rotating}
      confirmRotate={confirmRotate}
      copiedId={copiedId}
      onAskRotate={() => setConfirmRotate(true)}
      onCancelRotate={() => setConfirmRotate(false)}
      onConfirmRotate={() => void handleConfirmRotate()}
      onCopy={(id, val, msg) => void handleCopy(id, val, msg)}
    />
  )

  return (
    <div data-settings-devices="true" className="flex flex-col gap-[10px]">
      <SettingsPaneHeader
        title={t('settings.devices.title')}
        note={t('settings.devices.note')}
        error={machineError}
      />

      <HerdrMachinesSection
        snapshot={herdrSnapshot}
        connected={herdrConnected}
        localLive={localLive}
        liveCounts={liveCounts}
        copiedId={copiedId}
        highlighted={highlightRowId === 'row-machines'}
        onCopy={(id, text) => void handleCopy(id, text)}
        onError={setMachineError}
      />

      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          <TurningText text={t('settings.devices.mobileGroup')} delayMs={65} />
        </p>
        <div className="flex items-center gap-2">
          {feedback ? (
            <output className={styles.microFeedback}>{feedback}</output>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            loading={refreshing}
            disabled={!loaded || refreshing}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </Button>
        </div>
      </div>

      {effectiveActionError ? (
        <div className={ALERT_ERROR} role="alert">
          {effectiveActionError}
        </div>
      ) : null}

      {state?.status === 'error' && state.errorMessage ? (
        <div className={ALERT_ERROR} role="alert">
          {state.errorMessage}
        </div>
      ) : null}

      {isPairedCalmState && state ? (
        <div
          id="row-mobile-bridge"
          data-mobile-paired-summary="true"
          data-search-hit={
            highlightRowId === 'row-mobile-bridge' ? 'true' : undefined
          }
          className={cn(
            styles.card,
            'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
          )}
        >
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>
                <span>{t('settings.devices.bridgeLabel')}</span>
                <span
                  className={cn(
                    styles.statusInline,
                    'text-live-dot font-medium',
                  )}
                >
                  <span
                    className={cn(STATUS_DOT, 'bg-live-dot')}
                    aria-hidden="true"
                  />
                  <span>{statusInfo.label}</span>
                </span>
              </div>
              <span className={cn(styles.cardSub, styles.monoPath)}>
                {statusInfo.detail}
              </span>
            </div>
            <Switch
              className="gap-0"
              label=""
              aria-label={t('settings.mobile.enableBridge')}
              checked={state.enabled}
              disabled={!loaded || toggling}
              onCheckedChange={(checked) => void handleToggleBridge(checked)}
            />
          </div>

          <div className={styles.cardRow}>{renderTailscaleContent()}</div>

          <div className={styles.disclosureWrap}>
            <button
              type="button"
              className={styles.disclosureTrigger}
              aria-expanded={pairOpen}
              onClick={() => setPairOpen((open) => !open)}
            >
              <div className={styles.cardMain}>
                <span className={styles.cardTitle}>
                  {t('settings.devices.pairDisclosureTitle')}
                </span>
                <span className={styles.cardSub}>
                  {t('settings.devices.pairDisclosureSub')}
                </span>
              </div>
              <span
                className={styles.disclosureChevron}
                data-open={pairOpen ? 'true' : 'false'}
                aria-hidden="true"
              >
                <ChevronRight size={14} />
              </span>
            </button>

            <Collapsible open={pairOpen}>
              <div className={styles.disclosureBody}>
                {renderPairingStep(state)}
              </div>
            </Collapsible>
          </div>
        </div>
      ) : (
        <div
          id="row-mobile-bridge"
          data-mobile-stepper="true"
          data-search-hit={
            highlightRowId === 'row-mobile-bridge' ? 'true' : undefined
          }
          className={cn(
            styles.card,
            'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
          )}
        >
          <MobileStepRow step={1} status={running ? 'done' : 'current'}>
            <div className="flex items-center justify-between gap-4">
              <div className={styles.cardMain}>
                <span className={styles.cardTitle}>
                  {t('settings.mobile.enableBridge')}
                </span>
                <span
                  className={cn(
                    styles.cardSub,
                    'inline-flex flex-wrap items-center gap-1.5',
                  )}
                >
                  <span
                    className={cn(
                      STATUS_DOT,
                      statusInfo.tone === 'live'
                        ? 'bg-live-dot'
                        : statusInfo.tone === 'warn'
                          ? 'bg-accent'
                          : 'bg-subtle',
                    )}
                    aria-hidden="true"
                  />
                  <span
                    className={
                      statusInfo.tone === 'live'
                        ? 'font-medium text-live-dot'
                        : statusInfo.tone === 'warn'
                          ? 'font-medium text-accent-ink'
                          : 'font-medium text-muted'
                    }
                  >
                    {statusInfo.label}
                  </span>
                  <span className="opacity-45" aria-hidden="true">
                    ·
                  </span>
                  <span className={running ? styles.monoPath : undefined}>
                    {statusInfo.detail}
                  </span>
                </span>
              </div>
              <Switch
                className="gap-0"
                label=""
                aria-label={t('settings.mobile.enableBridge')}
                checked={state?.enabled ?? false}
                disabled={!loaded || toggling}
                onCheckedChange={(checked) => void handleToggleBridge(checked)}
              />
            </div>
          </MobileStepRow>

          <MobileStepRow
            step={2}
            status={tsConnected ? 'done' : running ? 'current' : 'upcoming'}
          >
            {renderTailscaleContent()}
          </MobileStepRow>

          <MobileStepRow
            step={3}
            status={running && tsConnected ? 'current' : 'upcoming'}
            isLast
          >
            <span className={styles.cardTitle}>
              {t('settings.mobile.step3Title')}
            </span>
            {running && state ? (
              renderPairingStep(state)
            ) : (
              <span className={styles.cardSub}>
                {t('settings.mobile.step3Empty')}
              </span>
            )}
          </MobileStepRow>
        </div>
      )}

      <RemoteHostsSection
        herdrSnapshot={herdrSnapshot}
        copiedId={copiedId}
        highlighted={highlightRowId === 'row-remote-hosts'}
        onCopy={(id, val, msg) => void handleCopy(id, val, msg)}
        onOpenRemoteScreen={onOpenRemoteScreen}
      />

      <RemoteScreenHostSection
        settings={settings}
        highlighted={highlightRowId === 'row-remote-screen-host'}
      />
    </div>
  )
}
