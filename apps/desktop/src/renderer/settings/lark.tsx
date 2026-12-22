import { useEffect, useState } from 'react'
import type { LarkSetup, SettingsState } from '../../shared/bridge.ts'
import { Field, Input } from '../components/field.tsx'
import { useI18n } from '../i18n.tsx'
import { errorMessage, saveLark } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { styles as form } from './model-form-styles.ts'
import { styles } from './settings-page-styles.ts'

type ConnectionStatus =
  | { kind: 'connected' }
  | { kind: 'disconnected' }
  | { kind: 'error'; message: string }

export function Lark({ settings }: { settings: SettingsState['lark'] }) {
  const { t } = useI18n()
  const [id, setId] = useState(settings.appId)
  const [secret, setSecret] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState<ConnectionStatus>()
  const [removing, setRemoving] = useState<{
    chat: string
    trigger: HTMLButtonElement
  }>()
  useEffect(() => {
    if (!settings.loaded) return
    let current = true
    let observed = false
    const show = (value: Awaited<ReturnType<typeof vela.connection>>) =>
      setStatus(
        value.connected
          ? { kind: 'connected' }
          : value.error
            ? { kind: 'error', message: value.error }
            : { kind: 'disconnected' },
      )
    const off = vela.onEvent((event) => {
      if (event.type === 'connection' && event.channel === 'lark') {
        observed = true
        show(event.value)
      }
    })
    void vela.connection('lark').then(
      (value) => {
        if (current && !observed) show(value)
      },
      (cause) => {
        if (current && !observed)
          setStatus({ kind: 'error', message: errorMessage(cause) })
      },
    )
    return () => {
      current = false
      off()
    }
  }, [settings])

  const [savedNotice, setSavedNotice] = useState(false)
  const [optimisticEnabled, setOptimisticEnabled] = useState<
    boolean | undefined
  >()

  async function save(input: LarkSetup) {
    setError('')
    setSavedNotice(false)
    if ('enabled' in input) setOptimisticEnabled(input.enabled)
    setPending(true)
    try {
      await saveLark(input)
      if ('appId' in input) {
        setSecret('')
        setSavedNotice(true)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setOptimisticEnabled(undefined)
      setPending(false)
    }
  }

  const statusText = !status
    ? ''
    : status.kind === 'connected'
      ? t('settings.lark.statusConnected')
      : status.kind === 'disconnected'
        ? t('settings.lark.statusDisconnected')
        : status.message

  return (
    <>
      <div className={styles.heading}>
        <h2 className={styles.title2}>{t('settings.lark.title')}</h2>
        {settings.startupError ? (
          <p className={form.error} role="alert">
            {t('settings.lark.startupLocalAvailable', {
              error: settings.startupError,
            })}
          </p>
        ) : (
          <p className={styles.note} role="status">
            {settings.loaded
              ? statusText
              : settings.enabled
                ? t('settings.lark.statusNotLoaded')
                : t('settings.lark.statusOff')}
          </p>
        )}
      </div>
      <p className={styles.groupLabel}>{t('settings.lark.connectionGroup')}</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.lark.enableLabel')}
              checked={optimisticEnabled ?? settings.enabled}
              disabled={pending}
              onCheckedChange={(enabled) => void save({ enabled })}
            />
            <span className={styles.cardSub}>
              {t('settings.lark.enableSub')}
            </span>
          </div>
        </div>
      </div>
      <p className={styles.groupLabel}>{t('settings.lark.credentialsGroup')}</p>
      <form
        data-update-blocked={
          pending ||
          id.trim() !== settings.appId ||
          Boolean(secret) ||
          undefined
        }
        className={`${form.form} ${styles.card} ${styles.cardForm}`}
        onSubmit={(event) => {
          event.preventDefault()
          void save({ appId: id, ...(secret ? { appSecret: secret } : {}) })
        }}
      >
        <Field
          htmlFor="lark-app-id"
          label={t('settings.lark.appId')}
          note="config.json"
        >
          <Input
            id="lark-app-id"
            required
            value={id}
            disabled={pending}
            onChange={(event) => setId(event.target.value)}
          />
        </Field>
        <Field
          htmlFor="lark-secret"
          label={t('settings.lark.appSecret')}
          note={
            settings.appSecretSaved
              ? t('settings.lark.appSecretSavedNote')
              : t('settings.lark.appSecretNewNote')
          }
        >
          <Input
            id="lark-secret"
            type="password"
            autoComplete="new-password"
            required={!settings.appSecretSaved}
            value={secret}
            disabled={pending}
            onChange={(event) => setSecret(event.target.value)}
          />
        </Field>
        <div className={form.actions}>
          <Button type="submit" variant="secondary" disabled={pending}>
            {t('settings.lark.saveCredentials')}
          </Button>
          {savedNotice ? (
            <span className={styles.note} role="status">
              {t('settings.lark.saved')}
            </span>
          ) : null}
        </div>
      </form>
      {error && (
        <p className={form.error} role="alert">
          {error}
        </p>
      )}
      <p className={styles.groupLabel}>{t('settings.lark.chatsGroup')}</p>
      <div className={styles.heading}>
        <p className={styles.note}>
          {settings.envExpression
            ? t('settings.lark.chatsEnvNote')
            : t('settings.lark.chatsAddNote')}
        </p>
      </div>
      {settings.chats.length ? (
        <ul className={`${styles.chats} ${styles.card}`}>
          {settings.chats.map((chat) => (
            <li key={chat}>
              <code>{chat}</code>
              <Button
                variant="secondary"
                aria-label={t('settings.lark.removeAria', { chat })}
                disabled={pending || settings.envExpression}
                onClick={(event) =>
                  setRemoving({ chat, trigger: event.currentTarget })
                }
              >
                {t('common.action.remove')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.note}>{t('settings.lark.noChats')}</p>
      )}
      {removing ? (
        <ConfirmDialog
          title={t('settings.lark.removeConfirmTitle')}
          description={t('settings.lark.removeConfirmDesc', {
            chat: removing.chat,
          })}
          trigger={removing.trigger}
          onCancel={() => setRemoving(undefined)}
          onConfirm={() => {
            setRemoving(undefined)
            void save({ removeChat: removing.chat })
          }}
        />
      ) : null}
    </>
  )
}
