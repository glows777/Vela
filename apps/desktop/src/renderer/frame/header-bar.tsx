import { PanelLeft } from 'lucide-react'
import { useI18n } from '../i18n.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { styles } from './header-bar-styles.ts'

/** 52px page bar: optional sidebar expand toggle and active page title. */
export function HeaderBar({
  title,
  sidebarCollapsed = false,
  isMac = false,
  onToggleSidebar,
}: {
  /** The page name (Home otherwise). */
  title?: string
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleSidebar?: () => void
}) {
  const { t } = useI18n()
  const heading = title ?? t('nav.page.home')

  return (
    <header
      className={styles.bar}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-mac={isMac ? 'true' : undefined}
    >
      {sidebarCollapsed && onToggleSidebar ? (
        <button
          type="button"
          className={`${styles.toggle} ${styles.noDrag}`}
          aria-label={t('nav.header.showSidebar')}
          title={t('nav.header.showSidebarTitle', {
            shortcut: isMac ? '⌘\\' : 'Ctrl+\\',
          })}
          onClick={onToggleSidebar}
        >
          <PanelLeft size={15} aria-hidden="true" />
        </button>
      ) : null}
      <div className={styles.titles}>
        <h2 className={styles.title}>
          <TurningText text={heading} delayMs={25} />
        </h2>
      </div>
    </header>
  )
}
