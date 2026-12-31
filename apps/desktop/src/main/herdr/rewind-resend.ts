/**
 * True destructive Rewind-and-Resend orchestration for Herdr Retry & Edit-and-Resend
 * (`main/herdr/rewind-resend.ts`), extracted cleanly from `rewind.ts`.
 */

import {
  type HerdrQueueAttachmentInput,
  type HerdrRewindForResendInput,
  type HerdrRewindForResendResult,
  type HerdrRewindInput,
  type HerdrRewindResult,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import type { RemoteCheckpointExecFn } from './checkpoints-remote.ts'
import { deliverTerminalPrompt } from './commands.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { classifyTerminalScreen } from './screen-state/index.ts'
import type { HerdrPromptDeliveryClient } from './submit-guard.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const STOP_POLL_MS = 200
const RESEND_RETRY_POLL_MS = 400
const TRANSIENT_NOT_READY_RE =
  /still starting|not ready|not_ready|unavailable|initializing|busy/i

export type HerdrRewindInteractiveClient = HerdrPromptDeliveryClient & {
  interrupt(
    terminal: string,
    timeout?: number,
  ): Promise<{ outcome: string; key: string }>
  put(
    terminal: string,
    name: string,
    dataBase64: string,
  ): Promise<{ path: string; bytes: number }>
  machineExec?: RemoteCheckpointExecFn
}

export type HerdrRewindResendHost = {
  client: HerdrRewindInteractiveClient
  supportedEngines: ReadonlySet<string>
  resolveBinding(terminal: HerdrTerminal): Promise<SessionBinding | null>
  executeConversationRewind(
    input: HerdrRewindInput,
    allowStoppingBusy: boolean,
  ): Promise<HerdrRewindResult>
  notifySent?: (address: string) => void
  sleep: (ms: number) => Promise<void>
  stopWaitTimeoutMs: number
  resendInitialSettleMs: number
  resendReadyTimeoutMs: number
}

async function safeReadRewindScreen(
  host: HerdrRewindResendHost,
  address: string,
): Promise<string | null> {
  if (!host.client.readScreen) return null
  try {
    return (await host.client.readScreen(address)).text
  } catch {
    return null
  }
}

function isSettledForRewindResend(kind: string): boolean {
  return (
    kind === 'ready_for_input' ||
    kind === 'shell_idle' ||
    kind === 'dismissible_overlay'
  )
}

async function stopWorkingTerminal(
  host: HerdrRewindResendHost,
  address: string,
  engine: string,
): Promise<boolean> {
  await host.client.interrupt(address).catch(() => {})
  const deadline = Date.now() + host.stopWaitTimeoutMs
  while (true) {
    const current = host.client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
    const snapshotIdle =
      current?.state !== 'live' || current.status?.state !== 'working'
    if (snapshotIdle) {
      if (current?.state !== 'live' || !host.client.readScreen) return true
      const screen = await safeReadRewindScreen(host, address)
      if (screen !== null) {
        const state = classifyTerminalScreen({
          screen,
          engine,
          terminal: current,
        })
        if (state.kind !== 'working' && state.kind !== 'booting') return true
      } else {
        return true
      }
    }
    if (Date.now() >= deadline) return false
    await host.sleep(STOP_POLL_MS)
  }
}

async function uploadAttachments(
  host: HerdrRewindResendHost,
  address: string,
  attachments: readonly HerdrQueueAttachmentInput[],
): Promise<string[]> {
  const paths: string[] = []
  for (const att of attachments) {
    const uploaded = await host.client.put(address, att.name, att.dataBase64)
    if (uploaded.path) paths.push(uploaded.path)
  }
  return paths
}

async function waitForSettledScreenBeforeResend(
  host: HerdrRewindResendHost,
  address: string,
  engine: string,
  replacedTerminal: boolean,
): Promise<void> {
  if (!host.client.readScreen) {
    if (host.resendInitialSettleMs > 0) {
      await host.sleep(host.resendInitialSettleMs)
    }
    return
  }
  const deadline = Date.now() + host.resendReadyTimeoutMs
  let lastKind = 'unknown'
  while (true) {
    const current = host.client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
    if (current && current.state !== 'live') {
      throw new Error(
        `Rewound terminal "${address}" exited before prompt could be resent.`,
      )
    }
    const screen = await safeReadRewindScreen(host, address)
    if (screen !== null) {
      const state = classifyTerminalScreen({
        screen,
        engine,
        terminal: current,
      })
      lastKind = state.kind
      const statusSettled =
        current?.status?.state === 'idle' || current?.status?.state === 'done'
      if (
        isSettledForRewindResend(state.kind) ||
        (!replacedTerminal &&
          statusSettled &&
          state.kind !== 'working' &&
          state.kind !== 'modal_blocking')
      ) {
        return
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for rewound ${engine} terminal to settle before resending (last screen state: ${lastKind}).`,
      )
    }
    await host.sleep(STOP_POLL_MS)
  }
}

async function deliverWhenReady(
  host: HerdrRewindResendHost,
  address: string,
  engine: string,
  payload: string,
  replacedTerminal: boolean,
): Promise<void> {
  await waitForSettledScreenBeforeResend(
    host,
    address,
    engine,
    replacedTerminal,
  )
  const deadline = Date.now() + host.resendReadyTimeoutMs
  let lastError: unknown = null
  while (true) {
    try {
      await deliverTerminalPrompt(host.client, address, payload)
      return
    } catch (error) {
      lastError = error
      const msg = error instanceof Error ? error.message : String(error)
      if (!TRANSIENT_NOT_READY_RE.test(msg) || Date.now() >= deadline) {
        throw lastError
      }
      await host.sleep(RESEND_RETRY_POLL_MS)
    }
  }
}

export async function runHerdrRewindForResend(
  host: HerdrRewindResendHost,
  input: HerdrRewindForResendInput,
): Promise<HerdrRewindForResendResult> {
  const t = getMainTranslator()
  const snapshot = host.client.getSnapshot()
  const terminal = snapshot.terminals.find(
    (item) => item.address === input.terminal,
  )
  if (!terminal) {
    return {
      ok: false,
      code: 'terminal_not_found',
      rewound: false,
      message: t('main.herdr.rewind.terminalGone'),
    }
  }
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  const resolvedBinding = await host.resolveBinding(terminal)
  const engine =
    resolvedBinding &&
    (resolvedBinding.kind === 'file' || resolvedBinding.kind === 'vela-rpc')
      ? resolvedBinding.engine
      : detected !== 'unknown'
        ? detected
        : normalizeHerdrEngine(terminal.engine)

  if (
    terminal.machine !== null &&
    (engine === 'vela' ||
      resolvedBinding?.kind === 'vela-rpc' ||
      resolvedBinding?.engine === 'vela')
  ) {
    return {
      ok: false,
      code: 'remote_unsupported',
      rewound: false,
      message: t('main.herdr.rewind.resendRemoteUnsupported'),
    }
  }

  if (!engine || !host.supportedEngines.has(engine)) {
    return {
      ok: false,
      code: 'unsupported_agent',
      rewound: false,
      message:
        engine === 'vela'
          ? t('main.herdr.rewind.velaConversationUnsupported')
          : t('main.herdr.rewind.resendUnsupportedAgent', {
              agent: engine || 'This agent',
            }),
    }
  }

  if (terminal.machine !== null && !host.client.machineExec) {
    return {
      ok: false,
      code: 'remote_unsupported',
      rewound: false,
      message: t('main.herdr.rewind.resendRemoteUnsupported'),
    }
  }

  if (
    input.stopIfWorking &&
    terminal.state === 'live' &&
    terminal.status?.state === 'working'
  ) {
    const stopped = await stopWorkingTerminal(host, terminal.address, engine)
    if (!stopped) {
      return {
        ok: false,
        code: 'agent_busy',
        rewound: false,
        message: t('main.herdr.rewind.agentBusy', { agent: engine }),
      }
    }
  }

  const rewound = await host.executeConversationRewind(
    {
      terminal: input.terminal,
      messageId: input.messageId,
      mode: 'conversation',
    },
    Boolean(input.stopIfWorking),
  )

  if (!rewound.ok) {
    return {
      ok: false,
      code: rewound.code,
      rewound: false,
      message: rewound.message,
    }
  }

  const targetTerminal = rewound.terminal
  const textToSend = input.text.trim()
  const attachments = input.attachments ?? []
  if (!textToSend && attachments.length === 0) {
    return {
      ok: true,
      terminal: targetTerminal,
      ...(rewound.replacedTerminal
        ? { replacedTerminal: rewound.replacedTerminal }
        : {}),
      ...(rewound.sessionId ? { sessionId: rewound.sessionId } : {}),
      rewound: true,
      sent: false,
      text: rewound.text,
    }
  }

  try {
    const uploadedPaths = await uploadAttachments(
      host,
      targetTerminal.address,
      attachments,
    )
    const wirePayload =
      uploadedPaths.length > 0
        ? textToSend
          ? `${textToSend}\n${uploadedPaths.join('\n')}`
          : uploadedPaths.join('\n')
        : textToSend

    await deliverWhenReady(
      host,
      targetTerminal.address,
      engine,
      wirePayload,
      Boolean(rewound.replacedTerminal),
    )
    host.notifySent?.(targetTerminal.address)
    return {
      ok: true,
      terminal: targetTerminal,
      ...(rewound.replacedTerminal
        ? { replacedTerminal: rewound.replacedTerminal }
        : {}),
      ...(rewound.sessionId ? { sessionId: rewound.sessionId } : {}),
      rewound: true,
      sent: true,
      text: input.text,
      ...(uploadedPaths.length > 0 ? { uploadedPaths } : {}),
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : ''
    return {
      ok: false,
      code: 'send_failed',
      rewound: true,
      terminal: targetTerminal,
      text: input.text,
      message: detail
        ? t('main.herdr.rewind.resendSendFailedDetail', { detail })
        : t('main.herdr.rewind.resendSendFailed'),
    }
  }
}
