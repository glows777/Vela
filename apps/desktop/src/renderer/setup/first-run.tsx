import { useEffect, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import { isEngine } from '../../shared/engine.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { Wordmark } from '../frame/wordmark.tsx'
import { useI18n } from '../i18n.tsx'
import { ModelForm } from '../settings/model-form.tsx'
import { renderRichText, richToken } from '../settings/rich-text.tsx'
import type { Snapshot } from '../store-state.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles } from './first-run-styles.ts'

function reason(
  settings: SettingsState,
  t: TranslateFn,
  hasAgent = false,
): string {
  if (settings.setup.reason === 'no-model' && hasAgent)
    return t('projects.setup.reasonNoModelWithAgent')
  if (settings.setup.reason === 'missing-credential')
    return t('projects.setup.reasonMissingCredential', {
      model: settings.model ?? '',
      provider: settings.setup.provider ?? '',
    })
  if (settings.setup.reason === 'unknown-model')
    return t('projects.setup.reasonUnknownModel', {
      model: settings.model ?? '',
    })
  return t('projects.setup.reasonNoModel')
}

function external(driver?: string) {
  return isEngine(driver) && driver !== 'vela'
}

/** Keep an explicit choice in this window. A saved standalone conversation can reopen without a Vela model. */
export function useFirstRun({ settings, sessions }: Snapshot) {
  const [continued, setContinued] = useState<
    SettingsState['setup']['reason'] | null
  >(null)
  const setup = settings?.setup
  const ready = Boolean(
    setup &&
      (!setup.required ||
        continued === setup.reason ||
        (setup.reason === 'no-model' &&
          (external(settings.defaultDriver) ||
            Object.values(sessions).some(
              (session) =>
                session.channel === 'local' &&
                !session.archived &&
                external(session.engine?.driver),
            )))),
  )
  return { ready, onContinue: () => setContinued(setup?.reason) }
}

export function FirstRun({
  settings,
  onContinue,
}: {
  settings: SettingsState
  onContinue: () => void
}) {
  const { t } = useI18n()
  const [agents, setAgents] = useState<{ available: boolean; error?: string }>()
  useEffect(() => {
    if (agents) return
    let active = true
    void vela
      .listDrivers()
      .then((rows) => {
        if (active)
          setAgents({
            available: rows.some((row) => row.available && external(row.id)),
          })
      })
      .catch((cause) => {
        if (active) setAgents({ available: false, error: errorMessage(cause) })
      })
    return () => {
      active = false
    }
  }, [agents])
  return (
    <div className={styles.page}>
      <div className={styles.column}>
        <Wordmark />
        <div className={styles.head}>
          <h1 className={styles.title}>{t('projects.setup.title')}</h1>
          <p className={styles.reason}>
            {reason(settings, t, agents?.available)}
          </p>
        </div>
        {agents?.available && (
          <Button type="button" variant="secondary" onClick={onContinue}>
            {t('projects.setup.continueWithAgent')}
          </Button>
        )}
        {agents?.error && (
          <div>
            <p className={styles.reason} role="alert">
              {t('projects.setup.agentsCheckError', { error: agents.error })}
            </p>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setAgents(undefined)}
            >
              {t('common.action.retry')}
            </Button>
          </div>
        )}
        <ModelForm
          settings={settings}
          submitLabel={t('projects.setup.submitVerifySave')}
        />
        <p className={styles.files}>
          {renderRichText(
            t('projects.setup.filesHint', {
              configFile: richToken('config'),
              authFile: richToken('auth'),
            }),
            {
              config: <code>config.json</code>,
              auth: <code>auth.json</code>,
            },
          )}
        </p>
      </div>
    </div>
  )
}
