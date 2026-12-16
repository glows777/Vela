import { Copy, ExternalLink } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import helloUrl from '../../assets/vela-hello.webp'
import type { AppInfo, SettingsState } from '../../shared/bridge.ts'
import { HalftonePortrait } from '../components/halftone-portrait.tsx'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles as aboutStyles } from './about-styles.ts'
import { styles } from './settings-page-styles.ts'
import { UpdateControls, useServiceBuild } from './updates.tsx'

/** Vela facing the reader: she signs the colophon. */
const HELLO_CROP = { x: 0.14, y: 0.15, width: 0.72, height: 0.42 }

const FALLBACK_APP_INFO: AppInfo = {
  name: 'Vela',
  version: '0.0.0',
  sdkVersion: '0.0.0',
  description: 'An AI coworker for your group chat.',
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

/** Application identity, version, external links, and runtime diagnostics. */
export function About({ settings }: { settings: SettingsState }) {
  const service = useServiceBuild() ?? 'Checking…'
  const info = settings.appInfo ?? FALLBACK_APP_INFO
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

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
      `Service: ${service}`,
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

  const links = [
    { key: 'homepage', label: 'Website', url: info.homepage },
    { key: 'repository', label: 'GitHub', url: info.repository },
  ]

  const runtimeRows = [
    { label: 'Vela Desktop', value: info.version },
    { label: 'Directory', value: settings.folder },
    { label: 'Vela SDK', value: info.sdkVersion },
    { label: 'Electron', value: info.electron },
    { label: 'Chromium', value: info.chrome },
    { label: 'Node.js', value: info.node },
    { label: 'Platform', value: `${info.platform} (${info.arch})` },
  ]

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>About</h2>
          <p className={styles.note}>
            Application version, license, and runtime diagnostics.
          </p>
        </div>
      </div>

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
          <h3 className={aboutStyles.appName}>{info.name}</h3>
          <span className={aboutStyles.versionBadge}>v{info.version}</span>
        </div>
        <p className={aboutStyles.tagline}>{info.description}</p>
        <p className={aboutStyles.legal}>
          {info.copyright} · {info.license} License
        </p>
      </div>
      <UpdateControls />
      <p className={styles.groupLabel}>Links</p>
      <div className={styles.card}>
        {links.map((item) => (
          <div key={item.key} className={styles.cardRow}>
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>{item.label}</div>
              <div className={`${styles.monoPath} selectable`}>{item.url}</div>
            </div>
            <div className={styles.rowActions}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void openLink(item.url)}
              >
                <ExternalLink size={13} aria-hidden="true" />
                Open
              </Button>
            </div>
          </div>
        ))}
      </div>

      <div className={aboutStyles.sectionBar}>
        <p className={aboutStyles.groupLabelClean}>Runtime</p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void copyDiagnostics()}
        >
          <Copy size={13} aria-hidden="true" />
          {copied ? '✓ Copied' : 'Copy diagnostics'}
        </Button>
      </div>
      <div className={styles.card}>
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
    </>
  )
}
