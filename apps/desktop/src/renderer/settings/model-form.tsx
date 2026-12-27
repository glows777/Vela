import { useState } from 'react'
import {
  type ModelSetup,
  type ProviderApi,
  type SettingsState,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../shared/bridge.ts'
import type { DirectModelsConfigState } from '../../shared/models-config.ts'
import { Field, Input } from '../components/field.tsx'
import { fileName, providerOf } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { errorMessage, saveModel } from '../store.ts'
import { applyDirectModelsConfig } from '../store-snapshot.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import { styles } from './model-form-styles.ts'

/** The select value for a provider config.json doesn't define yet. */
const CUSTOM = ''
const APIS: { value: ProviderApi; label: string }[] = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
]

/**
 * The provider to open on and its model, chosen once: the saved one when its provider still exists,
 * otherwise the first provider with a key. Both come from the same provider, so the model field is
 * never empty while the select shows an option.
 */
function initialSelection(settings: SettingsState): {
  provider: string
  model: string
} {
  const saved = providerOf(settings.model)
  const provider = settings.providers.some((item) => item.name === saved)
    ? saved
    : (settings.providers.find((item) => item.credential)?.name ??
      settings.providers[0]?.name ??
      CUSTOM)
  const model =
    settings.model !== undefined && provider === saved
      ? settings.model.slice(provider.length + 1)
      : (settings.providers.find((item) => item.name === provider)?.models[0]
          ?.id ?? '')
  return { provider, model }
}

/**
 * Provider, key, then model. `saveModel` checks the key with one small request before anything is
 * written, so a wrong key never reaches auth.json.
 */
export function ModelForm({
  settings,
  submitLabel,
  onSaved,
  done,
}: {
  settings: SettingsState
  submitLabel: string
  onSaved?: (next: DirectModelsConfigState) => void
  done?: () => void
}) {
  const { t } = useI18n()
  const [initial] = useState(() => initialSelection(settings))
  const [provider, setProvider] = useState(initial.provider)
  const [name, setName] = useState('')
  const [api, setApi] = useState<ProviderApi>('openai-completions')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState(initial.model)
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | ''>(() =>
    settings.thinkingLevel &&
    (THINKING_LEVELS as readonly string[]).includes(settings.thinkingLevel)
      ? (settings.thinkingLevel as ThinkingLevel)
      : '',
  )
  const [key, setKey] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  const custom = provider === CUSTOM
  const chosen = settings.providers.find((item) => item.name === provider)
  const canThink =
    chosen?.models.find((item) => item.id === model)?.reasoning !== false
  const providerName = custom ? name.trim() : provider
  const needsKey = custom || !chosen?.credential
  const canSubmit =
    providerName !== '' &&
    model.trim() !== '' &&
    (!custom || baseUrl.trim() !== '') &&
    (!needsKey || key.trim() !== '')

  const pickProvider = (value: string) => {
    setProvider(value)
    setError('')
    setModel(
      settings.model !== undefined && value === providerOf(settings.model)
        ? settings.model.slice(value.length + 1)
        : (settings.providers.find((item) => item.name === value)?.models[0]
            ?.id ?? ''),
    )
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSubmit || pending) return
    setPending(true)
    setError('')
    const input: ModelSetup = {
      provider: providerName,
      model: model.trim(),
      ...(canThink && thinkingLevel ? { thinkingLevel } : {}),
      ...(key.trim() ? { key: key.trim() } : {}),
      ...(custom ? { custom: { api, baseUrl: baseUrl.trim() } } : {}),
    }
    try {
      if (vela?.modelsConfig) {
        const next = await vela.modelsConfig.saveModel(input)
        applyDirectModelsConfig(next)
        onSaved?.(next)
      } else {
        await saveModel(input)
      }
      setKey('')
      done?.()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      <Field label={t('settings.models.provider')} htmlFor="model-provider">
        <Select
          id="model-provider"
          label={t('settings.models.provider')}
          value={provider}
          onChange={pickProvider}
          options={[
            ...settings.providers.map((item) => ({
              value: item.name,
              label: item.credential
                ? item.name
                : t('settings.models.providerNoKey', { name: item.name }),
            })),
            { value: CUSTOM, label: t('settings.models.customProvider') },
          ]}
        />
      </Field>
      {custom ? (
        <>
          <Field
            label={t('settings.models.providerName')}
            htmlFor="model-provider-name"
            note={t('settings.models.providerNameNote')}
          >
            <Input
              id="model-provider-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label={t('settings.models.protocol')} htmlFor="model-api">
            <Select
              id="model-api"
              label={t('settings.models.protocol')}
              value={api}
              onChange={setApi}
              options={APIS}
            />
          </Field>
          <Field
            label={t('settings.models.baseUrl')}
            htmlFor="model-base-url"
            note={t('settings.models.baseUrlNote')}
          >
            <Input
              id="model-base-url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://example.com/v1"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        </>
      ) : null}
      <Field
        label={
          custom
            ? t('settings.models.apiKey')
            : t('settings.models.apiKeyForProvider', { provider })
        }
        htmlFor="model-key"
        note={
          custom || !chosen?.credential
            ? t('settings.models.apiKeySavedIn', {
                file: fileName(settings.files.auth),
              })
            : t('settings.models.apiKeySavedKeep', {
                credential: chosen.credential,
              })
        }
      >
        <Input
          id="model-key"
          type="password"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      {custom || !chosen || chosen.models.length === 0 ? (
        <Field
          label={t('settings.models.modelId')}
          htmlFor="model-id"
          note={t('settings.models.modelIdNote')}
        >
          <Input
            id="model-id"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      ) : (
        <Field label={t('settings.models.model')} htmlFor="model-id">
          <Select
            id="model-id"
            label={t('settings.models.model')}
            value={model}
            onChange={setModel}
            options={chosen.models.map(({ id }) => ({ value: id, label: id }))}
          />
        </Field>
      )}
      {!settings.setup.required ? (
        <Field
          label={t('settings.models.thinkingLevel')}
          htmlFor="model-thinking"
          note={
            canThink ? undefined : t('settings.models.thinking.unsupported')
          }
        >
          <Select
            id="model-thinking"
            label={t('settings.models.thinkingLevel')}
            value={canThink ? thinkingLevel : ''}
            onChange={setThinkingLevel}
            disabled={!canThink}
            options={[
              { value: '', label: t('settings.models.thinking.keepCurrent') },
              ...THINKING_LEVELS.map((level) => ({
                value: level,
                label: t(`settings.models.thinking.${level}`),
              })),
            ]}
          />
        </Field>
      ) : null}
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <footer className={styles.actions}>
        <Button type="submit" loading={pending} disabled={!canSubmit}>
          {submitLabel}
        </Button>
      </footer>
    </form>
  )
}
