/**
 * Shared loading and actionable error fallback view for `<ArtifactsPanel />`,
 * `<McpAppStage />`, and `<OpenArtifactStage />`.
 *
 * Replaces dead-end loading spinners when an artifact cannot be loaded or
 * decoded, offering calm Paper & Ink Reload / Reveal / Open actions.
 */

import { AlertCircle, ArrowUpRight, FolderOpen, RefreshCw } from 'lucide-react'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'

type ArtifactLoadErrorKey =
  | 'artifacts.error.previewServiceUnavailable'
  | 'artifacts.error.mcpServiceUnavailable'
  | 'artifacts.error.openArtifactServiceUnavailable'
  | 'artifacts.error.previewUrlDisallowed'

export type ArtifactLoadError = { key: ArtifactLoadErrorKey } | { text: string }

export function ArtifactStageFallback({
  loadError,
  onReload,
  onRevealFile,
  onOpenInBrowser,
}: {
  loadError: ArtifactLoadError | null
  onReload?: () => void
  onRevealFile?: () => void
  onOpenInBrowser?: () => void
}) {
  const { t } = useI18n()
  if (loadError) {
    const message = 'key' in loadError ? t(loadError.key) : loadError.text
    const hasActions = Boolean(onReload || onRevealFile || onOpenInBrowser)
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-3.5 p-8 text-center bg-paper"
        role="alert"
        data-artifact-load-error="true"
      >
        <AlertCircle
          size={24}
          className="flex-none text-accent-ink"
          aria-hidden="true"
        />
        <p className="m-0 max-w-[440px] text-[13px] leading-[1.5] text-ink">
          {message}
        </p>
        {hasActions ? (
          <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
            {onReload ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-artifact-error-reload="true"
                onClick={onReload}
              >
                <RefreshCw size={12.5} aria-hidden="true" />
                <span>{t('artifacts.actions.reload')}</span>
              </Button>
            ) : null}
            {onRevealFile ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-artifact-error-reveal="true"
                onClick={onRevealFile}
              >
                <FolderOpen size={12.5} aria-hidden="true" />
                <span>{t('projects.library.revealInFinder')}</span>
              </Button>
            ) : null}
            {onOpenInBrowser ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-artifact-error-open-browser="true"
                onClick={onOpenInBrowser}
              >
                <ArrowUpRight size={12.5} aria-hidden="true" />
                <span>{t('artifacts.actions.openInBrowser')}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-muted">
      {t('artifacts.loadingPreview')}
    </div>
  )
}
