import { AlertCircle, ArrowRight, Check, Code2, Terminal } from 'lucide-react'
import type { ExternalAppTarget, Project } from '../../shared/bridge.ts'
import { projectName } from '../format.ts'
import { useStoreSelector } from '../store.ts'
import {
  resolveExternalTerminalName,
  useTerminalProfile,
} from '../terminal-profile-store.ts'
import { Button } from '../ui/button.tsx'
import { styles } from './project-page-styles.ts'

const STARTER_ASKS = [
  {
    prompt: 'Summarize what this repository is for and how it is structured.',
    kind: 'Quick overview',
  },
  {
    prompt: 'Find where tests and build scripts live in this folder.',
    kind: 'Starts a session',
  },
  {
    prompt: 'Review recent changes or open issues to tackle next.',
    kind: 'Starts a session',
  },
] as const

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
  const isLocalHost = (project.location?.environment ?? 'local') === 'local'
  const defaultTerminal = useStoreSelector(
    (state) => state.settings?.defaultTerminal,
  )
  const { snapshot: terminalProfile } = useTerminalProfile(defaultTerminal)
  const terminalName = resolveExternalTerminalName(terminalProfile)
  return (
    <section className={styles.readyCard}>
      <p className={styles.readyTitle}>{projectName(project)} is ready.</p>
      <p className={styles.empty}>Ask a short question or try one below.</p>
      {isLocalHost && project.cwd && onOpenFolder ? (
        <div className={styles.readyActions}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onOpenFolder('editor')}
          >
            <Code2 size={13} aria-hidden="true" />
            Open in Editor
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onOpenFolder('terminal')}
          >
            <Terminal size={13} aria-hidden="true" />
            {`Open in ${terminalName}`}
          </Button>
        </div>
      ) : null}
      {project.checks ? (
        <ul className={styles.checks} aria-label="Folder checklist">
          {[
            {
              ok: project.checks.folderExists,
              label: project.checks.folderExists
                ? 'Folder is ready on disk'
                : 'Folder could not be reached on disk',
            },
            {
              ok: project.checks.hasGit,
              label: project.checks.hasGit
                ? 'Git repository detected'
                : 'No git repository detected yet',
            },
            {
              ok: project.checks.hasAgentsMd,
              label: project.checks.hasAgentsMd
                ? 'AGENTS.md found'
                : 'No AGENTS.md yet (add one to guide Vela)',
            },
          ].map((check) => (
            <li
              key={check.label}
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
        <p className={styles.tryLabel}>Try one</p>
        <div className={styles.chips}>
          {STARTER_ASKS.map((item) => (
            <button
              key={item.prompt}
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
