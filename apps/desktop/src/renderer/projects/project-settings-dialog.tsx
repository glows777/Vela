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
import { LayoutGroup, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type { ProjectRecord } from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import { useI18n } from '../i18n.tsx'
import { velaFadeSlide, velaMotion } from '../ui/motion.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { DeleteProjectV2Dialog } from './project-crud-dialogs.tsx'
import { useRetainedDialogPresence } from './project-dialog-footer.tsx'
import { ProjectSettingsGeneralTab } from './project-settings-general.tsx'
import { ProjectSettingsMemoryTab } from './project-settings-memory.tsx'
import { ProjectSettingsReposTab } from './project-settings-repos.tsx'
import { projectStyles } from './project-styles.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import {
  loadProjectDetail,
  projectHostIdOf,
  projectRecordKey,
  shallowEqual,
  useProjectsSelector,
} from './projects-store.ts'

export type ProjectSettingsV2Tab = 'general' | 'memory' | 'repositories'

const SETTINGS_TAB_ORDER: readonly ProjectSettingsV2Tab[] = [
  'general',
  'memory',
  'repositories',
]

export function ProjectSettingsV2Dialog({
  slug,
  initialTab = 'general',
  herdrSnapshot,
  isMac,
  onClose,
  onProjectRemoved,
}: {
  slug: ProjectKey | null
  initialTab?: ProjectSettingsV2Tab
  herdrSnapshot?: HerdrSnapshot
  isMac: boolean
  onClose: () => void
  onProjectRemoved: (projectKey: ProjectKey) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const [{ tab, direction }, setNav] = useState<{
    tab: ProjectSettingsV2Tab
    direction: 1 | -1
  }>({ tab: initialTab, direction: 1 })
  const [activeMemoryFile, setActiveMemoryFile] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ProjectRecord | null>(null)
  const hasSwitchedTabRef = useRef(false)

  const slice = useProjectsSelector(
    (snap) => ({
      projects: snap.projects,
      detail: slug ? snap.detailsByKey[slug] : undefined,
    }),
    shallowEqual,
  )

  useEffect(() => {
    if (!slug) return
    setNav({ tab: initialTab, direction: 1 })
    hasSwitchedTabRef.current = false
    setActiveMemoryFile(null)
    void loadProjectDetail(slug)
  }, [slug, initialTab])

  const selectTab = useCallback((next: ProjectSettingsV2Tab) => {
    setNav((prev) => {
      if (prev.tab === next) return prev
      hasSwitchedTabRef.current = true
      const prevIdx = SETTINGS_TAB_ORDER.indexOf(prev.tab)
      const nextIdx = SETTINGS_TAB_ORDER.indexOf(next)
      return { tab: next, direction: nextIdx >= prevIdx ? 1 : -1 }
    })
    setActiveMemoryFile(null)
  }, [])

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

  const liveProject = slug
    ? (slice.detail?.project ??
      slice.projects.find((item) => projectRecordKey(item) === slug) ??
      null)
    : null
  const livePayload = useMemo(
    () =>
      liveProject
        ? {
            project: liveProject,
            detail: slice.detail,
          }
        : null,
    [liveProject, slice.detail],
  )
  const {
    open,
    present,
    activeValue: activePayload,
    contentRef,
  } = useRetainedDialogPresence(livePayload)
  const project = activePayload?.project ?? null
  const projectKey = project ? projectRecordKey(project) : ''
  const activeDetail = activePayload?.detail
  const threads = activeDetail?.threads ?? []
  const p2pGrants = activeDetail?.p2pGrants ?? []

  useEffect(() => {
    if (open || present) return
    setActiveMemoryFile(null)
    setDeleteTarget(null)
    hasSwitchedTabRef.current = false
  }, [open, present])

  const projectNameBySlug = useMemo(() => {
    const map = new Map<string, string>()
    const ownerHost = project ? projectHostIdOf(project) : null
    for (const p of slice.projects) {
      if (!ownerHost || projectHostIdOf(p) === ownerHost) {
        map.set(p.slug, p.name)
      }
    }
    if (project) map.set(project.slug, project.name)
    return map
  }, [slice.projects, project])

  const heading =
    tab === 'general'
      ? t('projects.v2.settings.navGeneral')
      : tab === 'memory'
        ? t('projects.v2.settings.navMemory')
        : t('projects.v2.settings.navRepositories')

  const animatePanel = hasSwitchedTabRef.current && !reduced

  return (
    <>
      {present && project ? (
        <>
          <div
            className={styles.modalBackdrop}
            data-state={open ? 'open' : 'closed'}
            data-project-settings-v2-backdrop="true"
            aria-hidden="true"
            onClick={open ? onClose : undefined}
          />
          <div className={styles.modalStage}>
            <div
              ref={contentRef}
              className={styles.settingsDialog}
              role="dialog"
              aria-modal="true"
              aria-hidden={!open || undefined}
              inert={!open}
              data-state={open ? 'open' : 'closed'}
              data-overlay-layer="dialog"
              aria-label={t('projects.settings.dialogAria', {
                title: project.name,
              })}
              data-project-settings-v2={projectKey}
            >
              <LayoutGroup id="project-settings-v2-nav">
                <nav
                  className={styles.settingsNav}
                  aria-label={t('projects.settings.nav.aria')}
                >
                  <div className={styles.settingsNavLabel}>
                    {t('projects.v2.settings.navLabel')}
                  </div>
                  {(
                    [
                      [
                        'general',
                        t('projects.v2.settings.navGeneral'),
                        Settings,
                      ],
                      ['memory', t('projects.v2.settings.navMemory'), Bookmark],
                      [
                        'repositories',
                        t('projects.v2.settings.navRepositories'),
                        Folder,
                      ],
                    ] as const
                  ).map(([id, label, Icon]) => {
                    const active = tab === id
                    return (
                      <button
                        key={id}
                        type="button"
                        className={styles.settingsNavBtn}
                        data-active={active ? 'true' : undefined}
                        data-settings-v2-tab={id}
                        onClick={() => selectTab(id)}
                      >
                        {active ? (
                          <NavPill
                            layoutId="project-settings-v2-pill"
                            dependency={tab}
                            className={styles.settingsNavPill}
                          />
                        ) : null}
                        <Icon
                          size={14}
                          className="relative z-[1] flex-none"
                          aria-hidden="true"
                        />
                        <span className="relative z-[1]">{label}</span>
                      </button>
                    )
                  })}
                </nav>
              </LayoutGroup>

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

                <motion.div
                  key={tab}
                  className="flex flex-1 min-h-0 flex-col"
                  {...velaFadeSlide(reduced, {
                    y: direction * 6,
                    ease: velaMotion.ease.standard,
                    animateEnter: animatePanel,
                  })}
                >
                  {tab === 'memory' ? (
                    <ProjectSettingsMemoryTab
                      project={project}
                      initialInstructions={activeDetail?.instructions ?? ''}
                      isMac={isMac}
                      activeFile={activeMemoryFile}
                      onActiveFileChange={setActiveMemoryFile}
                    />
                  ) : (
                    <div className={styles.settingsContent}>
                      {tab === 'general' ? (
                        <ProjectSettingsGeneralTab
                          key={projectKey}
                          project={project}
                          p2pGrants={p2pGrants}
                          projectNameBySlug={projectNameBySlug}
                          herdrSnapshot={herdrSnapshot}
                          onRequestDelete={() => setDeleteTarget(project)}
                          onArchived={(archivedKey) => {
                            onClose()
                            onProjectRemoved(archivedKey)
                          }}
                        />
                      ) : (
                        <ProjectSettingsReposTab
                          key={projectKey}
                          project={project}
                          machines={herdrSnapshot?.machines}
                        />
                      )}
                    </div>
                  )}
                </motion.div>
              </div>
            </div>
          </div>
        </>
      ) : null}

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
