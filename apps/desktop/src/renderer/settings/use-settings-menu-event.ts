import { useEffect } from 'react'
import { vela } from '../vela.ts'
import type { SettingsSection } from './settings-page.tsx'

/** Opens the requested Settings section when triggered from the native OS menu. */
export function useSettingsMenuEvent(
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
