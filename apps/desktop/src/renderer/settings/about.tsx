import { ChevronRight, ExternalLink } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import helloUrl from '../../assets/vela-hello.webp'
import type { AppInfo, SettingsState } from '../../shared/bridge.ts'
import { OPEN_SOURCE_LICENSES } from '../../shared/open-source-licenses.generated.ts'
import { HalftonePortrait } from '../components/halftone-portrait.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { vela } from '../vela.ts'
import { styles as aboutStyles } from './about-styles.ts'
import { LocalStorageSection } from './logs-data.tsx'
import { OpenSourceLicensesDialog } from './open-source-licenses-dialog.tsx'
import { styles } from './settings-page-styles.ts'
import { UpdateControls } from './updates.tsx'

const VELAB_HOST = 'velab.si'
const GITHUB_LABEL = 'GitHub'

/** Vela facing the reader: she signs the colophon. */
const HELLO_CROP = { x: 0.14, y: 0.15, width: 0.72, height: 0.42 }
const DEFAULT_APP_DESCRIPTION =
  'Multi-engine workspace for Projects and coding agents'
const LEGACY_APP_DESCRIPTION = 'An AI coworker for your group chat.'

const FALLBACK_APP_INFO: AppInfo = {
  name: 'Vela',
  version: '0.0.0',
  sdkVersion: '0.0.0',
  description: '',
  copyright: 'Copyright © 2026 glows777',
  license: 'MIT',
  homepage: 'https://velab.si',
  repository: 'https://github.com/glows777/Vela',
  electron: 'unknown',
  chrome: 'unknown',
  node: 'unknown',
  platform: 'unknown',
  arch: 'unknown',
}

