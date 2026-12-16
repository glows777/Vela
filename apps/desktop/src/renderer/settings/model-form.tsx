import { useState } from 'react'
import {
  type ModelSetup,
  type ProviderApi,
  type SettingsState,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../shared/bridge.ts'
import { Field, Input } from '../components/field.tsx'
import { fileName, providerOf } from '../format.ts'
import { errorMessage, saveModel } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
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
  done,
}: {
  settings: SettingsState
  submitLabel: string
  done?: () => void
}) {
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
      await saveModel(input)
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
      <Field label="Provider" htmlFor="model-provider">
        <Select
          id="model-provider"
          label="Provider"
          value={provider}
          onChange={pickProvider}
          options={[
            ...settings.providers.map((item) => ({
              value: item.name,
              label: item.credential ? item.name : `${item.name} (no key)`,
            })),
            { value: CUSTOM, label: 'Custom provider' },
          ]}
        />
      </Field>
      {custom ? (
        <>
          <Field
            label="Provider name"
            htmlFor="model-provider-name"
            note="The name in config.json and auth.json."
          >
            <Input
              id="model-provider-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Protocol" htmlFor="model-api">
            <Select
              id="model-api"
              label="Protocol"
              value={api}
              onChange={setApi}
              options={APIS}
            />
          </Field>
          <Field
            label="Base URL"
            htmlFor="model-base-url"
            note="The endpoint without /chat/completions or /responses."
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
        label={custom ? 'API key' : `API key for ${provider}`}
        htmlFor="model-key"
        note={
          custom || !chosen?.credential
            ? `Saved in ${fileName(settings.files.auth)}.`
            : `Saved in ${chosen.credential}; leave empty to keep it.`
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
          label="Model ID"
          htmlFor="model-id"
          note="Exactly as the provider names it."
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
        <Field label="Model" htmlFor="model-id">
          <Select
            id="model-id"
            label="Model"
            value={model}
            onChange={setModel}
            options={chosen.models.map(({ id }) => ({ value: id, label: id }))}
          />
        </Field>
      )}
      {!settings.setup.required ? (
        <Field
          label="Thinking level"
          htmlFor="model-thinking"
          note={canThink ? undefined : 'This model does not support reasoning.'}
        >
          <Select
            id="model-thinking"
            label="Thinking level"
            value={canThink ? thinkingLevel : ''}
            onChange={setThinkingLevel}
            disabled={!canThink}
            options={[
              { value: '', label: 'Keep current' },
              ...THINKING_LEVELS.map((level) => ({
                value: level,
                label:
                  level === 'xhigh'
                    ? 'Extra high'
                    : level[0]!.toUpperCase() + level.slice(1),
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
