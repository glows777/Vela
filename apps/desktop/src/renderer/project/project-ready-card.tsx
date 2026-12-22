import { AlertCircle, ArrowRight, Check, Code2, Terminal } from 'lucide-react'
import type { ExternalAppTarget, Project } from '../../shared/bridge.ts'
import { projectName } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { useStoreSelector } from '../store.ts'
import {
  resolveExternalTerminalName,
  useTerminalProfile,
} from '../terminal-profile-store.ts'
import { Button } from '../ui/button.tsx'
import { styles } from './project-page-styles.ts'

/** Empty-project readiness summary and starter prompts shown inside a local project's Main session. */
export function ProjectReadyCard({
  project,
  onPickStarter,
  onOpenFolder,
}: {
  project: Extract<Project, { channel: 'local' }>
  onPickStarter: (prompt: string) => void
  onOpenFolder?: (target: ExternalAppTarget) => void
}) {
  const { t } = useI18n()
  const isLocalHost = (project.location?.environment ?? 'local') === 'local'
  const defaultTerminal = useStoreSelector(
    (state) => state.settings?.defaultTerminal,
  )
  const { snapshot: terminalProfile } = useTerminalProfile(defaultTerminal)
  const terminalName = resolveExternalTerminalName(terminalProfile)
  const starterAsks = [
    {
      key: 'overview',
      prompt: t('projects.ready.starterOverview'),
      kind: t('projects.ready.starterKindOverview'),
    },
    {
      key: 'tests',
      prompt: t('projects.ready.starterTests'),
      kind: t('projects.ready.starterKindSession'),
    },
    {
      key: 'recent',
      prompt: t('projects.ready.starterRecent'),
      kind: t('projects.ready.starterKindSession'),
    },
  ]

  return (
    <section className={styles.readyCard}>
      <p className={styles.readyTitle}>
        {t('projects.ready.title', { name: projectName(project) })}
      </p>
      <p className={styles.empty}>{t('projects.ready.subtitle')}</p>
      {isLocalHost && project.cwd && onOpenFolder ? (
        <div className={styles.readyActions}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onOpenFolder('editor')}
          >
            <Code2 size={13} aria-hidden="true" />
            {t('projects.ready.openInEditor')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onOpenFolder('terminal')}
          >
            <Terminal size={13} aria-hidden="true" />
            {t('projects.ready.openInTerminal', { terminal: terminalName })}
          </Button>
        </div>
      ) : null}
      {project.checks ? (
        <ul
          className={styles.checks}
          aria-label={t('projects.ready.checklistAria')}
        >
          {[
            {
              key: 'folder',
              ok: project.checks.folderExists,
              label: project.checks.folderExists
                ? t('projects.ready.checkFolderOk')
                : t('projects.ready.checkFolderMissing'),
            },
            {
              key: 'git',
              ok: project.checks.hasGit,
              label: project.checks.hasGit
                ? t('projects.ready.checkGitOk')
                : t('projects.ready.checkGitMissing'),
            },
            {
              key: 'agents',
              ok: project.checks.hasAgentsMd,
              label: project.checks.hasAgentsMd
                ? t('projects.ready.checkAgentsOk')
                : t('projects.ready.checkAgentsMissing'),
            },
          ].map((check) => (
            <li
              key={check.key}
              className={styles.checkRow}
              data-check-ok={check.ok ? 'true' : 'false'}
            >
              <span
                className={check.ok ? styles.checkOk : styles.checkWarn}
                aria-hidden="true"
              >
                {check.ok ? <Check size={13} /> : <AlertCircle size={13} />}
              </span>
              <span>{check.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className={styles.trySection}>
        <p className={styles.tryLabel}>{t('projects.ready.tryOne')}</p>
        <div className={styles.chips}>
          {starterAsks.map((item) => (
            <button
              key={item.key}
              type="button"
              className={styles.chip}
              onClick={() => onPickStarter(item.prompt)}
            >
              <span className={styles.chipText}>{item.prompt}</span>
              <span className={styles.chipKind}>
                {item.kind}
                <ArrowRight size={13} aria-hidden="true" />
              </span>
            </button>
          ))}
        </div>
      </div>
    </section>
  )
}
