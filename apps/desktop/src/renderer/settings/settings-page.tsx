import {
  Blocks,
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
import type { MessageKey } from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { About } from './about.tsx'
import { Environments } from './environments.tsx'
import { General } from './general.tsx'
import {
  getIntegrationsAttentionCount,
  useIntegrationsBadge,
} from './integrations-badge-store.ts'
import { Lark } from './lark.tsx'
import { LogsData } from './logs-data.tsx'
import { Models } from './models.tsx'
import { SettingsArtifacts } from './settings-artifacts.tsx'
import { SettingsHerdr } from './settings-herdr.tsx'
import { SettingsIntegrations } from './settings-integrations.tsx'
import { SettingsMobile } from './settings-mobile.tsx'
import { styles } from './settings-page-styles.ts'
import type { SettingsSection } from './settings-section.ts'

export type { SettingsSection }

const SECTIONS: {
  id: SettingsSection
  labelKey: Extract<MessageKey, `settings.sections.${string}`>
  icon: LucideIcon
}[] = [
  { id: 'general', labelKey: 'settings.sections.general', icon: Settings },
  { id: 'models', labelKey: 'settings.sections.models', icon: Sparkles },
  { id: 'lark', labelKey: 'settings.sections.lark', icon: MessagesSquare },
  { id: 'herdr', labelKey: 'settings.sections.herdr', icon: Terminal },
  { id: 'mobile', labelKey: 'settings.sections.mobile', icon: Smartphone },
  { id: 'artifacts', labelKey: 'settings.sections.artifacts', icon: Layers },
  {
    id: 'integrations',
    labelKey: 'settings.sections.integrations',
    icon: Blocks,
  },
  { id: 'environments', labelKey: 'settings.sections.environments', icon: Box },
  { id: 'logs', labelKey: 'settings.sections.logs', icon: ScrollText },
  { id: 'about', labelKey: 'settings.sections.about', icon: Info },
]

/** Settings: a section list beside the selected pane. */
export function SettingsPage({
  settings,
  requestedSection,
}: {
  settings: SettingsState
  requestedSection?: { section: SettingsSection; seq: number }
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const integrationsBadge = useIntegrationsBadge()
  const integrationsAttention = getIntegrationsAttentionCount(integrationsBadge)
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
        <h1 className={styles.title}>
          <TurningText text={t('settings.page.title')} delayMs={20} />
        </h1>
        <div className={styles.body}>
          <LayoutGroup id="settings-nav">
            <motion.nav
              layoutScroll
              className={styles.nav}
              aria-label={t('settings.page.sectionsAria')}
            >
              {SECTIONS.map((item, idx) => {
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
                    <span className="relative z-[1]">
                      <TurningText
                        text={t(item.labelKey)}
                        delayMs={25 + idx * 15}
                      />
                    </span>
                    {item.id === 'integrations' && integrationsAttention > 0 ? (
                      <span
                        data-integrations-nav-badge={integrationsAttention}
                        aria-hidden="true"
                        className={cn(
                          'relative z-[1] ml-auto inline-flex flex-none items-center justify-center min-w-[17px] h-[17px] px-[5px] rounded-[var(--vela-radius-pill)] text-[11px] font-semibold tabular-nums',
                          active
                            ? 'bg-on-nav-selected text-nav-selected'
                            : 'bg-accent-soft text-accent-ink',
                        )}
                      >
                        {integrationsAttention}
                      </span>
                    ) : null}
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
              <SettingsHerdr onNavigate={selectSection} />
            ) : section === 'mobile' ? (
              <SettingsMobile />
            ) : section === 'artifacts' ? (
              <SettingsArtifacts onNavigate={selectSection} />
            ) : section === 'integrations' ? (
              <SettingsIntegrations onNavigate={selectSection} />
            ) : section === 'models' ? (
              <Models settings={settings} />
            ) : section === 'environments' ? (
              <Environments />
            ) : section === 'logs' ? (
              <LogsData settings={settings} />
            ) : section === 'about' ? (
              <About settings={settings} />
            ) : (
              <General settings={settings} onNavigate={selectSection} />
            )}
          </motion.section>
        </div>
      </div>
    </div>
  )
}
