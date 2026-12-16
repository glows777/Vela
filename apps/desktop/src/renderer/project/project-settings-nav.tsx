import {
  Bookmark,
  Clock,
  Cpu,
  FileText,
  Folder,
  MessageSquare,
  Settings,
} from 'lucide-react'
import { LayoutGroup } from 'motion/react'
import { NavPill } from '../ui/nav-pill.tsx'
import { styles } from './project-settings-styles.ts'

export type ProjectSettingsTab =
  | 'general'
  | 'instructions'
  | 'environment'
  | 'memory'
  | 'routines'

export const PROJECT_SETTINGS_NAV_ITEMS: ReadonlyArray<{
  id: ProjectSettingsTab
  label: string
}> = [
  { id: 'general', label: 'General' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'environment', label: 'Environment' },
  { id: 'memory', label: 'Memory' },
  { id: 'routines', label: 'Routines' },
]

function navIcon(tab: ProjectSettingsTab) {
  switch (tab) {
    case 'general':
      return <Settings size={14} aria-hidden="true" />
    case 'instructions':
      return <FileText size={14} aria-hidden="true" />
    case 'environment':
      return <Cpu size={14} aria-hidden="true" />
    case 'memory':
      return <Bookmark size={14} aria-hidden="true" />
    case 'routines':
      return <Clock size={14} aria-hidden="true" />
  }
}

export function ProjectSettingsNav({
  channel,
  title,
  tab,
  onSelect,
}: {
  channel: string
  title: string
  tab: ProjectSettingsTab
  onSelect: (next: ProjectSettingsTab, trigger: HTMLButtonElement) => void
}) {
  return (
    <nav className={styles.navPane} aria-label="Project settings sections">
      <div className={styles.projectIdent}>
        <span className={styles.identIcon}>
          {channel === 'lark' ? (
            <MessageSquare size={14} aria-hidden="true" />
          ) : (
            <Folder size={14} aria-hidden="true" />
          )}
        </span>
        <div className={styles.identText}>
          <span className={styles.identName}>{title}</span>
          <span className={styles.identSub}>Project Settings</span>
        </div>
      </div>
      <LayoutGroup id="project-settings-nav">
        <div className={styles.navList}>
          {PROJECT_SETTINGS_NAV_ITEMS.map((item) => {
            const active = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                className={styles.navBtn}
                aria-current={active ? 'page' : undefined}
                onClick={(event) => {
                  if (!active) onSelect(item.id, event.currentTarget)
                }}
              >
                {active ? (
                  <NavPill
                    layoutId="project-settings-nav-pill"
                    dependency={tab}
                    className={styles.navPill}
                  />
                ) : null}
                <span className="relative z-[1] inline-flex flex-none">
                  {navIcon(item.id)}
                </span>
                <span className="relative z-[1]">{item.label}</span>
              </button>
            )
          })}
        </div>
      </LayoutGroup>
    </nav>
  )
}
