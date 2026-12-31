/**
 * Engine-specific model, reasoning-effort, and execution-mode apply loops with
 * anchored Claude dialog auto-confirm, Pi unexpected-selector `Esc` bailout,
 * fail-closed pre-step verification, and disposal guards.
 */

import type {
  HerdrModelChangeErrorCode,
  HerdrModelChangeResult,
  HerdrModelState,
  HerdrModelVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  countClaudeSetEffortLines,
  countClaudeSetModelLines,
  parseClaudeSwitchConfirmDialog,
} from './adapters/claude/fallback-picker.ts'
import {
  countCodexModelChangedLines,
  countCodexUnexpectedArgLines,
  parseCodexModelChangedNotice,
} from './adapters/codex/fallback-picker.ts'
import {
  detectAdapterOpenModal,
  parseAdapterModelScreen,
} from './adapters/fallback-model-dispatch.ts'
import { detectPiModelSelector } from './adapters/pi/fallback-screen.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  countVelaSetEffortLines,
  countVelaSetModelLines,
  detectVelaModelSelector,
  readVelaUnsupportedEffortLines,
} from './adapters/vela/fallback-screen.ts'
import type { HerdrClient } from './client.ts'
import { isClaudeLimitMenuOpen } from './limit-menu.ts'
import {
  matchesClaudeTarget,
  resolveAgyFromLabel,
  resolveClaudeModelId,
  resolveCodexModelId,
  resolvePiModelId,
  type TranscriptModelMeta,
  validateGateTerminal,
} from './model-match.ts'

const MAX_MODE_CYCLE_STEPS = 5
const MAX_CODEX_MODE_STEPS = 3
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject whitespace and control characters in Codex model slug
const UNSAFE_MODEL_TOKEN_RE = /[\s\x00-\x1f\x7f-\x9f]/

export type ModelApplyContext = {
  client: Pick<HerdrClient, 'get' | 'keys'>
  isDisposed: () => boolean
  disposedResult: HerdrModelChangeResult
  pollIntervalMs: number
  confirmTimeoutMs: number
  modeStepDelayMs: number
  modeStepPollMs: number
  sleep: (ms: number) => Promise<void>
  now: () => number
  safeReadScreen: (address: string) => Promise<string>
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

function fail(
  code: HerdrModelChangeErrorCode,
  message: string,
  state?: HerdrModelState,
): HerdrModelChangeResult {
  return { ok: false, code, message, ...(state ? { state } : {}) }
}

async function readConfirmationScreen(
  ctx: ModelApplyContext,
  address: string,
  waitBeforeRead = true,
): Promise<string | null> {
  if (waitBeforeRead) await ctx.sleep(ctx.pollIntervalMs)
  if (ctx.isDisposed()) return null
  const screen = await ctx.safeReadScreen(address)
  return ctx.isDisposed() ? null : screen
}

async function appliedWithState(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  screen: string,
  overrideCurrent: Partial<HerdrModelState['current']>,
  freshTranscript = true,
): Promise<HerdrModelChangeResult> {
  const state = await ctx.buildState(terminal, via, {
    screen,
    ...(freshTranscript ? { freshTranscript: true } : {}),
    overrideCurrent,
  })
  return { ok: true, applied: true, state }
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
    const screen = await readConfirmationScreen(ctx, terminal.address)
    if (screen === null) return ctx.disposedResult
    const outcome = await onScreen(screen)
    if (outcome) return outcome
  }
  if (ctx.isDisposed()) return ctx.disposedResult
  const fresh = await ctx.buildState(
    terminal,
    via,
    freshOnTimeout ? { freshTranscript: true } : undefined,
  )
  return fail('timeout', timeoutMessage, fresh)
}

