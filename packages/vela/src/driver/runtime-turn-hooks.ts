import type { VelaDatabase } from '../db/index.ts'
import { withProviderHooks } from '../providers/index.ts'
import type { DriverInboxItem, DriverTurnRequest } from '../runtime/driver.ts'
import type { ModelInput } from '../shared/provider-types.ts'
import type {
  ExtensionRunner,
  RuntimeExtensionSession,
} from './extensions/runner.ts'
import type { ExtensionSession } from './extensions/types.ts'
import { type ModelMessage, normalizeUserMessage } from './messages.ts'
import type { PreparedSessionEnv } from './runtime-session-setup.ts'
import type { VelaAgentDriverOptions } from './runtime-types.ts'
import type { SessionStore } from './session/index.ts'
import type { ToolRegistry } from './tools/registry.ts'
import type { TokenTracker } from './usage/tracker.ts'

/** Configures tool interception with MCP discovery readiness, extension `tool_call`/`tool_result` hooks, and approvals. */
export function wireRuntimeToolInterception(params: {
  registry: ToolRegistry
  prepared: PreparedSessionEnv
  extensionRunner: ExtensionRunner
  extView: ExtensionSession
  sessionId: string
  signal: AbortSignal
  toolApprovalCheck?: VelaAgentDriverOptions['toolApprovalCheck']
}): void {
  const {
    registry,
    prepared,
    extensionRunner,
    extView,
    sessionId,
    signal,
    toolApprovalCheck,
  } = params

  registry.setInterception({
    resolveEnv: () => prepared.resolveEnv(),
    before: async (toolName, input, ctx) => {
      if (toolName === 'tool_search' && prepared.mcpLease) {
        await prepared.mcpLease.waitForAll(signal)
      }
      let nextInput = input
      let approval: { required: true; summary: string } | undefined
      if (extensionRunner.hasHandlers('tool_call', toolName)) {
        const extDecision = await extensionRunner.toolCall(
          extView,
          ctx.toolCallId,
          toolName,
          nextInput,
        )
        if (extDecision.block) {
          return {
            input: extDecision.input,
            block: true,
            reason: extDecision.reason,
          }
        }
        nextInput = extDecision.input
        if (extDecision.approval) {
          if (prepared.boundChannel && !toolApprovalCheck) {
            return {
              input: nextInput,
              block: true,
              reason: `Tool approval required (${extDecision.approval.summary}), which is unavailable in ${prepared.boundChannel} sessions`,
            }
          }
          approval = {
            required: true,
            summary: extDecision.approval.summary,
          }
        }
      }
      if (!approval && toolApprovalCheck) {
        const decision = await toolApprovalCheck(
          toolName,
          nextInput,
          ctx.sessionId ?? sessionId,
        )
        if (decision?.requireApproval) {
          approval = {
            required: true,
            summary: decision.summary ?? `Approve ${toolName} execution`,
          }
        }
      }
      return {
        input: nextInput,
        ...(approval ? { approval } : {}),
      }
    },
    after: async (toolName, input, output, ctx, isError) => {
      if (!extensionRunner.hasHandlers('tool_result', toolName)) {
        return output
      }
      return extensionRunner.toolResult(
        extView,
        ctx.toolCallId,
        toolName,
        input,
        output,
        isError,
      )
    },
  })
}

function formatHookInputText(inputs: readonly DriverInboxItem[]): string {
  return inputs
    .map((i) => (typeof i.payload.text === 'string' ? i.payload.text : ''))
    .filter(Boolean)
    .join('\n\n')
}

interface SavedHookInput {
  hookInputText: string
  inputs?: DriverInboxItem[]
}

export function saveEffectiveHookInput(
  db: VelaDatabase,
  runId: string,
  request: DriverTurnRequest,
): void {
  const key = `run_input_meta:${runId}`
  const existingRow = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    key,
  )
  let base: Record<string, unknown> = {}
  if (existingRow) {
    try {
      const parsed = JSON.parse(existingRow.value_json)
      if (parsed && typeof parsed === 'object') {
        base = parsed as Record<string, unknown>
      }
    } catch {
      base = {}
    }
  }
  const hookInputText = formatHookInputText(request.inputs)
  db.run(
    'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    key,
    JSON.stringify({ ...base, hookInputText, hookInputs: request.inputs }),
    new Date().toISOString(),
  )
}

export function loadEffectiveHookInput(
  db: VelaDatabase,
  runId: string,
): SavedHookInput | undefined {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    `run_input_meta:${runId}`,
  )
  if (!row) return undefined
  try {
    const parsed = JSON.parse(row.value_json) as {
      hookInputText?: unknown
      hookInputs?: unknown
    }
    if (typeof parsed.hookInputText !== 'string') return undefined
    const inputs = Array.isArray(parsed.hookInputs)
      ? (parsed.hookInputs as DriverInboxItem[])
      : undefined
    return {
      hookInputText: parsed.hookInputText,
      ...(inputs ? { inputs } : {}),
    }
  } catch {
    return undefined
  }
}

