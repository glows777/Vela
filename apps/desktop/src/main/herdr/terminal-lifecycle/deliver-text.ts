/**
 * Unified hardened prompt delivery and bounded pre-delivery settling retry
 * for managed Herdr terminals (Projects wake packets, handoff bootstrap,
 * cross-project P2P, and thread steering).
 *
 * Only retries pre-delivery rejections where `hc` guarantees nothing was typed,
 * avoiding duplicate input on ambiguous RPC timeouts or unknown errors.
 */

import type {
  HerdrSendOptions,
  HerdrSendResult,
} from '../../../shared/herdr.ts'
import {
  deliverHardenedPrompt,
  type HerdrPromptDeliveryClient,
} from '../submit-guard.ts'
import type {
  HerdrSendFailureKind,
  ManagedTerminalDeliverTextInput,
  ManagedTerminalDeliverTextResult,
  SendPrecheckFn,
} from './types.ts'

const DEFAULT_HERDR_SEND_RETRY_DELAYS_MS: readonly number[] = [
  400, 800, 1_200, 2_000, 3_000, 4_000,
]

export function isTerminalNotFoundError(cause: unknown): boolean {
  const rawKind =
    typeof (cause as { kind?: unknown })?.kind === 'string'
      ? (cause as { kind: string }).kind.trim().toLowerCase()
      : ''
  if (rawKind === 'not_found') return true
  const msg = (
    cause instanceof Error ? cause.message : String(cause)
  ).toLowerCase()
  return (
    msg.includes('not found') ||
    msg.includes('terminal_not_found') ||
    msg.includes('no such terminal') ||
    msg.includes('missing terminal')
  )
}

type ClassifiedHerdrSendError = {
  kind: HerdrSendFailureKind
  retryable: boolean
  error: Error
}

export function classifyHerdrSendError(
  cause: unknown,
): ClassifiedHerdrSendError {
  const error = cause instanceof Error ? cause : new Error(String(cause))
  const rawKind =
    typeof (cause as { kind?: unknown })?.kind === 'string'
      ? (cause as { kind: string }).kind.trim().toLowerCase()
      : ''
  const rawCode =
    typeof (cause as { code?: unknown })?.code === 'string'
      ? (cause as { code: string }).code.trim().toLowerCase()
      : ''
  const hint =
    typeof (cause as { hint?: unknown })?.hint === 'string'
      ? (cause as { hint: string }).hint
      : ''
  const combined = `${error.message} ${hint}`

  if (rawCode === 'agent_blocked') {
    return { kind: 'blocked', retryable: false, error }
  }
  if (rawCode === 'not_submitted' || rawCode === 'open_elsewhere') {
    return { kind: 'failed', retryable: false, error }
  }

  if (
    rawKind === 'not_found' ||
    /terminal .* not found|terminal_not_found|no such terminal|has exited|has finished|not live/i.test(
      error.message,
    )
  ) {
    return { kind: 'not_found', retryable: false, error }
  }
  if (
    rawKind === 'disconnected' ||
    /not connected|disconnected|socket closed/i.test(error.message)
  ) {
    return { kind: 'disconnected', retryable: false, error }
  }
  if (
    rawKind === 'blocked' ||
    (/\bblocked\b/i.test(error.message) &&
      /nothing was typed|retry/i.test(combined))
  ) {
    return { kind: 'blocked', retryable: true, error }
  }
  if (
    rawKind === 'unavailable' ||
    rawKind === 'busy' ||
    /still starting|output has not settled|not settled|unfinished draft/i.test(
      combined,
    )
  ) {
    return { kind: 'unavailable', retryable: true, error }
  }
  return { kind: 'failed', retryable: false, error }
}

function defaultWait(ms: number): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), ms)
    timer.unref?.()
  })
}

function abortedOutcome(
  attempts: number,
): Exclude<ManagedTerminalDeliverTextResult, { ok: true }> {
  return {
    ok: false,
    attempts,
    kind: 'failed',
    retryable: false,
    aborted: true,
    error: new Error('Send aborted'),
  }
}

