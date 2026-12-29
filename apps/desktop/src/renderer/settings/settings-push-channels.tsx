import { ChevronRight } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  MobileBridgeNotificationPatch,
  MobileBridgeState,
} from '../../shared/mobile-bridge.ts'
import { Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'
import { useMobileBridgeSubscription } from './settings-shared.tsx'

function extractHost(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    return new URL(trimmed).host
  } catch {
    return trimmed
  }
}

function formatChannelStatus(
  enabled: boolean,
  url: string,
  t: TranslateFn,
): { label: string; active: boolean } {
  const host = extractHost(url)
  if (enabled && host) {
    return {
      label: t('settings.notifications.configuredOn', { host }),
      active: true,
    }
  }
  if (host) {
    return { label: t('settings.notifications.disabled'), active: false }
  }
  return { label: t('settings.notifications.notConfigured'), active: false }
}

/** Collapsible Bark & Lark external push webhook channels inside `Settings › Notifications`. */
export function PushChannelsSection({
  highlightRowId,
}: {
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const mobileBridge = vela?.mobileBridge
  const [state, setState] = useState<MobileBridgeState | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [barkOpen, setBarkOpen] = useState(false)
  const [larkOpen, setLarkOpen] = useState(false)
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
  const [feedback, setFeedback] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const barkDirtyRef = useRef(false)
  const larkDirtyRef = useRef(false)
  const savingChannelRef = useRef<'bark' | 'lark' | null>(null)
  const hydratedRef = useRef(false)

  useEffect(() => {
    if (highlightRowId === 'row-bark') setBarkOpen(true)
    if (highlightRowId === 'row-lark') setLarkOpen(true)
  }, [highlightRowId])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useMobileBridgeSubscription(
    (next) => {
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
    },
    (message) => setActionError(message),
  )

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
    if (checked && !barkUrl.trim()) setBarkOpen(true)
    setBarkEnabled(checked)
    const ok = await saveNotificationsPatch(
      'bark',
      { barkEnabled: checked },
      checked
        ? t('settings.mobile.barkEnabledFeedback')
        : t('settings.mobile.barkDisabledFeedback'),
    )
    if (!ok && mountedRef.current && savedNotif) {
      setBarkEnabled(savedNotif.barkEnabled)
    }
  }

  const handleToggleLark = async (checked: boolean) => {
    if (!loaded) return
    if (checked && !larkUrl.trim()) setLarkOpen(true)
    setLarkEnabled(checked)
    const ok = await saveNotificationsPatch(
      'lark',
      { larkEnabled: checked },
      checked
        ? t('settings.mobile.larkEnabledFeedback')
        : t('settings.mobile.larkDisabledFeedback'),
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
        t('settings.mobile.barkSavedFeedback'),
      )
      if (!saved) return
    } else if (target === 'lark' && larkDirty) {
      const saved = await saveNotificationsPatch(
        'lark',
        buildLarkSavePatch(),
        t('settings.mobile.larkSavedFeedback'),
      )
      if (!saved) return
    }

    setTestingChannel(target)
    try {
      const result = await mobileBridge.testNotification(target)
      if (!mountedRef.current) return
      const targetName = target === 'bark' ? 'Bark' : 'Lark'
      if (result.ok) {
        showFeedback(t('settings.mobile.testSent', { target: targetName }))
      } else {
        setActionError(
          result.error ||
            t('settings.mobile.testFailed', { target: targetName }),
        )
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setTestingChannel(null)
    }
  }

  const barkStatus = formatChannelStatus(barkEnabled, barkUrl, t)
  const larkStatus = formatChannelStatus(larkEnabled, larkUrl, t)
  const larkHasSecret = savedNotif?.larkHasSecret === true

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          {t('settings.notifications.pushGroup')}
        </p>
        {feedback ? (
          <output className={styles.microFeedback}>{feedback}</output>
        ) : null}
      </div>

      {actionError ? (
        <p className={styles.error} role="alert">
          {actionError}
        </p>
      ) : null}

      <div className={styles.card} data-push-channels-card="true">
        <div
          id="row-bark"
          data-push-channel="bark"
          data-search-hit={highlightRowId === 'row-bark' ? 'true' : undefined}
          className={styles.disclosureWrap}
        >
          <div className={styles.cardRow}>
            <button
              type="button"
              className="flex flex-1 min-w-0 flex-col gap-[2px] border-0 bg-transparent p-0 text-left cursor-default"
              aria-expanded={barkOpen}
              onClick={() => setBarkOpen((open) => !open)}
            >
              <div className={styles.cardTitle}>
                <span>{t('settings.mobile.barkTitle')}</span>
                <span
                  className={cn(
                    styles.statusInline,
                    barkStatus.active && 'text-live-dot font-medium',
                  )}
                >
                  <span
                    className={cn(
                      styles.statusDot,
                      barkStatus.active ? 'bg-live-dot' : 'bg-subtle',
                    )}
                    aria-hidden="true"
                  />
                  <span>{barkStatus.label}</span>
                </span>
              </div>
              <span className={styles.cardSub}>
                {renderRichText(
                  t('settings.mobile.barkDesc', {
                    deepLink: richToken('link'),
                  }),
                  { link: <code>vela://terminal/…</code> },
                )}
              </span>
            </button>
            <div className={styles.rowActions}>
              <Switch
                className="gap-0"
                label=""
                aria-label={t('settings.mobile.barkEnableAria')}
                checked={barkEnabled}
                disabled={!loaded || savingChannel !== null}
                onCheckedChange={(checked) => void handleToggleBark(checked)}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('settings.notifications.expandAria', {
                  channel: 'Bark',
                })}
                aria-expanded={barkOpen}
                onClick={() => setBarkOpen((open) => !open)}
              >
                <span
                  className={styles.disclosureChevron}
                  data-open={barkOpen ? 'true' : 'false'}
                  aria-hidden="true"
                >
                  <ChevronRight size={14} />
                </span>
              </Button>
            </div>
          </div>

          <Collapsible open={barkOpen}>
            <div
              className={cn(styles.disclosureBody, 'flex items-center gap-2')}
            >
              <Input
                type="url"
                aria-label={t('settings.mobile.barkUrlAria')}
                className="font-mono text-[12px]"
                value={barkUrl}
                disabled={!loaded || savingChannel !== null}
                placeholder="https://api.day.app/<device-key>"
                onChange={(event) => setBarkUrl(event.target.value)}
              />
              <Button
                variant="secondary"
                size="sm"
                loading={testingChannel === 'bark'}
                disabled={
                  !loaded ||
                  !barkUrl.trim() ||
                  savingChannel !== null ||
                  testingChannel !== null
                }
                onClick={() => void handleTestChannel('bark')}
              >
                {t('settings.mobile.test')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={savingChannel === 'bark'}
                disabled={
                  !loaded ||
                  !barkDirty ||
                  savingChannel !== null ||
                  testingChannel !== null
                }
                onClick={() =>
                  void saveNotificationsPatch(
                    'bark',
                    { barkEnabled, barkUrl: barkUrl.trim() || null },
                    t('settings.mobile.barkSavedFeedback'),
                  )
                }
              >
                {t('common.action.save')}
              </Button>
            </div>
          </Collapsible>
        </div>

        <div
          id="row-lark"
          data-push-channel="lark"
          data-search-hit={highlightRowId === 'row-lark' ? 'true' : undefined}
          className={styles.disclosureWrap}
        >
          <div className={styles.cardRow}>
            <button
              type="button"
              className="flex flex-1 min-w-0 flex-col gap-[2px] border-0 bg-transparent p-0 text-left cursor-default"
              aria-expanded={larkOpen}
              onClick={() => setLarkOpen((open) => !open)}
            >
              <div className={styles.cardTitle}>
                <span>{t('settings.mobile.larkTitle')}</span>
                <span
                  className={cn(
                    styles.statusInline,
                    larkStatus.active && 'text-live-dot font-medium',
                  )}
                >
                  <span
                    className={cn(
                      styles.statusDot,
                      larkStatus.active ? 'bg-live-dot' : 'bg-subtle',
                    )}
                    aria-hidden="true"
                  />
                  <span>{larkStatus.label}</span>
                </span>
                {larkHasSecret && !clearLarkSecret ? (
                  <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-subtle">
                    <span
                      className="size-[5px] flex-none rounded-full bg-live-dot"
                      aria-hidden="true"
                    />
                    <span>{t('settings.mobile.larkSecretSaved')}</span>
                  </span>
                ) : null}
              </div>
              <span className={styles.cardSub}>
                {t('settings.mobile.larkDesc')}
              </span>
            </button>
            <div className={styles.rowActions}>
              <Switch
                className="gap-0"
                label=""
                aria-label={t('settings.mobile.larkEnableAria')}
                checked={larkEnabled}
                disabled={!loaded || savingChannel !== null}
                onCheckedChange={(checked) => void handleToggleLark(checked)}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('settings.notifications.expandAria', {
                  channel: 'Lark',
                })}
                aria-expanded={larkOpen}
                onClick={() => setLarkOpen((open) => !open)}
              >
                <span
                  className={styles.disclosureChevron}
                  data-open={larkOpen ? 'true' : 'false'}
                  aria-hidden="true"
                >
                  <ChevronRight size={14} />
                </span>
              </Button>
            </div>
          </div>

          <Collapsible open={larkOpen}>
            <div className={cn(styles.disclosureBody, 'flex flex-col gap-2')}>
              <div className="flex items-center gap-2">
                <Input
                  type="url"
                  aria-label={t('settings.mobile.larkUrlAria')}
                  className="font-mono text-[12px]"
                  value={larkUrl}
                  disabled={!loaded || savingChannel !== null}
                  placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
                  onChange={(event) => setLarkUrl(event.target.value)}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  loading={testingChannel === 'lark'}
                  disabled={
                    !loaded ||
                    !larkUrl.trim() ||
                    savingChannel !== null ||
                    testingChannel !== null
                  }
                  onClick={() => void handleTestChannel('lark')}
                >
                  {t('settings.mobile.test')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={savingChannel === 'lark'}
                  disabled={
                    !loaded ||
                    !larkDirty ||
                    savingChannel !== null ||
                    testingChannel !== null
                  }
                  onClick={() =>
                    void saveNotificationsPatch(
                      'lark',
                      buildLarkSavePatch(),
                      t('settings.mobile.larkSavedFeedback'),
                    )
                  }
                >
                  {t('common.action.save')}
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  type="password"
                  autoComplete="new-password"
                  aria-label={t('settings.mobile.larkSecretAria')}
                  className="font-mono text-[12px]"
                  value={larkSecretDraft}
                  disabled={
                    !loaded || savingChannel !== null || clearLarkSecret
                  }
                  placeholder={
                    clearLarkSecret
                      ? t('settings.mobile.larkSecretClearingPlaceholder')
                      : larkHasSecret
                        ? t('settings.mobile.larkSecretSavedPlaceholder')
                        : t('settings.mobile.larkSecretOptionalPlaceholder')
                  }
                  onChange={(event) => setLarkSecretDraft(event.target.value)}
                />
                {larkHasSecret ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!loaded || savingChannel !== null}
                    onClick={() => {
                      setClearLarkSecret((prev) => {
                        const next = !prev
                        if (next) setLarkSecretDraft('')
                        return next
                      })
                    }}
                  >
                    {clearLarkSecret
                      ? t('settings.mobile.larkKeepSecret')
                      : t('settings.mobile.larkClearSecret')}
                  </Button>
                ) : null}
              </div>
            </div>
          </Collapsible>
        </div>
      </div>
    </>
  )
}
