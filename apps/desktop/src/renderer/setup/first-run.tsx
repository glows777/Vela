import { useEffect, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import { isEngine } from '../../shared/engine.ts'
import { errorMessage } from '../errors.ts'
import { Wordmark } from '../frame/wordmark.tsx'
import { ModelForm } from '../settings/model-form.tsx'
import type { Snapshot } from '../store-state.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles } from './first-run-styles.ts'

function reason(settings: SettingsState, hasAgent = false): string {
  if (settings.setup.reason === 'no-model' && hasAgent)
    return 'Use an installed agent with its own sign-in, or set up a provider and model below.'
  if (settings.setup.reason === 'missing-credential')
    return `${settings.model} is the saved model, but ${settings.setup.provider} has no key. Add one below; Vela checks it before saving.`
  if (settings.setup.reason === 'unknown-model')
    return `${settings.model} is the saved model, but it can't be used any more: its provider is gone. Choose a provider and a model; the key is checked before it is saved.`
  return 'Vela has no model to answer with yet. Choose a provider and a model; the key is checked before it is saved.'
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
                session.chatKind === 'quick' &&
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
          <h1 className={styles.title}>Give Vela a model.</h1>
          <p className={styles.reason}>{reason(settings, agents?.available)}</p>
        </div>
        {agents?.available && (
          <Button type="button" variant="secondary" onClick={onContinue}>
            Continue with installed agent
          </Button>
        )}
        {agents?.error && (
          <div>
            <p className={styles.reason} role="alert">
              Could not check installed agents. {agents.error}
            </p>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setAgents(undefined)}
            >
              Retry
            </Button>
          </div>
        )}
        <ModelForm settings={settings} submitLabel="Verify and save" />
        <p className={styles.files}>
          The model goes in <code>config.json</code> and the key in{' '}
          <code>auth.json</code>. Settings › General shows the folder.
        </p>
      </div>
    </div>
  )
}