async function runSendPrecheck(input: {
  attempt: number
  address: string
  isAborted?: () => boolean
  beforeAttempt?: SendPrecheckFn
}): Promise<
  | { ok: true; address: string }
  | {
      ok: false
      outcome: Exclude<ManagedTerminalDeliverTextResult, { ok: true }>
    }
> {
  if (input.isAborted?.()) {
    return { ok: false, outcome: abortedOutcome(input.attempt) }
  }
  if (!input.beforeAttempt) return { ok: true, address: input.address }
  const check = await input.beforeAttempt(input.attempt)
  if (input.isAborted?.()) {
    return { ok: false, outcome: abortedOutcome(input.attempt) }
  }
  if (!check.ok) {
    return {
      ok: false,
      outcome: {
        ok: false,
        attempts: input.attempt,
        kind: check.kind,
        retryable: false,
        error: new Error(`Terminal send precheck failed: ${check.kind}`),
      },
    }
  }
  return { ok: true, address: check.address ?? input.address }
}

async function sendWithSettlingRetry(input: {
  send: (
    address: string,
    text: string,
    opts?: HerdrSendOptions,
  ) => Promise<HerdrSendResult>
  address: string
  text: string
  opts?: HerdrSendOptions
  retryDelaysMs?: readonly number[]
  isAborted?: () => boolean
  beforeAttempt?: SendPrecheckFn
  wait?: (ms: number) => Promise<boolean>
}): Promise<ManagedTerminalDeliverTextResult> {
  const delays = input.retryDelaysMs ?? DEFAULT_HERDR_SEND_RETRY_DELAYS_MS
  let targetAddress = input.address

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const pre = await runSendPrecheck({
      attempt,
      address: targetAddress,
      isAborted: input.isAborted,
      beforeAttempt: input.beforeAttempt,
    })
    if (!pre.ok) return pre.outcome
    targetAddress = pre.address

    try {
      const result = await input.send(targetAddress, input.text, input.opts)
      return { ok: true, attempts: attempt + 1, result }
    } catch (cause) {
      const classified = classifyHerdrSendError(cause)
      if (!classified.retryable || attempt >= delays.length) {
        return {
          ok: false,
          attempts: attempt + 1,
          ...classified,
        }
      }
      const delayMs = Math.max(0, delays[attempt]!)
      const keepGoing = input.wait
        ? await input.wait(delayMs)
        : await defaultWait(delayMs)
      if (!keepGoing || input.isAborted?.()) {
        return {
          ok: false,
          attempts: attempt + 1,
          ...classified,
          aborted: true,
        }
      }
    }
  }

  return {
    ok: false,
    attempts: delays.length + 1,
    kind: 'unavailable',
    retryable: true,
    error: new Error('Terminal send retries exhausted'),
  }
}

class DeliveryAbortedError extends Error {
  constructor() {
    super('Terminal send aborted')
    this.name = 'DeliveryAbortedError'
  }
}

/**
 * Single hardened text delivery primitive for managed terminals:
 * - Routes through `deliverHardenedPrompt` whenever `client.readScreen` exists
 *   (startup input-box readiness, modal/overlay guards, post-send Enter retries),
 *   using bounded `sendWithSettlingRetry` as the transport layer.
 * - Exposes first-class `onBeforeSend` / `onSendFailed` lifecycle hooks so
 *   higher-level callers never invoke `client.send(...)` directly.
 */
