import { useState } from 'react'
import type {
  ChatTextSize,
  SettingsState,
  ThemePreference,
} from '../../shared/bridge.ts'
import { savePreferences } from '../store.ts'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { Row } from './row.tsx'
import { styles } from './settings-page-styles.ts'
import { Terminal } from './terminal.tsx'

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'high-contrast', label: 'High contrast' },
]

const CHAT_SIZE_OPTIONS: { value: ChatTextSize; label: string }[] = [
  { value: 'small', label: 'Small' },
  { value: 'default', label: 'Default' },
  { value: 'large', label: 'Large' },
  { value: 'xl', label: 'XL' },
]

/** General paths, appearance, and desktop lifecycle preferences. */
export function General({ settings }: { settings: SettingsState }) {
  const [error, setError] = useState('')
  const updatePref = (
    patch: Partial<
      Pick<
        SettingsState,
        'theme' | 'chatTextSize' | 'stopDaemonOnQuit' | 'notificationsMuted'
      >
    >,
  ) => {
    setError('')
    void savePreferences(patch).catch((cause) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    )
  }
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
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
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
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <label className={styles.cardTitle} htmlFor="general-theme">
              Theme
            </label>
            <span className={styles.cardSub}>
              Follows your system appearance by default.
            </span>
          </div>
          <Select
            id="general-theme"
            label="Theme"
            value={settings.theme}
            options={THEME_OPTIONS}
            hideDot
            className={styles.rowControl}
            onChange={(theme) => updatePref({ theme })}
          />
        </div>
        <div className={styles.cardRow}>
          <label className={styles.cardTitle} htmlFor="general-chat-size">
            Chat text size
          </label>
          <Select
            id="general-chat-size"
            label="Chat text size"
            value={settings.chatTextSize}
            options={CHAT_SIZE_OPTIONS}
            hideDot
            className={styles.rowControl}
            onChange={(chatTextSize) => updatePref({ chatTextSize })}
          />
        </div>
      </div>
      <Terminal />
      <p className={styles.groupLabel}>Notifications</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Mute notification sounds"
              checked={settings.notificationsMuted === true}
              onCheckedChange={(notificationsMuted) =>
                updatePref({ notificationsMuted })
              }
            />
            <span className={styles.cardSub}>
              Background notifications still appear when a run finishes or needs
              you, without playing a sound.
            </span>
          </div>
        </div>
      </div>
      <p className={styles.groupLabel}>Lifecycle</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Stop background service when quitting Vela"
              checked={settings.stopDaemonOnQuit}
              onCheckedChange={(stopDaemonOnQuit) =>
                updatePref({ stopDaemonOnQuit })
              }
            />
            <span className={styles.cardSub}>
              Off by default so Lark groups and scheduled routines keep running
              when you close this window.
            </span>
          </div>
        </div>
      </div>
    </>
  )
}
