import type { Component, SelectItem } from '@earendil-works/pi-tui'
import { readRawConfigFile, updateConfigFile } from '../../config/index.ts'
import { cliSessions } from '../../daemon/cli-sessions.ts'
import type { ModelInfo, ThinkingLevel } from '../../driver/index.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import { nextModel, scopedModels } from '../model-cycle.ts'
import type { CliSessionClient } from '../runtime-client.ts'
import { dialogBox, errorMessage } from './components.ts'
import { settleOnce } from './input-dialogs.ts'
import { SearchSelect } from './search-select.ts'
import { selectListTheme } from './theme.ts'

interface ModelHost {
  runtime: VelaRuntime
  session: CliSessionClient
  options: { enabledModels?: string[] }
  signal?: AbortSignal
  addNotice(text: string, level?: 'info' | 'warning' | 'error' | 'dim'): void
  dialog<T>(
    build: (done: (value: T) => void) => {
      component: Component
      focus: Component
    },
  ): Promise<T>
  renderBanner(modelOk: boolean): void
  updateBorder(): void
}

function currentModelRef(host: ModelHost): string | undefined {
  return host.session.modelInfo?.ref
}

/** `/model` and Ctrl+L: pick from the models of providers with a credential, with search (like pi) */
export async function selectModel(host: ModelHost): Promise<void> {
  const current = currentModelRef(host)
  const models = await host.runtime.models({
    channel: host.session.channel,
    ...(host.session.modelEnv ? { env: host.session.modelEnv } : {}),
  })
  if (!models.length) {
    host.addNotice(
      'No models available: sign in with /login, set a provider API key (e.g. ANTHROPIC_API_KEY), or switch directly with /model provider/id',
      'dim',
    )
    return
  }
  const choice = await pickModel(host, models, {
    current,
    signal: host.signal,
    canSaveDefault: true,
    userDefault: readUserDefault(host, 'model'),
  })
  if (!choice) return
  const ref = await switchModel(host, choice.value)
  if (ref && choice.saveDefault) await saveUserDefault(host, 'model', ref)
}

export async function selectThinking(host: ModelHost): Promise<void> {
  const { availableThinkingLevels, thinkingLevel } = host.session
  const choice = await pickValue<ThinkingLevel>(
    host,
    'Thinking level',
    availableThinkingLevels.map((level) => ({ value: level, label: level })),
    {
      current: thinkingLevel,
      signal: host.signal,
      canSaveDefault: true,
      userDefault: readUserDefault(host, 'thinkingLevel'),
    },
  )
  if (choice) await setThinking(host, choice.value, choice.saveDefault)
}

export async function setThinking(
  host: ModelHost,
  level: ThinkingLevel,
  saveDefault = false,
): Promise<void> {
  let next: ThinkingLevel
  try {
    await cliSessions(host.runtime).check(host.session.id)
    next = await host.session.setThinkingLevel(level)
    host.addNotice(`thinking: ${next}`, 'dim')
  } catch (error) {
    host.addNotice(errorMessage(error), 'error')
    return
  } finally {
    host.updateBorder()
  }
  if (saveDefault) await saveUserDefault(host, 'thinkingLevel', next)
}

interface PickerOptions {
  current?: string
  signal?: AbortSignal
  canSaveDefault?: boolean
  userDefault?: string
}

interface PickerChoice<Value extends string> {
  value: Value
  saveDefault: boolean
}

export function pickModel(
  host: Pick<ModelHost, 'dialog'>,
  models: ModelInfo[],
  options: PickerOptions,
): Promise<PickerChoice<string> | undefined> {
  return pickValue(
    host,
    'Select Model',
    models.map((m) => ({
      value: m.ref,
      label: m.ref,
      description: [
        m.name,
        m.contextWindow && `${Math.round(m.contextWindow / 1000)}k`,
        m.reasoning === false && 'no thinking',
      ]
        .filter(Boolean)
        .join(' · '),
    })),
    options,
  )
}