async function checkCodexSwitchBlockers(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  screen: string,
  baselineUnexpectedArgCount: number,
  unsupportedMessage: string,
  modalMessage: string,
): Promise<HerdrModelChangeResult | null> {
  if (countCodexUnexpectedArgLines(screen) > baselineUnexpectedArgCount) {
    const fresh = await ctx.buildState(terminal, 'codex', {
      screen,
      freshTranscript: true,
    })
    return fail('unsupported', unsupportedMessage, fresh)
  }
  if (detectAdapterOpenModal('codex', screen)) {
    await ctx.client.keys(terminal.address, ['esc']).catch(() => {})
    if (ctx.isDisposed()) return ctx.disposedResult
    const fresh = await ctx.buildState(terminal, 'codex')
    return fail('failed', modalMessage, fresh)
  }
  return null
}

export async function executeModelSwitch(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  expectedBinding: string,
  targetModel: string,
  baselineScreen: string,
  initialState: HerdrModelState,
): Promise<HerdrModelChangeResult> {
  const targetChoice = initialState.models.find((m) => m.id === targetModel)
  const baselineCount =
    via === 'claude'
      ? countClaudeSetModelLines(baselineScreen)
      : via === 'vela'
        ? countVelaSetModelLines(baselineScreen)
        : via === 'codex'
          ? countCodexModelChangedLines(baselineScreen)
          : 0
  const baselineUnexpectedArgCount =
    via === 'codex' ? countCodexUnexpectedArgLines(baselineScreen) : 0
  const baselineParsed =
    via === 'claude' || via === 'vela' || via === 'codex'
      ? parseAdapterModelScreen(via, baselineScreen)
      : null
  const baselineText =
    via === 'claude' || via === 'vela'
      ? (baselineParsed?.setModelText ?? null)
      : null
  const baselineCodexFooterModel =
    via === 'codex'
      ? resolveCodexModelId(baselineParsed?.model, initialState.models)
      : null
  const baselineCodexNoticeModel =
    via === 'codex'
      ? resolveCodexModelId(baselineParsed?.setModelText, initialState.models)
      : null
  const baselineMeta =
    via === 'claude' || via === 'pi' || via === 'vela' || via === 'codex'
      ? await ctx.safeReadTranscriptMeta(terminal.address, true)
      : null
  if (ctx.isDisposed()) return ctx.disposedResult
  const baselineMetaModel =
    via === 'claude'
      ? resolveClaudeModelId(baselineMeta?.model, initialState.models)
      : via === 'pi' || via === 'vela'
        ? resolvePiModelId(baselineMeta?.model, initialState.models)
        : via === 'codex'
          ? resolveCodexModelId(baselineMeta?.model, initialState.models)
          : null

  let autoConfirmedClaude = false
  let dismissedLimitInLoop = 0
  return runSlashConfirmLoop(
    ctx,
    terminal,
    via,
    `/model ${targetModel}`,
    initialState,
    expectedBinding,
    `Timed out waiting for ${via} to confirm switching to "${targetChoice?.label ?? targetModel}".`,
    true,
    async (screen) => {
      if (via === 'claude') {
        if (dismissedLimitInLoop < 3 && isClaudeLimitMenuOpen(screen)) {
          dismissedLimitInLoop++
          await ctx.client.keys(terminal.address, ['esc']).catch(() => {})
          return null
        }
        const dialog = parseClaudeSwitchConfirmDialog(screen)
        if (dialog) {
          if (!autoConfirmedClaude) {
            const liveCheck = await ctx.client
              .get(terminal.address)
              .catch(() => null)
            if (ctx.isDisposed()) return ctx.disposedResult
            const dialogGate = liveCheck
              ? validateGateTerminal(liveCheck, expectedBinding)
              : null
            if (!dialogGate?.ok) {
              return fail(
                dialogGate?.code ?? 'stale',
                dialogGate?.message ?? 'Terminal is no longer available.',
              )
            }
            if (liveCheck!.status?.state === 'working') {
              const fresh = await ctx.buildState(liveCheck!, via, { screen })
              return fail(
                'busy',
                'Agent became busy before confirming model switch.',
                fresh,
              )
            }
            if (
              !matchesClaudeTarget(
                dialog.confirmLabel,
                targetModel,
                targetChoice,
                initialState.models,
              )
            ) {
              await ctx.client.keys(terminal.address, ['esc']).catch(() => {})
              if (ctx.isDisposed()) return ctx.disposedResult
              const fresh = await ctx.buildState(liveCheck!, via)
              return fail(
                'failed',
                `Claude confirmation dialog targeted "${dialog.confirmLabel}" instead of "${targetChoice?.label ?? targetModel}".`,
                fresh,
              )
            }
            autoConfirmedClaude = true
            try {
              await ctx.client.keys(
                terminal.address,
                dialog.noSelected ? ['up', 'enter'] : ['enter'],
              )
            } catch (error) {
              if (ctx.isDisposed()) return ctx.disposedResult
              const fresh = await ctx.buildState(liveCheck!, via)
              return fail(
                'failed',
                error instanceof Error ? error.message : String(error),
                fresh,
              )
            }
          }
          return null
        }

        const parsed = parseAdapterModelScreen('claude', screen)
        const sawNew =
          Boolean(parsed.setModelText) &&
          (countClaudeSetModelLines(screen) > baselineCount ||
            parsed.setModelText !== baselineText) &&
          matchesClaudeTarget(
            parsed.setModelText,
            targetModel,
            targetChoice,
            initialState.models,
          )
        const meta = await ctx.safeReadTranscriptMeta(terminal.address, true)
        if (ctx.isDisposed()) return ctx.disposedResult
        const metaMatched =
          baselineMetaModel !== targetModel &&
          resolveClaudeModelId(meta?.model, initialState.models) === targetModel
        return sawNew || metaMatched
          ? appliedWithState(ctx, terminal, via, screen, { model: targetModel })
          : null
      }

      if (via === 'pi' || via === 'vela') {
        const selectorOpen =
          via === 'pi'
            ? detectPiModelSelector(screen)
            : detectVelaModelSelector(screen)
        if (selectorOpen) {
          await ctx.client.keys(terminal.address, ['esc']).catch(() => {})
          if (ctx.isDisposed()) return ctx.disposedResult
          const fresh = await ctx.buildState(terminal, via)
          return fail(
            'failed',
            `${via} opened its interactive model selector instead of switching directly to "${targetModel}".`,
            fresh,
          )
        }
        const parsed = parseAdapterModelScreen(via, screen)
        const screenModel = resolvePiModelId(parsed.model, initialState.models)
        const sawNewVelaNotice =
          via === 'vela' &&
          Boolean(parsed.setModelText) &&
          (countVelaSetModelLines(screen) > baselineCount ||
            parsed.setModelText !== baselineText) &&
          resolvePiModelId(parsed.setModelText, initialState.models) ===
            targetModel
        const meta = await ctx.safeReadTranscriptMeta(terminal.address, true)
        if (ctx.isDisposed()) return ctx.disposedResult
        const metaModel = resolvePiModelId(meta?.model, initialState.models)
        const metaMatched =
          baselineMetaModel !== targetModel && metaModel === targetModel
        return screenModel === targetModel || sawNewVelaNotice || metaMatched
          ? appliedWithState(ctx, terminal, via, screen, { model: targetModel })
          : null
      }

      if (via === 'codex') {
        const blocker = await checkCodexSwitchBlockers(
          ctx,
          terminal,
          screen,
          baselineUnexpectedArgCount,
          'This Codex version does not support /model arguments; switch in Terminal instead.',
          `Codex opened an interactive selector instead of switching directly to "${targetChoice?.label ?? targetModel}".`,
        )
        if (blocker) return blocker
        const notice = parseCodexModelChangedNotice(screen)
        const noticeModel = resolveCodexModelId(
          notice?.model,
          initialState.models,
        )
        const parsed = parseAdapterModelScreen('codex', screen)
        const footerModel = resolveCodexModelId(
          parsed.model,
          initialState.models,
        )
        const countIncreased =
          countCodexModelChangedLines(screen) > baselineCount
        const noticeChanged =
          baselineCodexNoticeModel !== targetModel &&
          noticeModel === targetModel
        const footerChanged =
          baselineCodexFooterModel !== targetModel &&
          footerModel === targetModel
        if (countIncreased || noticeChanged || footerChanged) {
          const confirmedEffort =
            countIncreased || noticeChanged
              ? (notice?.effort ?? parsed.effort ?? undefined)
              : (parsed.effort ?? undefined)
          return appliedWithState(ctx, terminal, via, screen, {
            model: targetModel,
            ...(confirmedEffort ? { effort: confirmedEffort } : {}),
          })
        }
        const meta = await ctx.safeReadTranscriptMeta(terminal.address, true)
        if (ctx.isDisposed()) return ctx.disposedResult
        const metaModel = resolveCodexModelId(meta?.model, initialState.models)
        const metaMatched =
          baselineMetaModel !== targetModel && metaModel === targetModel
        return metaMatched
          ? appliedWithState(ctx, terminal, via, screen, {
              model: targetModel,
              ...(meta?.effort ? { effort: meta.effort } : {}),
            })
          : null
      }

      const parsed = parseAdapterModelScreen('agy', screen)
      const resolvedSlug = resolveAgyFromLabel(
        parsed.modelLabel,
        initialState.models,
      )
      return resolvedSlug === targetModel ||
        (targetChoice &&
          parsed.modelLabel?.toLowerCase() === targetChoice.label.toLowerCase())
        ? appliedWithState(
            ctx,
            terminal,
            via,
            screen,
            { model: targetModel },
            false,
          )
        : null
    },
  )
}

