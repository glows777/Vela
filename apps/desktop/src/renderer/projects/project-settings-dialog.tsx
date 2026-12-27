/**
 * Borderless 3-Tab `Project Settings` centered modal (`880x640`):
 * - Left nav `196px` (`--vela-sidebar`, `Settings`, strictly 3 tabs:
 *   `General` / `Memory` / `Repositories`)
 * - Right pure `--vela-paper` (`padding: 0 36px`), NO topbar border line,
 *   NO nested gray card boxes, sections separated ONLY by `1px solid var(--vela-hairline)`
 *
 * ANTI-REGRESSION #4:
 * - NEVER split `Instructions` into a 4th tab
 * - NEVER duplicate `Routines` inside Project Settings
 */

import { Bookmark, Folder, Settings, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type { ProjectRecord } from '../../shared/projects.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { DeleteProjectV2Dialog } from './project-crud-dialogs.tsx'
import { ProjectSettingsGeneralTab } from './project-settings-general.tsx'
import { ProjectSettingsMemoryTab } from './project-settings-memory.tsx'
import { ProjectSettingsReposTab } from './project-settings-repos.tsx'
import { projectStyles } from './project-styles.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import {
  loadProjectDetail,
  shallowEqual,
  useProjectsSelector,
} from './projects-store.ts'

export type ProjectSettingsV2Tab = 'general' | 'memory' | 'repositories'

export function ProjectSettingsV2Dialog({
  slug,
  initialTab = 'general',
  herdrSnapshot,
  isMac,
  onClose,
  onProjectRemoved,
}: {
  slug: string | null
  initialTab?: ProjectSettingsV2Tab
  herdrSnapshot?: HerdrSnapshot
  isMac: boolean
  onClose: () => void
  onProjectRemoved: (slug: string) => void
}) {
  const { t } = useI18n()
  const [tab, setTab] = useState<ProjectSettingsV2Tab>(initialTab)
  const [activeMemoryFile, setActiveMemoryFile] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ProjectRecord | null>(null)

  const slice = useProjectsSelector(
    (snap) => ({
      projects: snap.projects,
      detail: slug ? snap.detailsBySlug[slug] : undefined,
    }),
    shallowEqual,
  )

  useEffect(() => {
    if (!slug) {
      setActiveMemoryFile(null)
      setDeleteTarget(null)
      return
    }
    setTab(initialTab)
    setActiveMemoryFile(null)
    void loadProjectDetail(slug)
  }, [slug, initialTab])

  useOverlayLayer({
    id: 'project-settings-v2-dialog',
    kind: 'dialog',
    active: slug !== null && deleteTarget === null,
    blocksAppShortcuts: true,
    onDismiss: () => {
      if (tab === 'memory' && activeMemoryFile) {
        setActiveMemoryFile(null)
        return
      }
      onClose()
    },
  })

  const project =
    slice.detail?.project ?? slice.projects.find((item) => item.slug === slug)
  const threads = slice.detail?.threads ?? []
  const p2pGrants = slice.detail?.p2pGrants ?? []

  const projectNameBySlug = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of slice.projects) map.set(p.slug, p.name)
    if (project) map.set(project.slug, project.name)
    return map
  }, [slice.projects, project])

  if (!slug || !project) return null

  const heading =
    tab === 'general'
      ? t('projects.v2.settings.navGeneral')
      : tab === 'memory'
        ? t('projects.v2.settings.navMemory')
        : t('projects.v2.settings.navRepositories')

  return (
    <>
      <div
        className={styles.modalBackdrop}
        data-project-settings-v2-backdrop="true"
      >
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('projects.v2.settings.closeAria')}
          className="fixed inset-0 bg-transparent border-0 p-0 cursor-default"
          onClick={onClose}
        />
        <div
          className={cn(styles.settingsDialog, 'relative z-[1]')}
          role="dialog"
          aria-modal="true"
          aria-label={t('projects.settings.dialogAria', {
            title: project.name,
          })}
          data-project-settings-v2={project.slug}
        >
          <nav
            className={styles.settingsNav}
            aria-label={t('projects.settings.nav.aria')}
          >
            <div className={styles.settingsNavLabel}>
              {t('projects.v2.settings.navLabel')}
            </div>
            {(
              [
                ['general', t('projects.v2.settings.navGeneral'), Settings],
                ['memory', t('projects.v2.settings.navMemory'), Bookmark],
                [
                  'repositories',
                  t('projects.v2.settings.navRepositories'),
                  Folder,
                ],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                className={styles.settingsNavBtn}
                data-active={tab === id ? 'true' : undefined}
                data-settings-v2-tab={id}
                onClick={() => {
                  setTab(id)
                  setActiveMemoryFile(null)
                }}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </nav>

          <div className={styles.settingsBody}>
            <header className={styles.settingsHead}>
              <h3 className={styles.settingsHeading}>{heading}</h3>
              <button
                type="button"
                className={projectStyles.iconBtn}
                aria-label={t('projects.v2.settings.closeAria')}
                title={t('projects.v2.settings.closeAria')}
                data-settings-v2-close="true"
                onClick={onClose}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </header>

            {tab === 'memory' ? (
              <ProjectSettingsMemoryTab
                project={project}
                initialInstructions={slice.detail?.instructions ?? ''}
                isMac={isMac}
                activeFile={activeMemoryFile}
                onActiveFileChange={setActiveMemoryFile}
              />
            ) : (
              <div className={styles.settingsContent}>
                {tab === 'general' ? (
                  <ProjectSettingsGeneralTab
                    key={project.slug}
                    project={project}
                    p2pGrants={p2pGrants}
                    projectNameBySlug={projectNameBySlug}
                    herdrSnapshot={herdrSnapshot}
                    onRequestDelete={() => setDeleteTarget(project)}
                    onArchived={(archivedSlug) => {
                      onClose()
                      onProjectRemoved(archivedSlug)
                    }}
                  />
                ) : (
                  <ProjectSettingsReposTab
                    key={project.slug}
                    project={project}
                    machines={herdrSnapshot?.machines}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      <DeleteProjectV2Dialog
        project={deleteTarget}
        threads={threads}
        onCancel={() => setDeleteTarget(null)}
        onDeleted={(deletedSlug) => {
          setDeleteTarget(null)
          onClose()
          onProjectRemoved(deletedSlug)
        }}
      />
    </>
  )
}
