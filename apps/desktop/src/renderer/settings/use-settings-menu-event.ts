import { useCallback, useEffect, useState } from 'react'
import { vela } from '../vela.ts'
import {
  type CanonicalSettingsSection,
  normalizeSettingsSection,
  type SettingsSection,
} from './settings-section.ts'

/** Opens the requested Settings section when triggered from the native OS menu. */
function useSettingsMenuEvent(
  openSettingsSection: (section: SettingsSection) => void,
): void {
  useEffect(() => {
    return vela.onEvent((event) => {
      if (event.type === 'open_settings') {
        openSettingsSection(event.section ?? 'general')
      }
    })
  }, [openSettingsSection])
}

/** Manages Settings route requests and OS menu shortcut bindings for `App`. */
export function useAppSettingsNavigation(
  navigateToSettings: (onProceed: () => void) => void,
) {
  const [settingsRequest, setSettingsRequest] = useState<{
    section: CanonicalSettingsSection
    seq: number
  }>({ section: 'general', seq: 0 })

  const openSection = useCallback(
    (section: SettingsSection) => {
      const canonical = normalizeSettingsSection(section)
      navigateToSettings(() => {
        setSettingsRequest((prev) => ({
          section: canonical,
          seq: prev.seq + 1,
        }))
      })
    },
    [navigateToSettings],
  )
  useSettingsMenuEvent(openSection)

  const openGeneral = useCallback(() => openSection('general'), [openSection])
  const openAppearance = useCallback(
    () => openSection('appearance'),
    [openSection],
  )
  const openAgents = useCallback(() => openSection('agents'), [openSection])
  const openAbout = useCallback(() => openSection('about'), [openSection])

  return {
    settingsRequest,
    openSection,
    openGeneral,
    openAppearance,
    openAgents,
    openAbout,
  }
}