export async function executeEffortChange(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: HerdrModelVia,
  expectedBinding: string,
  targetEffort: string,
  baselineScreen: string,
  initialState: HerdrModelState,
): Promise<HerdrModelChangeResult> {
  let command: string
  if (via === 'codex') {
    const rawModel = initialState.current.model?.trim()
    const currentModel = resolveCodexModelId(
      rawModel,
      initialState.models,
    )?.trim()
    if (
      !currentModel ||
      currentModel.startsWith('-') ||
      UNSAFE_MODEL_TOKEN_RE.test(currentModel)
    ) {
      return fail(
        'failed',
        'Could not determine the active Codex model; switch reasoning effort in Terminal (/model).',
        initialState,
      )
    }
    command = `/model ${currentModel} --reasoning=${targetEffort}`
  } else {
    command =
      via === 'pi' || via === 'vela'
        ? `/thinking ${targetEffort}`
        : `/effort ${targetEffort}`
  }
  const baselineCount =
    via === 'claude'
      ? countClaudeSetEffortLines(baselineScreen)
      : via === 'vela'
        ? countVelaSetEffortLines(baselineScreen)
        : via === 'codex'
          ? countCodexModelChangedLines(baselineScreen)
          : 0
  const baselineUnexpectedArgCount =
    via === 'codex' ? countCodexUnexpectedArgLines(baselineScreen) : 0
  const baselineUnsupportedCount =
    via === 'vela' ? readVelaUnsupportedEffortLines(baselineScreen).count : 0
  const baselineParsed = parseAdapterModelScreen(via, baselineScreen)
  const baselineText =
    via === 'claude' || via === 'vela'
      ? (baselineParsed.setEffortText ?? null)
      : null
  const baselineMeta =
    via === 'claude' || via === 'pi' || via === 'vela' || via === 'codex'
      ? await ctx.safeReadTranscriptMeta(terminal.address, true)
      : null
  if (ctx.isDisposed()) return ctx.disposedResult
  const baselineMetaEffort = baselineMeta?.effort ?? null

  return runSlashConfirmLoop(
    ctx,
    terminal,
    via,
    command,
    initialState,
    expectedBinding,
    `Timed out waiting for ${via} to confirm effort "${targetEffort}".`,
    true,
    async (screen) => {
      const parsed = parseAdapterModelScreen(via, screen)

      if (via === 'claude') {
        const sawNew =
          parsed.setEffortText === targetEffort &&
          (countClaudeSetEffortLines(screen) > baselineCount ||
            parsed.setEffortText !== baselineText)
        const meta = await ctx.safeReadTranscriptMeta(terminal.address, true)
        if (ctx.isDisposed()) return ctx.disposedResult
        const metaChanged =
          baselineMetaEffort !== targetEffort && meta?.effort === targetEffort
        const footerChanged =
          baselineParsed.effort !== targetEffort &&
          parsed.effort === targetEffort
        return sawNew || footerChanged || metaChanged
          ? appliedWithState(ctx, terminal, via, screen, {
              effort: targetEffort,
            })
          : null
      }

      if (via === 'pi' || via === 'vela') {
        if (via === 'vela') {
          if (detectVelaModelSelector(screen)) {
            await ctx.client.keys(terminal.address, ['esc']).catch(() => {})
            if (ctx.isDisposed()) return ctx.disposedResult
            const fresh = await ctx.buildState(terminal, via)
            return fail(
              'failed',
              `vela opened its interactive thinking selector instead of switching directly to "${targetEffort}".`,
              fresh,
            )
          }
          const unsupported = readVelaUnsupportedEffortLines(screen)
          if (
            unsupported.count > baselineUnsupportedCount &&
            unsupported.lastTarget === targetEffort
          ) {
            const fresh = await ctx.buildState(terminal, via, {
              screen,
              freshTranscript: true,
            })
            return fail(
              'unsupported',
              unsupported.lastMessage ??
                `Effort "${targetEffort}" is not supported by the current vela model.`,
              fresh,
            )
          }
        }
        const sawNewVelaNotice =
          via === 'vela' &&
          parsed.setEffortText === targetEffort &&
          (countVelaSetEffortLines(screen) > baselineCount ||
            parsed.setEffortText !== baselineText)
        const meta = await ctx.safeReadTranscriptMeta(terminal.address, true)
        if (ctx.isDisposed()) return ctx.disposedResult
        const metaChanged =
          baselineMetaEffort !== targetEffort && meta?.effort === targetEffort
        return parsed.effort === targetEffort || sawNewVelaNotice || metaChanged
          ? appliedWithState(ctx, terminal, via, screen, {
              effort: targetEffort,
            })
          : null
      }

      if (via === 'codex') {
        const blocker = await checkCodexSwitchBlockers(
          ctx,
          terminal,
          screen,
          baselineUnexpectedArgCount,
          'This Codex version does not support /model --reasoning; switch in Terminal instead.',
          `Codex opened an interactive selector instead of switching effort to "${targetEffort}".`,
        )
        if (blocker) return blocker
        const notice = parseCodexModelChangedNotice(screen)
        if (countCodexModelChangedLines(screen) > baselineCount) {
          if (notice?.effort && notice.effort !== targetEffort) {
            const fresh = await ctx.buildState(terminal, via, {
              screen,
              freshTranscript: true,
            })
            return fail(
              'unsupported',
              `Codex applied effort "${notice.effort}" instead of "${targetEffort}".`,
              fresh,
            )
          }
          return appliedWithState(ctx, terminal, via, screen, {
            effort: targetEffort,
          })
        }
        const meta = await ctx.safeReadTranscriptMeta(terminal.address, true)
        if (ctx.isDisposed()) return ctx.disposedResult
        const metaChanged =
          baselineMetaEffort !== targetEffort && meta?.effort === targetEffort
        const footerChanged =
          baselineParsed.effort !== targetEffort &&
          parsed.effort === targetEffort
        const noticeChanged =
          baselineParsed.setEffortText !== targetEffort &&
          notice?.effort === targetEffort
        return footerChanged || noticeChanged || metaChanged
          ? appliedWithState(ctx, terminal, via, screen, {
              effort: targetEffort,
            })
          : null
      }

      return parsed.effort === targetEffort
        ? appliedWithState(
            ctx,
            terminal,
            via,
            screen,
            { effort: targetEffort },
            false,
          )
        : null
    },
  )
}

