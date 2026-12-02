import { useState } from 'react'
import type { SettingsState, ThemePreference } from '../../shared/bridge.ts'
import { Field } from '../components/field.tsx'
import { savePreferences } from '../store.ts'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { Row } from './row.tsx'
import styles from './settings-page.module.css'

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'high-contrast', label: 'High contrast' },
]

/** General paths, appearance, and desktop lifecycle preferences. */
export function General({ settings }: { settings: SettingsState }) {
  const [pending, setPending] = useState(false)
  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>General</h2>
          <p className={styles.note}>
            Where Vela keeps its files, how it looks, and how the app quits.
          </p>
        </div>
      </div>
      <p className={styles.groupLabel}>Files</p>
      <dl className={styles.rows}>
        <Row label="Vela folder" value={settings.folder} file="VELA_DIR" />
        <Row
          label="Config file"
          value={settings.files.config}
          file="config.json"
        />
      </dl>
      <p className={styles.groupLabel}>Appearance</p>
      <div className={styles.heading}>
        <Field
          label="Theme"
          htmlFor="general-theme"
          note="Follows your system appearance by default. Saved in desktop-preferences.json."
        >
          <Select
            id="general-theme"
            label="Theme"
            value={settings.theme}
            disabled={pending}
            options={THEME_OPTIONS}
            onChange={(theme) => {
              setPending(true)
              void savePreferences({ theme }).finally(() => setPending(false))
            }}
          />
        </Field>
      </div>
      <p className={styles.groupLabel}>Lifecycle</p>
      <div className={styles.heading}>
        <Switch
          label="Stop background service when quitting Vela"
          checked={settings.stopDaemonOnQuit}
          disabled={pending}
          onCheckedChange={(stopDaemonOnQuit) => {
            setPending(true)
            void savePreferences({ stopDaemonOnQuit }).finally(() =>
              setPending(false),
            )
          }}
        />
        <p className={styles.note}>
          Off by default so Lark groups and scheduled routines keep running when
          you close this window.
        </p>
      </div>
    </>
  )
}