async function pickValue<Value extends string>(
  host: Pick<ModelHost, 'dialog'>,
  heading: string,
  items: (SelectItem & { value: Value })[],
  { current, signal, canSaveDefault, userDefault }: PickerOptions,
): Promise<PickerChoice<Value> | undefined> {
  if (signal?.aborted) return undefined
  return host.dialog<PickerChoice<Value> | undefined>((done) => {
    const list = new SearchSelect(
      items.map((item) =>
        item.value === current ? { ...item, label: `${item.label} ✓` } : item,
      ),
      10,
      selectListTheme,
      current,
    )
    const close = settleOnce(signal, done)
    const choose = (item: SelectItem, saveDefault: boolean) => {
      const selected = items.find(({ value }) => value === item.value)
      if (selected) close({ value: selected.value, saveDefault })
    }
    list.onSelect = (item) => choose(item, false)
    list.onCancel = () => close(undefined)
    if (canSaveDefault) {
      list.alternateSelect = {
        key: 'ctrl+s',
        select: (item) => choose(item, true),
      }
    }
    const title = [
      heading,
      canSaveDefault && current && `Current: ${current}`,
      userDefault && `User default: ${userDefault}`,
    ]
      .filter(Boolean)
      .join('\n')
    const actions = canSaveDefault
      ? 'Enter switch session · Ctrl+S switch & save default'
      : 'Enter select'
    return {
      component: dialogBox(
        title,
        list,
        `Type to search · ↑↓ navigate · ${actions} · Esc cancel`,
      ),
      focus: list,
    }
  })
}

async function switchModel(
  host: ModelHost,
  ref: string,
): Promise<string | undefined> {
  try {
    await cliSessions(host.runtime).check(host.session.id)
    const info = await host.session.setModel(ref)
    host.addNotice(
      `Model: ${info.ref} · thinking: ${host.session.thinkingLevel}`,
      'dim',
    )
    host.renderBanner(true)
    return info.ref
  } catch (error) {
    host.addNotice(errorMessage(error), 'error')
    return undefined
  } finally {
    host.updateBorder()
  }
}

type DefaultKey = 'model' | 'thinkingLevel'

function readUserDefault(host: ModelHost, key: DefaultKey): string | undefined {
  try {
    const value = readRawConfigFile(host.runtime.agentDir)[key]
    return typeof value === 'string' ? value : undefined
  } catch (error) {
    host.addNotice(
      `Could not read user default: ${errorMessage(error)}`,
      'warning',
    )
    return undefined
  }
}

async function saveUserDefault(
  host: ModelHost,
  key: DefaultKey,
  value: string,
): Promise<void> {
  try {
    updateConfigFile(host.runtime.agentDir, (config) => ({
      ...config,
      [key]: value,
    }))
  } catch (error) {
    host.addNotice(
      `Switched this session to ${value}. Could not save user default: ${errorMessage(error)}`,
      'error',
    )
    return
  }
  try {
    await host.runtime.reloadConfig()
  } catch (error) {
    host.addNotice(
      `Saved user default: ${value}. Could not reload configuration: ${errorMessage(error)}`,
      'warning',
    )
    return
  }
  host.addNotice(`Saved user default: ${value}`, 'info')
}

/** Ctrl+P / Shift+Ctrl+P (like pi): the next model of settings `enabledModels`, or of all available models */
export async function cycleModel(
  host: ModelHost,
  direction: 1 | -1,
): Promise<void> {
  const active = host.session
  try {
    const snap = await active.refresh()
    if (active !== host.session) return
    const allModels = await host.runtime.models({
      channel: snap.channel,
      ...(active.modelEnv ? { env: active.modelEnv } : {}),
    })
    const models = scopedModels(
      allModels,
      snap.resources.enabledModels ?? host.options.enabledModels,
    )
    const next = nextModel(models, currentModelRef(host), direction)
    if (!next) {
      host.addNotice(
        models.length
          ? 'Only one model to cycle through (see enabledModels in settings)'
          : 'No models available: sign in with /login or set a provider API key',
        'dim',
      )
      return
    }
    await switchModel(host, next.ref)
  } catch (error) {
    if (active === host.session) host.addNotice(errorMessage(error), 'error')
  }
}
