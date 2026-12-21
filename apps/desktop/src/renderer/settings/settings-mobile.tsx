/**
 * `Settings › Mobile` section: embedded Mobile Host Bridge toggle & live status,
 * one-click private Tailscale Serve HTTPS (`:8443`), QR pairing, and push webhooks.
 */

import { Check, RefreshCw } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type {
  MobileBridgeNotificationPatch,
  MobileBridgeState,
} from '../../shared/mobile-bridge.ts'
import { errorMessage } from '../errors.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import {
  MobileNotificationsCard,
  MobilePairingStep,
} from './settings-mobile-sections.tsx'
import { styles } from './settings-page-styles.ts'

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

function formatBridgeStatus(state: MobileBridgeState | null): {
  label: string
  detail: string
  tone: 'live' | 'warn' | 'muted'
} {
  if (!state) {
    return {
      label: 'Checking…',
      detail: 'Reading Mobile Bridge status.',
      tone: 'muted',
    }
  }
  if (state.status === 'error') {
    if (state.errorCode === 'port_in_use') {
      return {
        label: `Port ${state.port} busy`,
        detail: `Another Host Bridge is already listening on ${state.localBindAddress}. Stop it or refresh.`,
        tone: 'warn',
      }
    }
    return {
      label: 'Error',
      detail: state.errorMessage || 'Could not start Mobile Bridge.',
      tone: 'warn',
    }
  }
  if (state.status === 'starting') {
    return {
      label: 'Starting…',
      detail: state.localBindAddress,
      tone: 'muted',
    }
  }
  if (state.status === 'running') {
    const clientsLabel =
      state.connectedClients > 0
        ? `${state.connectedClients} ${state.connectedClients === 1 ? 'iPhone' : 'iPhones'} connected`
        : 'Waiting for phone'
    return {
      label: `Running · ${clientsLabel}`,
      detail: state.localBindAddress,
      tone: 'live',
    }
  }
  return {
    label: 'Off',
    detail: 'Turn on to pair Vela for iPhone over private Tailscale HTTPS.',
    tone: 'muted',
  }
}