export async function executeModeChange(
  ctx: ModelApplyContext,
  terminal: HerdrTerminal,
  via: Exclude<HerdrModelVia, 'pi' | 'vela'>,
  expectedBinding: string,
  targetMode: string,
  initialState: HerdrModelState,
): Promise<HerdrModelChangeResult> {
  if (
    getHerdrEngineAdapter(via)?.capabilities.modelControlMode !==
    'tui-picker-fallback'
  ) {
    return fail(
      'unsupported',
      `${via} does not support interactive mode switching.`,
      initialState,
    )
  }
  if (via === 'codex' && targetMode === 'plan') {
    return runSlashConfirmLoop(
      ctx,
      terminal,
      via,
      '/plan',
      initialState,
      expectedBinding,
      'Timed out waiting for Codex to enter Plan mode.',
      false,
      async (screen) => {
        if (detectAdapterOpenModal('codex', screen)) {
          const fresh = await ctx.buildState(terminal, via, { screen })
          return fail(
            'blocked',
            'Codex opened a prompt while switching to Plan mode.',
            fresh,
          )
        }
        return parseAdapterModelScreen('codex', screen).mode === 'plan'
          ? appliedWithState(
              ctx,
              terminal,
              via,
              screen,
              { mode: 'plan' },
              false,
            )
          : null
      },
    )
  }

  const maxSteps = via === 'codex' ? MAX_CODEX_MODE_STEPS : MAX_MODE_CYCLE_STEPS
  const seenModes = new Set<string>()
  let prevMode = initialState.current.mode
  if (prevMode) seenModes.add(prevMode)

  for (let step = 0; step < maxSteps && !ctx.isDisposed(); step++) {
    // Fresh fail-closed live + screen check before EVERY shift+tab step.
    const stepCheck = await ctx.verifyLiveAndSafeScreen(
      terminal.address,
      expectedBinding,
    )
    if (!stepCheck.ok) return stepCheck.result
    const live = stepCheck.live

    try {
      await ctx.client.keys(terminal.address, ['shift+tab'])
    } catch (error) {
      if (ctx.isDisposed()) return ctx.disposedResult
      const fresh = await ctx.buildState(live, via)
      return fail(
        'failed',
        error instanceof Error ? error.message : String(error),
        fresh,
      )
    }

    if (ctx.modeStepDelayMs > 0) await ctx.sleep(ctx.modeStepDelayMs)
    if (ctx.isDisposed()) return ctx.disposedResult
    const stepDeadline = ctx.now() + ctx.modeStepPollMs
    let screen = ''
    let nextMode: string | null = prevMode

    while (!ctx.isDisposed()) {
      const current = await readConfirmationScreen(ctx, terminal.address, false)
      if (current === null) return ctx.disposedResult
      screen = current
      if (detectAdapterOpenModal(via, screen)) {
        const fresh = await ctx.buildState(live, via, { screen })
        return fail(
          'blocked',
          `Aborted mode cycle because ${via} opened an interactive prompt.`,
          fresh,
        )
      }
      nextMode = parseAdapterModelScreen(via, screen).mode
      if (nextMode !== null && nextMode !== prevMode) break
      if (ctx.now() >= stepDeadline) break
      await ctx.sleep(ctx.pollIntervalMs)
    }

    if (ctx.isDisposed()) return ctx.disposedResult
    if (nextMode === targetMode) {
      const fresh = await ctx.buildState(live, via, {
        screen,
        overrideCurrent: { mode: targetMode },
      })
      return { ok: true, applied: true, state: fresh }
    }
    if (nextMode !== null && nextMode !== prevMode) {
      if (seenModes.has(nextMode)) {
        const fresh = await ctx.buildState(live, via, { screen })
        return fail(
          'unsupported',
          `Mode "${targetMode}" is not available in this ${via} session's mode cycle.`,
          fresh,
        )
      }
      seenModes.add(nextMode)
      prevMode = nextMode
    }
  }

  if (ctx.isDisposed()) return ctx.disposedResult
  const fresh = await ctx.buildState(terminal, via)
  return fail(
    'timeout',
    `Could not reach mode "${targetMode}" for ${via} within ${maxSteps} cycle steps.`,
    fresh,
  )
}
