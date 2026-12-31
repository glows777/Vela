/**
 * Generic descriptor-driven model, reasoning-effort, and execution-mode apply
 * engine driven exclusively by `HerdrEngineAdapter.model` descriptors.
 */

import type {
  HerdrModelChangeErrorCode,
  HerdrModelChangeResult,
  HerdrModelState,
  HerdrModelVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  detectAdapterOpenModal,
  parseAdapterModelScreen,
} from './adapters/fallback-model-dispatch.ts'
import { requireHerdrEngineAdapter } from './adapters/registry.ts'
import type { HerdrClient } from './client.ts'
import { isClaudeLimitMenuOpen } from './limit-menu.ts'
import {
  type TranscriptModelMeta,
  validateGateTerminal,
} from './model-match.ts'

const DEFAULT_MODE_CYCLE_STEPS = 5

export type ModelApplyContext = {
  client: Pick<HerdrClient, 'get' | 'keys' | 'readScreen'>
  isDisposed: () => boolean
  pollIntervalMs: number
  confirmTimeoutMs: number
  modeStepDelayMs: number
  modeStepPollMs: number
  sleep: (ms: number) => Promise<void>
  now: () => number
  safeReadTranscriptMeta: (
    address: string,
    fresh?: boolean,
  ) => Promise<TranscriptModelMeta | null>
  buildState: (
    terminal: HerdrTerminal,
    via: HerdrModelVia,
    opts?: {
      refresh?: boolean
      freshTranscript?: boolean
      screen?: string
      overrideCurrent?: Partial<HerdrModelState['current']>
    },
  ) => Promise<HerdrModelState>
  sendSlashCommand: (
    address: string,
    command: string,
    fallbackState: HerdrModelState,
    expectedBinding: string,
    liveStatus?: string | null,
  ) => Promise<HerdrModelChangeResult | null>
  verifyLiveAndSafeScreen: (
    address: string,
    expectedBinding: string,
    fallbackState?: HerdrModelState,
  ) => Promise<
    | { ok: true; live: HerdrTerminal; via: HerdrModelVia; screen: string }
    | { ok: false; result: HerdrModelChangeResult }
  >
}

export const modelChangeFail = (
  code: HerdrModelChangeErrorCode,
  message: string,
  state?: HerdrModelState,
): HerdrModelChangeResult => ({
  ok: false,
  code,
  message,
  ...(state ? { state } : {}),
})

export const MODEL_DISPOSED_RESULT = modelChangeFail(
  'failed',
  'Model control service has been disposed.',
)

const fail = modelChangeFail

async function sendEsc(ctx: ModelApplyContext, address: string) {
  await ctx.client.keys(address, ['esc']).catch(() => {})
  return ctx.isDisposed()
}

async function readScreen(
  ctx: ModelApplyContext,
  address: string,
  wait = true,
): Promise<string | null> {
  if (wait) await ctx.sleep(ctx.pollIntervalMs)
  if (ctx.isDisposed()) return null
  const screen = await ctx.client
    .readScreen(address)
    .then((r) => r.text)
    .catch(() => '')
  return ctx.isDisposed() ? null : screen
}

async function applied(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  screen: string,
  overrideCurrent: Partial<HerdrModelState['current']>,
  freshTranscript = true,
): Promise<HerdrModelChangeResult> {
  return {
    ok: true,
    applied: true,
    state: await ctx.buildState(terminal, via, {
      screen,
      ...(freshTranscript ? { freshTranscript: true } : {}),
      overrideCurrent,
    }),
  }
}

