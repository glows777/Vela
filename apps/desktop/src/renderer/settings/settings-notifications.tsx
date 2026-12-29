import { BellOff, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  DesktopPreferences,
  NotificationStyle,
  SettingsState,
} from '../../shared/bridge.ts'
import type { HerdrSettings } from '../../shared/herdr.ts'
import { savePreferences } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import {
  refreshHerdrSettings,
  toggleMutedEntry,
  updateHerdrSettings,
  useHerdrSettings,
} from '../herdr/herdr-settings-store.ts'
import {
  buildHerdrSidebarModel,
  herdrDisplayTitle,
} from '../herdr/herdr-sidebar-model.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { styles } from './settings-page-styles.ts'
import { PushChannelsSection } from './settings-push-channels.tsx'
import {
  SettingsPaneHeader,
  useHerdrSnapshotState,
} from './settings-shared.tsx'

function formatMutedSpaceLabel(
  key: string,
  spaceLabels: ReadonlyMap<string, string>,
): string {
  const known = spaceLabels.get(key)
  if (known) return known
  const sep = key.indexOf('::')
  if (sep < 0) return key
  const machine = key.slice(0, sep)
  const rawId = key.slice(sep + 2)
  const cleanId = rawId.startsWith('folder:') ? rawId.slice(7) : rawId
  return machine ? `${machine} · ${cleanId}` : cleanId
}