export async function deliverManagedTerminalText(
  input: ManagedTerminalDeliverTextInput,
): Promise<ManagedTerminalDeliverTextResult> {
  const baseSend =
    input.send ??
    ((addr: string, text: string, opts?: HerdrSendOptions) => {
      if (!input.client.send) {
        throw new Error(
          'Cannot deliver terminal text: herdrClient.send is unavailable.',
        )
      }
      return input.client.send(addr, text, opts)
    })

  const rawSend =
    input.onBeforeSend || input.onSendFailed
      ? async (addr: string, text: string, opts?: HerdrSendOptions) => {
          input.onBeforeSend?.(addr)
          try {
            return await baseSend(addr, text, opts)
          } catch (err) {
            input.onSendFailed?.(err)
            throw err
          }
        }
      : baseSend

  if (!input.client.readScreen) {
    return sendWithSettlingRetry({
      send: rawSend,
      address: input.address,
      text: input.text,
      opts: input.opts,
      retryDelaysMs: input.retryDelaysMs,
      isAborted: input.isAborted,
      beforeAttempt: input.beforeAttempt,
      wait: input.wait,
    })
  }

  // Run attempt 0 precheck outside try/catch so caller authorization errors
  // (e.g. `ProjectP2PError`) propagate identically to the `!readScreen` path.
  const pre = await runSendPrecheck({
    attempt: 0,
    address: input.address,
    isAborted: input.isAborted,
    beforeAttempt: input.beforeAttempt,
  })
  if (!pre.ok) return pre.outcome
  const targetAddress = pre.address

  const assertNotAborted = () => {
    if (input.isAborted?.()) throw new DeliveryAbortedError()
  }

  const resolvedTerminal =
    input.hardenedOptions?.terminal ??
    input.client
      .getSnapshot()
      .terminals.find((t) => t.address === targetAddress) ??
    (input.client.get
      ? await input.client.get(targetAddress).catch(() => undefined)
      : undefined)
  if (input.isAborted?.()) return abortedOutcome(0)

  const state: {
    attempts: number
    precheckCalls: number
    lastFailed: Exclude<ManagedTerminalDeliverTextResult, { ok: true }> | null
    precheckThrown: { error: unknown } | null
  } = {
    attempts: 0,
    precheckCalls: 1,
    lastFailed: null,
    precheckThrown: null,
  }

  const adapterClient: HerdrPromptDeliveryClient = {
    getSnapshot: () => input.client.getSnapshot(),
    readScreen: (addr) => {
      assertNotAborted()
      return input.client.readScreen!(addr)
    },
    ...(input.client.keys
      ? {
          keys: (addr, keys) => {
            assertNotAborted()
            return input.client.keys!(addr, keys)
          },
        }
      : {}),
    ...(input.client.attach
      ? {
          attach: (opts, handlers) => {
            assertNotAborted()
            return input.client.attach!(opts, handlers)
          },
        }
      : {}),
    send: async (addr, text, opts) => {
      const outcome = await sendWithSettlingRetry({
        send: rawSend,
        address: addr,
        text,
        opts,
        retryDelaysMs: input.retryDelaysMs,
        isAborted: input.isAborted,
        beforeAttempt: input.beforeAttempt
          ? async () => {
              const idx = state.precheckCalls++
              try {
                return await input.beforeAttempt!(idx)
              } catch (error) {
                state.precheckThrown = { error }
                throw error
              }
            }
          : undefined,
        wait: input.wait,
      })
      state.attempts += outcome.attempts
      if (!outcome.ok) {
        state.lastFailed = outcome
        throw outcome.error
      }
      state.lastFailed = null
      return outcome.result
    },
  }

  const baseSleep = input.hardenedOptions?.sleep
  const abortAwareSleep = input.isAborted
    ? async (ms: number) => {
        assertNotAborted()
        if (baseSleep) {
          await baseSleep(ms)
        } else if (input.wait) {
          const keepGoing = await input.wait(ms)
          if (!keepGoing) throw new DeliveryAbortedError()
        } else {
          await defaultWait(ms)
        }
        assertNotAborted()
      }
    : baseSleep

  try {
    const result = await deliverHardenedPrompt(
      adapterClient,
      targetAddress,
      input.text,
      {
        ...input.hardenedOptions,
        ...(resolvedTerminal ? { terminal: resolvedTerminal } : {}),
        ...(abortAwareSleep ? { sleep: abortAwareSleep } : {}),
        sendOpts: input.opts,
        freshStart: input.freshStart,
      },
    )
    if (input.isAborted?.()) return abortedOutcome(state.attempts)
    return { ok: true, attempts: Math.max(1, state.attempts), result }
  } catch (cause) {
    if (state.precheckThrown) throw state.precheckThrown.error
    if (cause instanceof DeliveryAbortedError || input.isAborted?.()) {
      return abortedOutcome(state.attempts)
    }
    if (state.lastFailed && cause === state.lastFailed.error) {
      return state.lastFailed
    }
    const classified = classifyHerdrSendError(cause)
    return {
      ok: false,
      attempts: state.attempts,
      ...classified,
    }
  }
}
