/** Bottom-of-sidebar Herdr connection summary button. */

import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { styles as sidebarStyles } from '../frame/sidebar-styles.ts'
import { useI18n } from '../i18n.tsx'
import { herdrFooterSummary } from './herdr-sidebar-model.ts'
import { shallowEqual, useHerdrSelector } from './herdr-store.ts'

export function SidebarHerdrFooter(props: {
  snapshot?: HerdrSnapshot
  onOpenSettings: () => void
}) {
  const { t } = useI18n()
  const summary = useHerdrSelector((s) => {
    const src = props.snapshot ?? s
    const { liveCount, hostCount } = herdrFooterSummary(src)
    return {
      connection: src.connection,
      error: src.error,
      liveCount,
      hostCount,
    }
  }, shallowEqual)
  if (summary.connection === 'disabled') return null
  const connected = summary.connection === 'connected'
  return (
    <button
      type="button"
      className={sidebarStyles.larkRow}
      data-connected={connected}
      title={summary.error || t('herdr.sidebar.footer.openSettings')}
      onClick={props.onOpenSettings}
    >
      <span className={sidebarStyles.connectionDot} aria-hidden="true" />
      <span className={sidebarStyles.larkText}>Herdr</span>
      <span className={sidebarStyles.larkGroups}>
        {connected
          ? t('herdr.sidebar.footer.hostsSummary', {
              count: summary.hostCount,
              live: summary.liveCount,
            })
          : t('herdr.sidebar.footer.offline')}
      </span>
    </button>
  )
}
