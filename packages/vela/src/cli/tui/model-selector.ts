import type { Component } from '@earendil-works/pi-tui'
import { readRawConfigFile, updateConfigFile } from '../../config/index.ts'
import type { ModelInfo } from '../../driver/index.ts'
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
  let userDefault: string | undefined
  try {
    const { model } = readRawConfigFile(host.runtime.agentDir)
    if (typeof model === 'string') userDefault = model
  } catch (error) {
    host.addNotice(
      `Could not read user default: ${errorMessage(error)}`,
      'warning',
    )
  }
  const choice = await pickModel(host, models, {
    current,
    canSaveDefault: true,
    userDefault,
  })
  if (!choice) return
  const ref = await switchModel(host, choice.ref)
  if (ref && choice.saveDefault) await saveUserDefault(host, ref)
}

interface ModelPickerOptions {
  current?: string
  signal?: AbortSignal
  canSaveDefault?: boolean
  userDefault?: string
}

interface ModelChoice {
  ref: string
  saveDefault: boolean
}

export async function pickModel(
  host: Pick<ModelHost, 'dialog'>,
  models: ModelInfo[],
  { current, signal, canSaveDefault, userDefault }: ModelPickerOptions,
): Promise<ModelChoice | undefined> {
  if (signal?.aborted) return undefined
  return host.dialog<ModelChoice | undefined>((done) => {
    const list = new SearchSelect(
      models.map((m) => ({
        value: m.ref,
        label: m.ref === current ? `${m.ref} ✓` : m.ref,
        description: [
          m.name,
          m.contextWindow && `${Math.round(m.contextWindow / 1000)}k`,
          m.reasoning === false && 'no thinking',
        ]
          .filter(Boolean)
          .join(' · '),
      })),
      10,
      selectListTheme,
      current,
    )
    const close = settleOnce(signal, done)
    list.onSelect = (item) => close({ ref: item.value, saveDefault: false })
    list.onCancel = () => close(undefined)
    if (canSaveDefault) {
      list.alternateSelect = {
        key: 'ctrl+s',
        select: (item) => close({ ref: item.value, saveDefault: true }),
      }
    }
    const title = [
      'Select Model',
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

async function saveUserDefault(host: ModelHost, ref: string): Promise<void> {
  try {
    updateConfigFile(host.runtime.agentDir, (config) => ({
      ...config,
      model: ref,
    }))
  } catch (error) {
    host.addNotice(
      `Switched this session to ${ref}. Could not save user default: ${errorMessage(error)}`,
      'error',
    )
    return
  }
  try {
    await host.runtime.reloadConfig()
  } catch (error) {
    host.addNotice(
      `Saved user default: ${ref}. Could not reload configuration: ${errorMessage(error)}`,
      'warning',
    )
    return
  }
  host.addNotice(`Saved user default: ${ref}`, 'info')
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