async function runSlashConfirmLoop(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  command: string,
  initialState: HerdrModelState,
  expectedBinding: string,
  timeoutMessage: string,
  freshOnTimeout: boolean,
  onScreen: (screen: string) => Promise<HerdrModelChangeResult | null>,
): Promise<HerdrModelChangeResult> {
  const sendErr = await ctx.sendSlashCommand(
    terminal.address,
    command,
    initialState,
    expectedBinding,
    terminal.status?.state,
  )
  if (sendErr) return sendErr
  const deadline = ctx.now() + ctx.confirmTimeoutMs
  while (ctx.now() <= deadline && !ctx.isDisposed()) {
    const screen = await readScreen(ctx, terminal.address)
    if (screen === null) return MODEL_DISPOSED_RESULT
    const outcome = await onScreen(screen)
    if (outcome) return outcome
  }
  if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
  return fail(
    'timeout',
    timeoutMessage,
    await ctx.buildState(
      terminal,
      via,
      freshOnTimeout ? { freshTranscript: true } : undefined,
    ),
  )
}

async function handleModelConfirmDialog(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  expectedBinding: string,
  screen: string,
  targetLabel: string,
  dialog: { confirmLabel: string; matched: boolean; noSelected: boolean },
): Promise<HerdrModelChangeResult | null> {
  const live = await ctx.client.get(terminal.address).catch(() => null)
  if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
  const gate = live ? validateGateTerminal(live, expectedBinding) : null
  if (!gate?.ok) {
    return fail(
      gate?.code ?? 'stale',
      gate?.message ?? 'Terminal is no longer available.',
    )
  }
  if (live!.status?.state === 'working') {
    return fail(
      'busy',
      'Agent became busy before confirming model switch.',
      await ctx.buildState(live!, via, { screen }),
    )
  }
  if (!dialog.matched) {
    if (await sendEsc(ctx, terminal.address)) return MODEL_DISPOSED_RESULT
    return fail(
      'failed',
      `Claude confirmation dialog targeted "${dialog.confirmLabel}" instead of "${targetLabel}".`,
      await ctx.buildState(live!, via),
    )
  }
  try {
    await ctx.client.keys(
      terminal.address,
      dialog.noSelected ? ['up', 'enter'] : ['enter'],
    )
    return null
  } catch (error) {
    if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
    return fail(
      'failed',
      error instanceof Error ? error.message : String(error),
      await ctx.buildState(live!, via),
    )
  }
}