/** Runs `input` extension hooks against user inbox inputs, returning `handled: true` if every input was consumed. */
export async function applyInputExtensionHooks(params: {
  extensionRunner: ExtensionRunner
  extView: ExtensionSession
  request: DriverTurnRequest
}): Promise<{
  request: DriverTurnRequest
  changed: boolean
  handledAll: boolean
}> {
  const { extensionRunner, extView, request } = params
  if (!extensionRunner.hasHandlers('input')) {
    return { request, changed: false, handledAll: false }
  }
  const filteredInputs: DriverInboxItem[] = []
  let changed = false
  for (const item of request.inputs) {
    if (item.source === 'user' && typeof item.payload.text === 'string') {
      changed = true
      const res = await extensionRunner.input(
        extView,
        item.payload.text,
        'interactive',
      )
      if (!res) continue
      filteredInputs.push({
        ...item,
        payload: { ...item.payload, text: res.text },
      })
    } else {
      filteredInputs.push(item)
    }
  }
  if (!changed) {
    return { request, changed: false, handledAll: false }
  }
  return {
    request: { ...request, inputs: filteredInputs },
    changed: true,
    handledAll: filteredInputs.length === 0,
  }
}

/** Runs `before_agent_start` extension hooks, updating prompt sections/overrides and committing custom messages. */
export async function applyBeforeAgentStartHooks(params: {
  extensionRunner: ExtensionRunner
  extView: RuntimeExtensionSession
  prepared: PreparedSessionEnv
  request: DriverTurnRequest
  activeStore: SessionStore
  messages: ModelMessage[]
  tracker: TokenTracker
  hookOutputCommitted: boolean
  hookInputText?: string
}): Promise<{
  systemPrompt?: string
  sections?: Record<string, string>
}> {
  const {
    extensionRunner,
    extView,
    request,
    activeStore,
    messages,
    tracker,
    hookOutputCommitted,
  } = params
  if (!extensionRunner.hasHandlers('before_agent_start')) {
    return {}
  }
  const hookInputText =
    params.hookInputText ?? formatHookInputText(request.inputs)
  const started = await extensionRunner.beforeAgentStart(extView, hookInputText)
  if (!hookOutputCommitted && started.messages.length > 0) {
    const notes = await Promise.all(
      started.messages.map(
        async (cm) =>
          [
            cm,
            (await normalizeUserMessage({
              role: 'user',
              content: cm.content,
            })) as ModelMessage & { role: 'user' },
          ] as const,
      ),
    )
    // One transaction, stamped with the run, so a resumed run can tell whether they landed.
    activeStore.runInTransaction(() => {
      for (const [cm, msg] of notes) {
        const entry = activeStore.appendCustomMessage(
          msg,
          {
            customType: cm.customType,
            display: cm.display === true,
            details: cm.details,
          },
          { runId: request.runId },
        )
        request.onEvent({
          type: 'message_committed',
          runId: request.runId,
          messageId: entry.id,
          message: msg,
          customType: cm.customType,
          display: cm.display === true,
        })
      }
    })
    for (const [, msg] of notes) {
      messages.push(msg)
      tracker.addMessage(msg)
    }
  }
  return {
    ...(started.systemPrompt !== undefined
      ? { systemPrompt: started.systemPrompt }
      : {}),
    ...(Object.keys(started.sections).length > 0
      ? { sections: started.sections }
      : {}),
  }
}

/** Wraps the resolved model with `before_provider_request`/`after_provider_response`/`provider_stream_event` hooks when needed. */
export function wrapModelWithExtensionHooks(
  model: ModelInput,
  extensionRunner: ExtensionRunner,
  extView: ExtensionSession,
): ModelInput {
  const hasProviderHooks =
    extensionRunner.hasHandlers('before_provider_request') ||
    extensionRunner.hasHandlers('after_provider_response') ||
    extensionRunner.hasHandlers('provider_stream_event') ||
    extensionRunner.hasHandlers('tool_call', undefined, { scopedOnly: true })
  if (!hasProviderHooks) return model
  return withProviderHooks(model, {
    has: (event, toolName, opts) =>
      extensionRunner.hasHandlers(event, toolName, opts),
    beforeRequest: (hookParams) =>
      extensionRunner.beforeProviderRequest(extView, hookParams),
    afterResponse: (headers) =>
      extensionRunner.afterProviderResponse(extView, headers),
    streamEvent: (event) =>
      extensionRunner.providerStreamEvent(extView, {
        type: 'provider_stream_event',
        ...event,
      }),
  })
}
