import { useEffect, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import {
  type EngineAvailability,
  type EngineId,
  engineLabel,
  engines,
} from '../../shared/engine.ts'
import { errorMessage } from '../errors.ts'
import { providerOf } from '../format.ts'
import { savePreferences } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { ModelForm } from './model-form.tsx'
import { Row } from './row.tsx'
import styles from './settings-page.module.css'

function engineStatusLabel(
  isVela: boolean,
  loaded: boolean,
  available: boolean,
): string {
  if (isVela) return 'Built-in'
  if (!loaded) return 'Checking…'
  return available ? 'Installed' : 'Unavailable'
}

function engineSubtitle(
  isVela: boolean,
  loaded: boolean,
  available: boolean,
  model: string | undefined,
  reason: string | undefined,
): string {
  if (isVela) {
    return model
      ? `Built-in engine · ${model}`
      : 'Built-in engine (not yet configured)'
  }
  if (!loaded) return 'Checking installation on this computer…'
  if (available) return 'Installed external engine'
  return reason ?? 'Not installed on this computer'
}

/** The model Vela answers with, each row naming the file it writes. */
export function Models({ settings }: { settings: SettingsState }) {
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
          <h2 className={styles.title2}>Models</h2>
          <p className={styles.note}>
            The model Vela answers with and the default engine for new chats. A
            new key is checked with one small request before it is saved.
          </p>
        </div>
        <Button variant="secondary" onClick={() => setEditing(true)}>
          Change model
        </Button>
      </div>
      <p className={styles.groupLabel}>Active model</p>
      <dl className={styles.rows}>
        <Row
          label="Model"
          value={settings.model ?? 'Not set'}
          file="config.json"
        />
        {settings.thinkingLevel ? (
          <Row
            label="Thinking level"
            value={settings.thinkingLevel}
            file="config.json"
          />
        ) : null}
        <Row
          label="API key"
          value={keySource ? 'Saved' : 'Not saved'}
          // Where the credential actually comes from: a key Vela did not store is not in auth.json.
          file={keySource ?? 'auth.json'}
        />
        {provider?.custom ? (
          <Row
            label="Custom provider"
            value={`${provider.name} · ${provider.models.map((item) => item.id).join(', ')}`}
            file="config.json"
          />
        ) : null}
      </dl>

      <p className={styles.groupLabel}>Engines &amp; default</p>
      <p className={styles.note}>
        Used for new local chats, workspaces, and projects unless overridden.
      </p>
      {defaultUnavailable ? (
        <p className={styles.error} role="alert">
          {engineLabel(activeDefault)} is currently unavailable
          {defaultEntry?.reason ? ` (${defaultEntry.reason})` : ''}. New chats
          fall back to Vela until it is reinstalled or you choose another
          default.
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
                Could not check installed engines: {driversError}
              </span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setDriverSeq((seq) => seq + 1)}
            >
              Retry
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
            const statusText = engineStatusLabel(isVela, loaded, available)
            const subtitle = engineSubtitle(
              isVela,
              loaded,
              available,
              settings.model,
              entry?.reason,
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
                      <span
                        className={`${styles.badge} ${styles.badgeDefault}`}
                      >
                        Default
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
                        ? 'Saving…'
                        : 'Set as default'}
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
          title="Change the model"
          description="Vela checks the key with one small request before saving it."
        >
          <ModelForm
            settings={settings}
            submitLabel="Verify and save"
            done={() => setEditing(false)}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
