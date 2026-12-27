import { useCallback, useEffect, useState } from 'react'
import { vela } from '../vela.ts'
import type { SettingsSection } from './settings-page.tsx'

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
    section: SettingsSection
    seq: number
  }>({ section: 'general', seq: 0 })

  const openSection = useCallback(
    (section: SettingsSection) => {
      navigateToSettings(() => {
        setSettingsRequest((prev) => ({ section, seq: prev.seq + 1 }))
      })
    },
    [navigateToSettings],
  )
  useSettingsMenuEvent(openSection)

  const openModels = useCallback(() => openSection('models'), [openSection])
  const openLark = useCallback(() => openSection('lark'), [openSection])
  const openHerdr = useCallback(() => openSection('herdr'), [openSection])
  const openGeneral = useCallback(() => openSection('general'), [openSection])

  return {
    settingsRequest,
    openSection,
    openModels,
    openLark,
    openHerdr,
    openGeneral,
  }
}