export async function executeSlashChange(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  expectedBinding: string,
  kind: 'model' | 'effort',
  target: string,
  baselineScreen: string,
  initialState: HerdrModelState,
): Promise<HerdrModelChangeResult> {
  const desc = requireHerdrEngineAdapter(via).model
  const isModel = kind === 'model'
  const targetChoice = isModel
    ? initialState.models.find((m) => m.id === target)
    : undefined
  const targetLabel = targetChoice?.label ?? target

  let command = `/model ${target}`
  if (!isModel) {
    const built = desc.buildEffortCommand
      ? desc.buildEffortCommand(target, initialState)
      : {
          ok: true as const,
          command: `${desc.effortCommandPrefix ?? '/effort'} ${target}`,
        }
    if (!built.ok) return fail('failed', built.error, initialState)
    command = built.command
  }

  const countLines = isModel
    ? desc.countSetModelLines
    : desc.countSetEffortLines
  const baselineCount = countLines?.(baselineScreen) ?? 0
  const baselineParsed = parseAdapterModelScreen(via, baselineScreen)
  const baselineMeta = desc.usesTranscriptMetaForApply
    ? await ctx.safeReadTranscriptMeta(terminal.address, true)
    : null
  if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
  const baselineMetaVal = isModel
    ? desc.resolveModelId(baselineMeta?.model, initialState.models)
    : (baselineMeta?.effort ?? null)

  let autoConfirmed = false
  let dismissedLimit = 0
  const timeoutMsg = isModel
    ? `Timed out waiting for ${via} to confirm switching to "${targetLabel}".`
    : `Timed out waiting for ${via} to confirm effort "${target}".`

  return runSlashConfirmLoop(
    ctx,
    terminal,
    via,
    command,
    initialState,
    expectedBinding,
    timeoutMsg,
    true,
    async (screen) => {
      if (isModel) {
        if (
          desc.autoDismissLimitMenu &&
          dismissedLimit < 3 &&
          isClaudeLimitMenuOpen(screen)
        ) {
          dismissedLimit++
          await sendEsc(ctx, terminal.address)
          return null
        }
        const dialog = desc.parseConfirmDialog?.(
          screen,
          target,
          targetChoice,
          initialState.models,
        )
        if (dialog) {
          if (autoConfirmed) return null
          autoConfirmed = true
          return handleModelConfirmDialog(
            ctx,
            terminal,
            via,
            expectedBinding,
            screen,
            targetLabel,
            dialog,
          )
        }
      }

      if (
        isModel
          ? desc.detectSelectorOnModel?.(screen)
          : desc.detectSelectorOnEffort?.(screen)
      ) {
        if (await sendEsc(ctx, terminal.address)) return MODEL_DISPOSED_RESULT
        return fail(
          'failed',
          `${via} opened its interactive ${isModel ? 'model' : 'thinking'} selector instead of switching directly to "${target}".`,
          await ctx.buildState(terminal, via),
        )
      }

      const blocker = desc.checkSwitchBlocker?.({
        kind,
        screen,
        baselineScreen,
        target,
        targetLabel,
      })
      if (blocker) {
        if (blocker.sendEsc && (await sendEsc(ctx, terminal.address))) {
          return MODEL_DISPOSED_RESULT
        }
        return fail(
          blocker.code,
          blocker.message,
          await ctx.buildState(
            terminal,
            via,
            blocker.freshTranscript
              ? { screen, freshTranscript: true }
              : undefined,
          ),
        )
      }

      const parsed = parseAdapterModelScreen(via, screen)
      if (isModel) {
        const extra = desc.checkModelConfirmExtra?.({
          screen,
          baselineScreen,
          baselineParsed,
          parsed,
          targetModel: target,
          models: initialState.models,
        })
        if (extra) {
          return applied(ctx, terminal, via, screen, {
            model: target,
            ...(extra.effort ? { effort: extra.effort } : {}),
          })
        }
      } else {
        const extra = desc.checkEffortConfirmExtra?.({
          screen,
          baselineScreen,
          baselineParsed,
          parsed,
          targetEffort: target,
        })
        if (extra) {
          return extra.ok
            ? applied(ctx, terminal, via, screen, { effort: target })
            : fail(
                extra.code,
                extra.message,
                await ctx.buildState(terminal, via, {
                  screen,
                  freshTranscript: true,
                }),
              )
        }
      }

      if (!desc.skipGenericScreenConfirm) {
        const noticeVal = isModel ? parsed.setModelText : parsed.setEffortText
        const baseNotice = isModel
          ? baselineParsed.setModelText
          : baselineParsed.setEffortText
        const matches = (cand: string | null | undefined) =>
          isModel
            ? desc.matchesModelText
              ? desc.matchesModelText(
                  cand,
                  target,
                  targetChoice,
                  initialState.models,
                )
              : desc.resolveModelId(cand, initialState.models) === target
            : cand === target
        const sawNotice =
          Boolean(countLines && noticeVal) &&
          (countLines!(screen) > baselineCount ||
            noticeVal !== (baseNotice ?? null)) &&
          matches(noticeVal)
        const screenHit = isModel
          ? desc.usesTranscriptMetaForApply
            ? parsed.model !== null && matches(parsed.model)
            : matches(parsed.modelLabel)
          : parsed.effort === target &&
            (!desc.footerEffortRequiresChange ||
              baselineParsed.effort !== target)
        if (sawNotice || screenHit) {
          return applied(
            ctx,
            terminal,
            via,
            screen,
            isModel ? { model: target } : { effort: target },
            desc.usesTranscriptMetaForApply,
          )
        }
      }

      if (!desc.usesTranscriptMetaForApply) return null
      const meta = await ctx.safeReadTranscriptMeta(terminal.address, true)
      if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
      const metaVal = isModel
        ? desc.resolveModelId(meta?.model, initialState.models)
        : meta?.effort
      if (baselineMetaVal === target || metaVal !== target) return null
      return applied(
        ctx,
        terminal,
        via,
        screen,
        isModel
          ? {
              model: target,
              ...(desc.propagateMetaEffortOnModelSwitch && meta?.effort
                ? { effort: meta.effort }
                : {}),
            }
          : { effort: target },
      )
    },
  )
}

