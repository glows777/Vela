import {
  Box,
  Info,
  type LucideIcon,
  MessagesSquare,
  ScrollText,
  Settings,
  Sparkles,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import { About } from './about.tsx'
import { Environments } from './environments.tsx'
import { General } from './general.tsx'
import { Lark } from './lark.tsx'
import { LogsData } from './logs-data.tsx'
import { Models } from './models.tsx'
import { styles } from './settings-page-styles.ts'

export type SettingsSection =
  | 'general'
  | 'models'
  | 'lark'
  | 'environments'
  | 'logs'
  | 'about'

const SECTIONS: { id: SettingsSection; label: string; icon: LucideIcon }[] = [
  { id: 'general', label: 'General', icon: Settings },
  { id: 'models', label: 'Models', icon: Sparkles },
  { id: 'lark', label: 'Lark', icon: MessagesSquare },
  { id: 'environments', label: 'Environments', icon: Box },
  { id: 'logs', label: 'Logs & Data', icon: ScrollText },
  { id: 'about', label: 'About', icon: Info },
]

/** Settings: a section list beside the selected pane. */
export function SettingsPage({
  settings,
  requestedSection,
}: {
  settings: SettingsState
  requestedSection?: { section: SettingsSection; seq: number }
}) {
  const [section, setSection] = useState<SettingsSection>(
    requestedSection?.seq ? requestedSection.section : 'general',
  )

  useEffect(() => {
    if (requestedSection && requestedSection.seq > 0) {
      setSection(requestedSection.section)
    }
  }, [requestedSection])

  return (
    <div className={styles.page}>
      <div className={styles.column}>
        <h1 className={styles.title}>Settings</h1>
        <div className={styles.body}>
          <nav className={styles.nav} aria-label="Settings sections">
            {SECTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.navRow}
                aria-current={section === item.id ? 'page' : undefined}
                onClick={() => setSection(item.id)}
              >
                <span className={styles.navIcon} aria-hidden="true">
                  <item.icon size={15} />
                </span>
                {item.label}
              </button>
            ))}
          </nav>
          <section key={section} className={styles.panel}>
            {section === 'lark' ? (
              <Lark settings={settings.lark} />
            ) : section === 'models' ? (
              <Models settings={settings} />
            ) : section === 'environments' ? (
              <Environments />
            ) : section === 'logs' ? (
              <LogsData settings={settings} />
            ) : section === 'about' ? (
              <About settings={settings} />
            ) : (
              <General settings={settings} />
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