/** `Settings › Notifications`: Desktop alerts, Agent turn rules, muted items, and Bark/Lark webhooks. */
export function SettingsNotifications({
  settings,
  highlightRowId,
}: {
  settings: SettingsState
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const herdrSettings = useHerdrSettings()
  const snapshot = useHerdrSnapshotState()
  const [error, setError] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    void refreshHerdrSettings()
    return () => {
      mountedRef.current = false
    }
  }, [])

  const updatePref = (
    patch: Partial<
      Pick<DesktopPreferences, 'notificationStyle' | 'notificationsMuted'>
    >,
  ) => {
    setError('')
    void savePreferences(patch).catch((cause) => {
      if (mountedRef.current) setError(errorMessage(cause))
    })
  }

  const handleSaveHerdr = async (patch: Partial<HerdrSettings>) => {
    setError('')
    try {
      await updateHerdrSettings(patch)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    }
  }

  const notificationStyleOptions = useMemo<
    { value: NotificationStyle; label: string }[]
  >(
    () => [
      {
        value: 'hud',
        label: t('settings.general.notifications.styleOption.hud'),
      },
      {
        value: 'native',
        label: t('settings.general.notifications.styleOption.native'),
      },
      {
        value: 'off',
        label: t('settings.general.notifications.styleOption.off'),
      },
    ],
    [t],
  )

  const spaceLabels = useMemo(() => {
    const map = new Map<string, string>()
    if (!snapshot) return map
    const model = buildHerdrSidebarModel(snapshot)
    for (const group of model.machines) {
      for (const space of group.spaces) {
        map.set(
          space.key,
          group.machine ? `${group.machine} · ${space.name}` : space.name,
        )
      }
    }
    return map
  }, [snapshot])

  const terminalLabels = useMemo(() => {
    const map = new Map<string, string>()
    if (!snapshot) return map
    for (const terminal of snapshot.terminals) {
      map.set(terminal.address, herdrDisplayTitle(terminal, snapshot))
    }
    return map
  }, [snapshot])

  const totalMuted =
    herdrSettings.mutedSpaces.length + herdrSettings.mutedTerminals.length
  const soundsEnabled = settings.notificationsMuted !== true

  return (
    <div
      data-settings-notifications="true"
      className="flex flex-col gap-[10px]"
    >
      <SettingsPaneHeader
        title={t('settings.notifications.title')}
        note={t('settings.notifications.note')}
        error={error}
      />

      <p className={styles.groupLabel}>
        <TurningText
          text={t('settings.notifications.desktopGroup')}
          delayMs={40}
        />
      </p>
      <div className={styles.card}>
        <div
          id="row-notif-style"
          data-search-hit={
            highlightRowId === 'row-notif-style' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <label
              className={styles.cardTitle}
              htmlFor="general-notification-style"
            >
              {t('settings.general.notifications.style')}
            </label>
            <span className={styles.cardSub}>
              {t('settings.general.notifications.styleSub')}
            </span>
          </div>
          <Select
            id="general-notification-style"
            label={t('settings.general.notifications.style')}
            value={settings.notificationStyle ?? 'hud'}
            options={notificationStyleOptions}
            hideDot
            className={styles.rowControl}
            onChange={(notificationStyle) => updatePref({ notificationStyle })}
          />
        </div>
        <div
          id="row-notif-sound"
          data-search-hit={
            highlightRowId === 'row-notif-sound' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              data-notification-sounds-switch="true"
              label={t('settings.notifications.sounds')}
              checked={soundsEnabled}
              onCheckedChange={(enabled) =>
                updatePref({ notificationsMuted: !enabled })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.notifications.soundsSub')}
            </span>
          </div>
        </div>
      </div>

      <p className={styles.groupLabel}>
        <TurningText
          text={t('settings.notifications.agentGroup')}
          delayMs={65}
        />
      </p>
      <div className={styles.card}>
        <div
          id="row-notif-turn"
          data-search-hit={
            highlightRowId === 'row-notif-turn' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.notifyTurnLabel')}
              checked={herdrSettings.notifyOnTurnComplete}
              onCheckedChange={(checked) =>
                void handleSaveHerdr({ notifyOnTurnComplete: checked })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.herdr.notifyTurnSub')}
            </span>
          </div>
        </div>

        <div
          id="row-suppress-herdr"
          data-search-hit={
            highlightRowId === 'row-suppress-herdr' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.suppressHerdrLabel')}
              checked={herdrSettings.suppressWhenHerdrFrontmost}
              onCheckedChange={(checked) =>
                void handleSaveHerdr({ suppressWhenHerdrFrontmost: checked })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.herdr.suppressHerdrSub')}
            </span>
          </div>
        </div>

        {totalMuted > 0 ? (
          <div className={styles.cardRow} data-herdr-muted-list="true">
            <div className={styles.cardMain}>
              <div className="flex items-center justify-between gap-2">
                <span className={styles.cardTitle}>
                  <BellOff
                    size={13}
                    className="text-muted"
                    aria-hidden="true"
                  />
                  <span>
                    {t('settings.herdr.mutedHeading', { count: totalMuted })}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void handleSaveHerdr({
                      mutedSpaces: [],
                      mutedTerminals: [],
                    })
                  }
                >
                  {t('settings.herdr.unmuteAll')}
                </Button>
              </div>
              <div className={styles.credList}>
                {herdrSettings.mutedSpaces.map((spaceKey) => {
                  const label = formatMutedSpaceLabel(spaceKey, spaceLabels)
                  return (
                    <button
                      key={`space:${spaceKey}`}
                      type="button"
                      className={cn(
                        styles.credItem,
                        'inline-flex items-center gap-1.5 hover:text-ink hover:border-border-strong',
                      )}
                      title={t('settings.herdr.unmuteSpaceTitle', { label })}
                      onClick={() =>
                        void handleSaveHerdr({
                          mutedSpaces: toggleMutedEntry(
                            herdrSettings.mutedSpaces,
                            spaceKey,
                          ),
                        })
                      }
                    >
                      <span>
                        {t('settings.herdr.mutedSpaceItem', { label })}
                      </span>
                      <X size={11} aria-hidden="true" />
                    </button>
                  )
                })}
                {herdrSettings.mutedTerminals.map((address) => {
                  const label = terminalLabels.get(address) ?? address
                  return (
                    <button
                      key={`term:${address}`}
                      type="button"
                      className={cn(
                        styles.credItem,
                        'inline-flex items-center gap-1.5 hover:text-ink hover:border-border-strong',
                      )}
                      title={t('settings.herdr.unmuteAgentTitle', {
                        label,
                        address,
                      })}
                      onClick={() =>
                        void handleSaveHerdr({
                          mutedTerminals: toggleMutedEntry(
                            herdrSettings.mutedTerminals,
                            address,
                          ),
                        })
                      }
                    >
                      <span>{label}</span>
                      <X size={11} aria-hidden="true" />
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <PushChannelsSection highlightRowId={highlightRowId} />
    </div>
  )
}