export async function executeModeChange(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  expectedBinding: string,
  targetMode: string,
  initialState: HerdrModelState,
): Promise<HerdrModelChangeResult> {
  const adapter = requireHerdrEngineAdapter(via)
  if (adapter.capabilities.modelControlMode !== 'tui-picker-fallback') {
    return fail(
      'unsupported',
      `${via} does not support interactive mode switching.`,
      initialState,
    )
  }

  const directCmd = adapter.model.directModeCommands?.[targetMode]
  if (directCmd) {
    const label = targetMode[0]!.toUpperCase() + targetMode.slice(1)
    return runSlashConfirmLoop(
      ctx,
      terminal,
      via,
      directCmd,
      initialState,
      expectedBinding,
      `Timed out waiting for ${via} to enter ${label} mode.`,
      false,
      async (screen) => {
        if (detectAdapterOpenModal(via, screen)) {
          return fail(
            'blocked',
            `${via} opened a prompt while switching to ${label} mode.`,
            await ctx.buildState(terminal, via, { screen }),
          )
        }
        return parseAdapterModelScreen(via, screen).mode === targetMode
          ? applied(ctx, terminal, via, screen, { mode: targetMode }, false)
          : null
      },
    )
  }

  const maxSteps = adapter.model.maxModeCycleSteps ?? DEFAULT_MODE_CYCLE_STEPS
  const seenModes = new Set<string>(
    initialState.current.mode ? [initialState.current.mode] : [],
  )
  let prevMode = initialState.current.mode

  for (let step = 0; step < maxSteps && !ctx.isDisposed(); step++) {
    const stepCheck = await ctx.verifyLiveAndSafeScreen(
      terminal.address,
      expectedBinding,
    )
    if (!stepCheck.ok) return stepCheck.result
    const live = stepCheck.live
    try {
      await ctx.client.keys(terminal.address, ['shift+tab'])
    } catch (error) {
      if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
      return fail(
        'failed',
        error instanceof Error ? error.message : String(error),
        await ctx.buildState(live, via),
      )
    }

    if (ctx.modeStepDelayMs > 0) await ctx.sleep(ctx.modeStepDelayMs)
    if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
    const stepDeadline = ctx.now() + ctx.modeStepPollMs
    let screen = ''
    let nextMode: string | null = prevMode

    while (!ctx.isDisposed()) {
      const current = await readScreen(ctx, terminal.address, false)
      if (current === null) return MODEL_DISPOSED_RESULT
      screen = current
      if (detectAdapterOpenModal(via, screen)) {
        return fail(
          'blocked',
          `Aborted mode cycle because ${via} opened an interactive prompt.`,
          await ctx.buildState(live, via, { screen }),
        )
      }
      nextMode = parseAdapterModelScreen(via, screen).mode
      if (
        (nextMode !== null && nextMode !== prevMode) ||
        ctx.now() >= stepDeadline
      ) {
        break
      }
      await ctx.sleep(ctx.pollIntervalMs)
    }

    if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
    if (nextMode === targetMode) {
      return applied(ctx, live, via, screen, { mode: targetMode }, false)
    }
    if (nextMode !== null && nextMode !== prevMode) {
      if (seenModes.has(nextMode)) {
        return fail(
          'unsupported',
          `Mode "${targetMode}" is not available in this ${via} session's mode cycle.`,
          await ctx.buildState(live, via, { screen }),
        )
      }
      seenModes.add(nextMode)
      prevMode = nextMode
    }
  }

  if (ctx.isDisposed()) return MODEL_DISPOSED_RESULT
  return fail(
    'timeout',
    `Could not reach mode "${targetMode}" for ${via} within ${maxSteps} cycle steps.`,
    await ctx.buildState(terminal, via),
  )
}
