import {
  Box,
  Info,
  Layers,
  type LucideIcon,
  MessagesSquare,
  ScrollText,
  Settings,
  Smartphone,
  Sparkles,
  Terminal,
} from 'lucide-react'
import { LayoutGroup, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import { velaMotion } from '../ui/motion.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { About } from './about.tsx'
import { Environments } from './environments.tsx'
import { General } from './general.tsx'
import { Lark } from './lark.tsx'
import { LogsData } from './logs-data.tsx'
import { Models } from './models.tsx'
import { SettingsArtifacts } from './settings-artifacts.tsx'
import { SettingsHerdr } from './settings-herdr.tsx'
import { SettingsMobile } from './settings-mobile.tsx'
import { styles } from './settings-page-styles.ts'

export type SettingsSection =
  | 'general'
  | 'models'
  | 'lark'
  | 'herdr'
  | 'mobile'
  | 'artifacts'
  | 'environments'
  | 'logs'
  | 'about'

const SECTIONS: { id: SettingsSection; label: string; icon: LucideIcon }[] = [
  { id: 'general', label: 'General', icon: Settings },
  { id: 'models', label: 'Models', icon: Sparkles },
  { id: 'lark', label: 'Lark', icon: MessagesSquare },
  { id: 'herdr', label: 'Herdr', icon: Terminal },
  { id: 'mobile', label: 'Mobile', icon: Smartphone },
  { id: 'artifacts', label: 'Artifacts', icon: Layers },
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
  const reduced = useReducedMotion() ?? false
  const [{ section, direction }, setNav] = useState<{
    section: SettingsSection
    direction: 1 | -1
  }>(() => ({
    section: requestedSection?.seq ? requestedSection.section : 'general',
    direction: 1,
  }))

  const selectSection = useCallback((next: SettingsSection) => {
    setNav((prev) => {
      if (prev.section === next) return prev
      const prevIndex = SECTIONS.findIndex((item) => item.id === prev.section)
      const nextIndex = SECTIONS.findIndex((item) => item.id === next)
      return { section: next, direction: nextIndex >= prevIndex ? 1 : -1 }
    })
  }, [])

  useEffect(() => {
    if (requestedSection && requestedSection.seq > 0) {
      selectSection(requestedSection.section)
    }
  }, [requestedSection, selectSection])

  return (
    <div className={styles.page}>
      <div className={styles.column}>
        <h1 className={styles.title}>Settings</h1>
        <div className={styles.body}>
          <LayoutGroup id="settings-nav">
            <motion.nav
              layoutScroll
              className={styles.nav}
              aria-label="Settings sections"
            >
              {SECTIONS.map((item) => {
                const active = section === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.navRow}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => selectSection(item.id)}
                  >
                    {active ? (
                      <NavPill
                        layoutId="settings-nav-pill"
                        dependency={section}
                        className={styles.navPill}
                      />
                    ) : null}
                    <span className={styles.navIcon} aria-hidden="true">
                      <item.icon size={15} />
                    </span>
                    <span className="relative z-[1]">{item.label}</span>
                  </button>
                )
              })}
            </motion.nav>
          </LayoutGroup>
          <motion.section
            key={section}
            className={styles.panel}
            initial={reduced ? false : { opacity: 0, y: direction * 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={
              reduced
                ? velaMotion.instant
                : {
                    duration: velaMotion.duration.fast,
                    ease: [...velaMotion.ease.standard],
                  }
            }
          >
            {section === 'lark' ? (
              <Lark settings={settings.lark} />
            ) : section === 'herdr' ? (
              <SettingsHerdr />
            ) : section === 'mobile' ? (
              <SettingsMobile />
            ) : section === 'artifacts' ? (
              <SettingsArtifacts />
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
          </motion.section>
        </div>
      </div>
    </div>
  )
}
