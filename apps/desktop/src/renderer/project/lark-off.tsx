import type { ReactNode } from 'react'
import type { Project } from '../../shared/bridge.ts'
import { projectName } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import type { Snapshot } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { styles } from './project-page-styles.ts'

/** Offline placeholder shown when a Lark-backed project cannot reach Lark. */
export function LarkOff({
  snapshot,
  project,
  header,
  onOpenLarkSettings,
}: {
  snapshot: Snapshot
  project: Project
  header?: ReactNode
  onOpenLarkSettings?: () => void
}) {
  const { t } = useI18n()
  const error = snapshot.connections.lark?.error
  return (
    <div className={styles.page}>
      <div className={styles.center}>
        {header}
        <main className={styles.centerBody}>
          <div className={styles.chat}>
            <section className={styles.emptyCard} role="status">
              <h2 className={styles.offTitle}>{t('projects.larkOff.title')}</h2>
              <p className={styles.empty}>
                {t('projects.larkOff.body', { name: projectName(project) })}
              </p>
              {error ? (
                <p className={styles.error} role="alert">
                  {error}
                </p>
              ) : null}
              {onOpenLarkSettings ? (
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={onOpenLarkSettings}
                  >
                    {t('projects.larkOff.openSettings')}
                  </Button>
                </div>
              ) : null}
            </section>
          </div>
        </main>
      </div>
    </div>
  )
}