/** `Settings › About & Data`: halftone colophon, updates, local storage paths, and collapsible diagnostics. */
export function About({
  settings,
  highlightRowId,
}: {
  settings: SettingsState
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const info = settings.appInfo ?? FALLBACK_APP_INFO
  const description =
    !info.description ||
    info.description === DEFAULT_APP_DESCRIPTION ||
    info.description === LEGACY_APP_DESCRIPTION
      ? t('settings.about.tagline')
      : info.description
  const [runtimeOpen, setRuntimeOpen] = useState(false)
  const [licensesOpen, setLicensesOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    if (highlightRowId === 'row-runtime') {
      setRuntimeOpen(true)
    }
  }, [highlightRowId])

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const openLink = async (url: string) => {
    setError('')
    try {
      await vela.openMessageLink(url)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const copyDiagnostics = async () => {
    setError('')
    const diagnostics = [
      `${info.name} ${info.version}`,
      `Directory: ${settings.folder}`,
      `Vela SDK: ${info.sdkVersion}`,
      `Electron: ${info.electron}`,
      `Chromium: ${info.chrome}`,
      `Node.js: ${info.node}`,
      `Platform: ${info.platform} (${info.arch})`,
    ].join('\n')
    try {
      await vela.copyMessageCode(diagnostics)
      setCopied(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1600)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const runtimeRows = [
    { label: 'Vela Desktop', value: info.version },
    { label: 'Vela SDK', value: info.sdkVersion },
    { label: t('settings.about.directory'), value: settings.folder },
    { label: 'Electron', value: info.electron },
    { label: 'Chromium', value: info.chrome },
    { label: 'Node.js', value: info.node },
    {
      label: t('settings.about.platform'),
      value: `${info.platform} (${info.arch})`,
    },
  ]

  return (
    <div data-settings-about="true" className="flex flex-col gap-[10px]">
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <div className={aboutStyles.colophon}>
        <HalftonePortrait
          className={aboutStyles.art}
          src={helloUrl}
          crop={HELLO_CROP}
        />
        <div className={aboutStyles.heroTitleRow}>
          <h2 className={aboutStyles.appName}>{info.name}</h2>
          <span className={aboutStyles.versionBadge}>v{info.version}</span>
        </div>
        <p className={aboutStyles.tagline}>{description}</p>
        <div className={aboutStyles.linksRow}>
          <span>
            {t('settings.about.license', {
              copyright: info.copyright,
              license: info.license,
            })}
          </span>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className={aboutStyles.inlineLink}
            aria-label={t('settings.about.openWebsiteAria')}
            onClick={() => void openLink(info.homepage)}
          >
            <span>{VELAB_HOST}</span>
            <ExternalLink size={11.5} aria-hidden="true" />
          </button>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className={aboutStyles.inlineLink}
            aria-label={t('settings.about.openGithubAria')}
            onClick={() => void openLink(info.repository)}
          >
            <span>{GITHUB_LABEL}</span>
            <ExternalLink size={11.5} aria-hidden="true" />
          </button>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            data-about-open-source-link="true"
            className={aboutStyles.inlineLink}
            onClick={() => setLicensesOpen(true)}
          >
            <span>{t('settings.about.openSourceLink')}</span>
          </button>
        </div>
      </div>

      <UpdateControls highlighted={highlightRowId === 'row-updates'} />

      <LocalStorageSection
        settings={settings}
        highlighted={highlightRowId === 'row-storage'}
        onError={setError}
      />

      <p className={styles.groupLabel}>{t('settings.about.openSourceGroup')}</p>
      <div className={styles.card}>
        <button
          id="row-open-source"
          type="button"
          data-about-open-source-row="true"
          data-search-hit={
            highlightRowId === 'row-open-source' ? 'true' : undefined
          }
          className={cn(
            styles.disclosureTrigger,
            highlightRowId === 'row-open-source' && 'bg-live-soft',
          )}
          onClick={() => setLicensesOpen(true)}
        >
          <span className={styles.cardMain}>
            <span className={styles.cardTitle}>
              {t('settings.about.openSourceRowTitle')}
            </span>
            <span className={styles.cardSub}>
              {t('settings.about.openSourceRowSub', {
                count: OPEN_SOURCE_LICENSES.length,
              })}
            </span>
          </span>
          <span className="inline-flex flex-none items-center gap-1.5 text-subtle">
            <span className="font-mono text-[11.5px] tabular-nums">
              {OPEN_SOURCE_LICENSES.length}
            </span>
            <ChevronRight size={14} aria-hidden="true" />
          </span>
        </button>
      </div>

      <p className={styles.groupLabel}>{t('settings.about.diagGroup')}</p>
      <div className={styles.card}>
        <div
          id="row-runtime"
          data-about-runtime="true"
          data-search-hit={
            highlightRowId === 'row-runtime' ? 'true' : undefined
          }
          className={styles.disclosureWrap}
        >
          <div className={styles.cardRow}>
            <button
              type="button"
              className="flex flex-1 min-w-0 flex-col gap-[2px] border-0 bg-transparent p-0 text-left cursor-default"
              aria-expanded={runtimeOpen}
              onClick={() => setRuntimeOpen((open) => !open)}
            >
              <span className={styles.cardTitle}>
                {t('settings.about.diagTitle')}
              </span>
              <span className={cn(styles.cardSub, 'font-mono text-[11.5px]')}>
                {t('settings.about.diagSummary', {
                  electron: info.electron,
                  chrome: info.chrome,
                  node: info.node,
                  platform: info.platform,
                  arch: info.arch,
                })}
              </span>
            </button>
            <div className={styles.rowActions}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void copyDiagnostics()}
              >
                <CopyIcon copied={copied} size={12.5} />
                <span>
                  {copied
                    ? t('settings.about.copiedBadge')
                    : t('settings.about.copyDiagnostics')}
                </span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('settings.about.expandRuntimeAria')}
                aria-expanded={runtimeOpen}
                onClick={() => setRuntimeOpen((open) => !open)}
              >
                <span
                  className={styles.disclosureChevron}
                  data-open={runtimeOpen ? 'true' : 'false'}
                  aria-hidden="true"
                >
                  <ChevronRight size={14} />
                </span>
              </Button>
            </div>
          </div>

          <Collapsible open={runtimeOpen}>
            <div className="border-t-[0.5px] border-t-hairline bg-surface-subtle">
              <dl className={aboutStyles.runtimeRows}>
                {runtimeRows.map((row) => (
                  <div key={row.label} className={aboutStyles.runtimeRow}>
                    <dt className={aboutStyles.runtimeLabel}>{row.label}</dt>
                    <dd className={`${aboutStyles.runtimeValue} selectable`}>
                      {row.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </Collapsible>
        </div>
      </div>

      <OpenSourceLicensesDialog
        open={licensesOpen}
        onOpenChange={setLicensesOpen}
      />
    </div>
  )
}