export function SettingsMobile() {
  const mobileBridge = vela?.mobileBridge
  const [state, setState] = useState<MobileBridgeState | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [tailscaleBusy, setTailscaleBusy] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const [barkEnabled, setBarkEnabled] = useState(false)
  const [barkUrl, setBarkUrl] = useState('')
  const [larkEnabled, setLarkEnabled] = useState(false)
  const [larkUrl, setLarkUrl] = useState('')
  const [larkSecretDraft, setLarkSecretDraft] = useState('')
  const [clearLarkSecret, setClearLarkSecret] = useState(false)
  const [savingChannel, setSavingChannel] = useState<'bark' | 'lark' | null>(
    null,
  )
  const [testingChannel, setTestingChannel] = useState<'bark' | 'lark' | null>(
    null,
  )

  const mountedRef = useRef(true)
  const barkDirtyRef = useRef(false)
  const larkDirtyRef = useRef(false)
  const savingChannelRef = useRef<'bark' | 'lark' | null>(null)
  const hydratedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    if (!mobileBridge) {
      setActionError('Mobile Host Bridge IPC is unavailable in this session.')
      return () => {
        mountedRef.current = false
      }
    }

    const applyState = (next: MobileBridgeState) => {
      if (!mountedRef.current) return
      setState(next)
      setLoaded(true)
      if (!hydratedRef.current) {
        hydratedRef.current = true
        setBarkEnabled(next.notifications.barkEnabled)
        setBarkUrl(next.notifications.barkUrl)
        setLarkEnabled(next.notifications.larkEnabled)
        setLarkUrl(next.notifications.larkWebhookUrl)
        setLarkSecretDraft('')
        setClearLarkSecret(false)
        return
      }
      if (savingChannelRef.current !== 'bark') {
        setBarkEnabled(next.notifications.barkEnabled)
      }
      if (!barkDirtyRef.current) {
        setBarkUrl(next.notifications.barkUrl)
      }
      if (savingChannelRef.current !== 'lark') {
        setLarkEnabled(next.notifications.larkEnabled)
      }
      if (!larkDirtyRef.current) {
        setLarkUrl(next.notifications.larkWebhookUrl)
      }
    }

    const off = mobileBridge.onState(applyState)
    void mobileBridge.getState().then(applyState, (cause) => {
      if (mountedRef.current) setActionError(errorMessage(cause))
    })

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void mobileBridge.getState().then(applyState, () => {})
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      mountedRef.current = false
      document.removeEventListener('visibilitychange', onVisibilityChange)
      off()
    }
  }, [])

  const savedNotif = state?.notifications
  const barkDirty =
    loaded &&
    savedNotif !== undefined &&
    barkUrl.trim() !== savedNotif.barkUrl.trim()
  const larkDirty =
    loaded &&
    savedNotif !== undefined &&
    (larkUrl.trim() !== savedNotif.larkWebhookUrl.trim() ||
      larkSecretDraft.trim().length > 0 ||
      clearLarkSecret)

  barkDirtyRef.current = barkDirty
  larkDirtyRef.current = larkDirty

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
        showFeedback('Refreshed Bridge and Tailscale Serve status.')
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
        showFeedback(`Mobile Bridge started on ${next.localBindAddress}.`)
      } else if (!nextEnabled) {
        showFeedback('Mobile Bridge stopped.')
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
        `Enabled private Tailscale HTTPS on :${next.tailscale.httpsPort} → ${next.localBindAddress}.`,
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
          `Disabled Tailscale Serve proxy on :${next.tailscale.httpsPort}.`,
        )
      } else {
        setActionError(
          `Tailscale Serve listener on port :${next.tailscale.httpsPort} is still active.`,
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
      showFeedback(
        'Rotated bearer token. Previously paired devices were disconnected.',
      )
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setRotating(false)
    }
  }

  const handleCopy = async (id: string, value: string, message: string) => {
    try {
      await vela.copyMessageCode(value)
      if (!mountedRef.current) return
      setCopiedId(id)
      showFeedback(message)
      window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedId((current) => (current === id ? null : current))
        }
      }, 1500)
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    }
  }

  const saveNotificationsPatch = async (
    channel: 'bark' | 'lark',
    patch: MobileBridgeNotificationPatch,
    successMessage: string,
  ): Promise<boolean> => {
    if (!mobileBridge || !loaded) return false
    setActionError(null)
    setFeedback(null)
    savingChannelRef.current = channel
    setSavingChannel(channel)
    try {
      const next = await mobileBridge.saveNotifications(patch)
      if (!mountedRef.current) return false
      setState(next)
      if (channel === 'bark') {
        if ('barkEnabled' in patch) {
          setBarkEnabled(next.notifications.barkEnabled)
        }
        if ('barkUrl' in patch) {
          setBarkUrl(next.notifications.barkUrl)
        }
      } else {
        if ('larkEnabled' in patch) {
          setLarkEnabled(next.notifications.larkEnabled)
        }
        if ('larkWebhookUrl' in patch) {
          setLarkUrl(next.notifications.larkWebhookUrl)
        }
        if ('larkWebhookSecret' in patch) {
          setLarkSecretDraft('')
          setClearLarkSecret(false)
        }
      }
      showFeedback(successMessage)
      return true
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
      return false
    } finally {
      savingChannelRef.current = null
      if (mountedRef.current) setSavingChannel(null)
    }
  }

  const buildLarkSavePatch = (): MobileBridgeNotificationPatch => {
    const patch: MobileBridgeNotificationPatch = {
      larkEnabled,
      larkWebhookUrl: larkUrl.trim() || null,
    }
    if (clearLarkSecret) {
      patch.larkWebhookSecret = null
    } else if (larkSecretDraft.trim().length > 0) {
      patch.larkWebhookSecret = larkSecretDraft.trim()
    }
    return patch
  }

  const handleToggleBark = async (checked: boolean) => {
    if (!loaded) return
    setBarkEnabled(checked)
    const ok = await saveNotificationsPatch(
      'bark',
      { barkEnabled: checked },
      checked
        ? 'Enabled Bark push notifications.'
        : 'Disabled Bark push notifications.',
    )
    if (!ok && mountedRef.current && savedNotif) {
      setBarkEnabled(savedNotif.barkEnabled)
    }
  }

  const handleToggleLark = async (checked: boolean) => {
    if (!loaded) return
    setLarkEnabled(checked)
    const ok = await saveNotificationsPatch(
      'lark',
      { larkEnabled: checked },
      checked
        ? 'Enabled Lark webhook notifications.'
        : 'Disabled Lark webhook notifications.',
    )
    if (!ok && mountedRef.current && savedNotif) {
      setLarkEnabled(savedNotif.larkEnabled)
    }
  }

  const handleTestChannel = async (target: 'bark' | 'lark') => {
    if (!mobileBridge || !loaded) return
    setActionError(null)
    setFeedback(null)

    if (target === 'bark' && barkDirty) {
      const saved = await saveNotificationsPatch(
        'bark',
        { barkEnabled, barkUrl: barkUrl.trim() || null },
        'Saved Bark push settings.',
      )
      if (!saved) return
    } else if (target === 'lark' && larkDirty) {
      const saved = await saveNotificationsPatch(
        'lark',
        buildLarkSavePatch(),
        'Saved Lark webhook settings.',
      )
      if (!saved) return
    }

    setTestingChannel(target)
    try {
      const result = await mobileBridge.testNotification(target)
      if (!mountedRef.current) return
      if (result.ok) {
        showFeedback(
          `Sent test notification to ${target === 'bark' ? 'Bark' : 'Lark'}.`,
        )
      } else {
        setActionError(
          result.error ||
            `Failed to send test notification to ${target === 'bark' ? 'Bark' : 'Lark'}.`,
        )
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setTestingChannel(null)
    }
  }

  const statusInfo = formatBridgeStatus(state)
  const running = state?.status === 'running'
  const ts = state?.tailscale
  const tsConnected = ts?.status === 'connected' && Boolean(ts.httpsUrl)
  const tsUnavailable = ts?.status === 'unavailable'

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>Mobile</h2>
          <p className={styles.note}>
            Pair Vela for iPhone to this Mac over private Tailscale HTTPS.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={refreshing}
          disabled={!loaded || refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw size={13} aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </div>

      {feedback ? (
        <p className={styles.microFeedback} role="status">
          {feedback}
        </p>
      ) : null}

      {actionError ? (
        <div className={ALERT_ERROR} role="alert">
          {actionError}
        </div>
      ) : null}

      {state?.status === 'error' && state.errorMessage ? (
        <div className={ALERT_ERROR} role="alert">
          {state.errorMessage}
        </div>
      ) : null}

      <p className={styles.groupLabel}>Setup flow</p>
      <div className={styles.card} data-mobile-stepper="true">
        <MobileStepRow step={1} status={running ? 'done' : 'current'}>
          <div className="flex items-center justify-between gap-4">
            <div className={styles.cardMain}>
              <span className={cn(styles.cardTitle, 'font-medium')}>
                Enable Mobile Bridge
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
              aria-label="Enable Mobile Bridge"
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
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className={styles.cardMain}>
              <span className={cn(styles.cardTitle, 'font-medium')}>
                Private Tailscale HTTPS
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
                      <span className={styles.monoPath}>{ts.httpsUrl}</span>
                      <span className="opacity-45" aria-hidden="true">
                        ·
                      </span>
                      <span>Private to your Tailnet</span>
                    </>
                  ) : (
                    <>
                      <span className={styles.monoPath}>{ts.httpsUrl}</span>
                      <span className="opacity-45" aria-hidden="true">
                        ·
                      </span>
                      <span>
                        Managed outside Vela Desktop (
                        <code>:{ts.httpsPort}</code>)
                      </span>
                    </>
                  )
                ) : tsUnavailable ? (
                  <span>
                    {ts?.error ||
                      'Tailscale CLI not found. Install and sign in to Tailscale on this Mac.'}
                  </span>
                ) : (
                  <span>
                    Not configured · Private Tailnet HTTPS on{' '}
                    <code>:{ts?.httpsPort ?? 8443}</code> for iOS.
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
                        'Copied Tailscale URL.',
                      )
                    }
                  >
                    <CopyIcon copied={copiedId === 'ts-url'} size={12} />
                    <span>{copiedId === 'ts-url' ? 'Copied' : 'Copy URL'}</span>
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
                      <span>Disable</span>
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
                  <span>Enable Tailscale HTTPS</span>
                </Button>
              )}
            </div>
          </div>
        </MobileStepRow>

        <MobileStepRow
          step={3}
          status={running && tsConnected ? 'current' : 'upcoming'}
          isLast
        >
          <span className={cn(styles.cardTitle, 'font-medium')}>
            Scan with Vela on iPhone
          </span>
          {running && state ? (
            <MobilePairingStep
              state={state}
              loaded={loaded}
              rotating={rotating}
              confirmRotate={confirmRotate}
              copiedId={copiedId}
              onAskRotate={() => setConfirmRotate(true)}
              onCancelRotate={() => setConfirmRotate(false)}
              onConfirmRotate={() => void handleConfirmRotate()}
              onCopy={(id, val, msg) => void handleCopy(id, val, msg)}
            />
          ) : (
            <span className={styles.cardSub}>
              Turn on Mobile Bridge in Step 1 to generate a pairing QR code.
            </span>
          )}
        </MobileStepRow>
      </div>

      <MobileNotificationsCard
        loaded={loaded}
        barkEnabled={barkEnabled}
        barkUrl={barkUrl}
        barkDirty={barkDirty}
        larkEnabled={larkEnabled}
        larkUrl={larkUrl}
        larkHasSecret={savedNotif?.larkHasSecret === true}
        larkSecretDraft={larkSecretDraft}
        clearLarkSecret={clearLarkSecret}
        larkDirty={larkDirty}
        savingChannel={savingChannel}
        testingChannel={testingChannel}
        onToggleBark={(checked) => void handleToggleBark(checked)}
        onBarkUrlChange={setBarkUrl}
        onSaveBark={() =>
          void saveNotificationsPatch(
            'bark',
            { barkEnabled, barkUrl: barkUrl.trim() || null },
            'Saved Bark push settings.',
          )
        }
        onToggleLark={(checked) => void handleToggleLark(checked)}
        onLarkUrlChange={setLarkUrl}
        onLarkSecretDraftChange={setLarkSecretDraft}
        onToggleClearLarkSecret={() => {
          setClearLarkSecret((prev) => {
            const next = !prev
            if (next) setLarkSecretDraft('')
            return next
          })
        }}
        onSaveLark={() =>
          void saveNotificationsPatch(
            'lark',
            buildLarkSavePatch(),
            'Saved Lark webhook settings.',
          )
        }
        onTestChannel={(target) => void handleTestChannel(target)}
      />
    </>
  )
}
