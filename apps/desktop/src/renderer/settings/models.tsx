import { useEffect, useState } from 'react'
import {
  type SettingsState,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../shared/bridge.ts'
import {
  type EngineAvailability,
  type EngineId,
  engineLabel,
  engines,
} from '../../shared/engine.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { providerOf } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { savePreferences } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { ModelForm } from './model-form.tsx'
import { Row } from './row.tsx'
import { styles } from './settings-page-styles.ts'

function engineStatusLabel(
  isVela: boolean,
  loaded: boolean,
  available: boolean,
  t: TranslateFn,
): string {
  if (isVela) return t('settings.models.engineStatusBuiltIn')
  if (!loaded) return t('settings.models.engineStatusChecking')
  return available
    ? t('settings.models.engineStatusInstalled')
    : t('settings.models.engineStatusUnavailable')
}

function engineSubtitle(
  isVela: boolean,
  loaded: boolean,
  available: boolean,
  model: string | undefined,
  reason: string | undefined,
  t: TranslateFn,
): string {
  if (isVela) {
    return model
      ? t('settings.models.engineSubBuiltIn', { model })
      : t('settings.models.engineSubBuiltInUnset')
  }
  if (!loaded) return t('settings.models.engineSubChecking')
  if (available) return t('settings.models.engineSubInstalled')
  return reason ?? t('settings.models.engineSubUnavailable')
}

function formatThinkingLevel(level: string, t: TranslateFn): string {
  if ((THINKING_LEVELS as readonly string[]).includes(level)) {
    return t(`settings.models.thinking.${level as ThinkingLevel}`)
  }
  return level
}

/** The model Vela answers with, each row naming the file it writes. */
export function Models({ settings }: { settings: SettingsState }) {
  const { t } = useI18n()
  const [editing, setEditing] = useState(false)
  const [drivers, setDrivers] = useState<EngineAvailability[]>()
  const [driversError, setDriversError] = useState('')
  const [driverSeq, setDriverSeq] = useState(0)
  const [savingDriver, setSavingDriver] = useState<EngineId>()
  const [saveError, setSaveError] = useState('')

  useEffect(() => {
    void driverSeq
    let active = true
    setDriversError('')
    void vela
      .listDrivers()
      .then((rows) => {
        if (active) setDrivers(rows)
      })
      .catch((cause) => {
        if (active) setDriversError(errorMessage(cause))
      })
    return () => {
      active = false
    }
  }, [driverSeq])

  const provider = settings.providers.find(
    (item) => item.name === providerOf(settings.model),
  )
  const keySource = provider?.credential
  const activeDefault: EngineId = settings.defaultDriver ?? 'vela'
  const byId = new Map((drivers ?? []).map((entry) => [entry.id, entry]))
  const defaultEntry = byId.get(activeDefault)
  const defaultUnavailable =
    drivers !== undefined &&
    activeDefault !== 'vela' &&
    defaultEntry?.available !== true

  const selectDefault = async (driver: EngineId) => {
    if (savingDriver || driver === activeDefault) return
    setSavingDriver(driver)
    setSaveError('')
    try {
      await savePreferences({ defaultDriver: driver })
    } catch (cause) {
      setSaveError(errorMessage(cause))
    } finally {
      setSavingDriver(undefined)
    }
  }

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>{t('settings.models.title')}</h2>
          <p className={styles.note}>{t('settings.models.note')}</p>
        </div>
        <Button variant="secondary" onClick={() => setEditing(true)}>
          {t('settings.models.changeButton')}
        </Button>
      </div>
      <p className={styles.groupLabel}>{t('settings.models.activeGroup')}</p>
      <dl className={styles.rows}>
        <Row
          label={t('settings.models.model')}
          value={settings.model ?? t('settings.models.notSet')}
          file="config.json"
        />
        {settings.thinkingLevel ? (
          <Row
            label={t('settings.models.thinkingLevel')}
            value={formatThinkingLevel(settings.thinkingLevel, t)}
            file="config.json"
          />
        ) : null}
        <Row
          label={t('settings.models.apiKey')}
          value={
            keySource
              ? t('settings.models.apiKeySaved')
              : t('settings.models.apiKeyNotSaved')
          }
          // Where the credential actually comes from: a key Vela did not store is not in auth.json.
          file={keySource ?? 'auth.json'}
        />
        {provider?.custom ? (
          <Row
            label={t('settings.models.customProvider')}
            value={`${provider.name} · ${provider.models.map((item) => item.id).join(', ')}`}
            file="config.json"
          />
        ) : null}
      </dl>

      <p className={styles.groupLabel}>{t('settings.models.enginesGroup')}</p>
      <p className={styles.note}>{t('settings.models.enginesNote')}</p>
      {defaultUnavailable ? (
        <p className={styles.error} role="alert">
          {defaultEntry?.reason
            ? t('settings.models.unavailableFallbackReason', {
                engine: engineLabel(activeDefault),
                reason: defaultEntry.reason,
              })
            : t('settings.models.unavailableFallback', {
                engine: engineLabel(activeDefault),
              })}
        </p>
      ) : null}
      {saveError ? (
        <p className={styles.error} role="alert">
          {saveError}
        </p>
      ) : null}
      {driversError ? (
        <div className={styles.card}>
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <span className={styles.error} role="alert">
                {t('settings.models.driversCheckError', {
                  error: driversError,
                })}
              </span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setDriverSeq((seq) => seq + 1)}
            >
              {t('common.action.retry')}
            </Button>
          </div>
        </div>
      ) : (
        <div className={styles.card}>
          {engines.map((engine) => {
            const entry = byId.get(engine.value)
            const isVela = engine.value === 'vela'
            const available = isVela || entry?.available === true
            const isDefault = activeDefault === engine.value
            const loaded = drivers !== undefined
            const statusText = engineStatusLabel(isVela, loaded, available, t)
            const subtitle = engineSubtitle(
              isVela,
              loaded,
              available,
              settings.model,
              entry?.reason,
              t,
            )
            return (
              <div
                key={engine.value}
                className={styles.cardRow}
                data-engine-id={engine.value}
              >
                <div className={styles.cardMain}>
                  <div className={styles.cardTitle}>
                    <span>{engine.label}</span>
                    {isDefault ? (
                      <span className={cn(styles.badge, styles.badgeDefault)}>
                        {t('settings.models.defaultBadge')}
                      </span>
                    ) : null}
                    <span className={styles.badge}>{statusText}</span>
                  </div>
                  <div className={styles.cardSub}>{subtitle}</div>
                </div>
                <div className={styles.rowActions}>
                  {isDefault ? null : (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={
                        savingDriver !== undefined ||
                        (!isVela && (drivers === undefined || !available))
                      }
                      onClick={() => void selectDefault(engine.value)}
                    >
                      {savingDriver === engine.value
                        ? t('settings.models.saving')
                        : t('settings.models.setDefault')}
                    </Button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent
          title={t('settings.models.changeDialogTitle')}
          description={t('settings.models.changeDialogDesc')}
        >
          <ModelForm
            settings={settings}
            submitLabel={t('projects.setup.submitVerifySave')}
            done={() => setEditing(false)}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
