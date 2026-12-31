import type { ModelMessage } from './messages.ts'
import { createExtensionSessionView } from './runtime-extensions.ts'
import {
  type DriverSharedState,
  type PreparedSessionEnv,
  prepareSessionSetup,
} from './runtime-session-setup.ts'
import type { SessionStore } from './session/index.ts'

/** Builds the active system prompt for a prepared control session. */
export function buildPreparedSystemPrompt(
  prepared: PreparedSessionEnv,
  sessionId: string,
  extraSections?: Record<string, string>,
): string {
  return prepared.builder.build({
    sessionId,
    activeTools: prepared.registry.getActiveTools(),
    deferredToolSummary: prepared.registry.getDeferredToolSummary(),
    extensionSections: extraSections
      ? { ...prepared.runtimeSections, ...extraSections }
      : prepared.runtimeSections,
  })
}

/** Prepares an offline/non-MCP session environment for inspect, bash, command, compact, or tree ops. */
export function prepareControlSession(params: {
  state: DriverSharedState
  sessionId: string
  projectId: string | null
  saved: Awaited<ReturnType<SessionStore['loadSaved']>>
  store: SessionStore
  messages: ModelMessage[]
  signal: AbortSignal
  allowNoModel: boolean
}): Promise<PreparedSessionEnv> {
  return prepareSessionSetup({
    ...params,
    attachMcp: false,
  })
}

/** Loads the session store and prepares a control session with a fresh AbortController. */
export async function openControlSession(params: {
  state: DriverSharedState
  loadStore: (sessionId: string) => Promise<{
    store: SessionStore
    saved: Awaited<ReturnType<SessionStore['loadSaved']>>
  }>
  sessionId: string
  projectId: string | null
  allowNoModel: boolean
  existing?: {
    store: SessionStore
    saved: Awaited<ReturnType<SessionStore['loadSaved']>>
  }
}): Promise<{
  store: SessionStore
  saved: Awaited<ReturnType<SessionStore['loadSaved']>>
  controller: AbortController
  messages: ModelMessage[]
  prepared: PreparedSessionEnv
}> {
  const { store, saved } =
    params.existing ?? (await params.loadStore(params.sessionId))
  const controller = new AbortController()
  const messages: ModelMessage[] = [...(saved?.messages ?? [])]
  const prepared = await prepareControlSession({
    state: params.state,
    sessionId: params.sessionId,
    projectId: params.projectId,
    saved,
    store,
    messages,
    signal: controller.signal,
    allowNoModel: params.allowNoModel,
  })
  return { store, saved, controller, messages, prepared }
}

/** Builds an extension session view bound to a prepared control session. */
export function createPreparedExtensionView(params: {
  state: DriverSharedState
  sessionId: string
  projectId: string | null
  store: SessionStore
  messages: ModelMessage[]
  prepared: PreparedSessionEnv
  signal: AbortSignal
  trackActiveTools?: boolean
}) {
  const {
    state,
    sessionId,
    projectId,
    store,
    messages,
    prepared,
    signal,
    trackActiveTools = false,
  } = params
  return createExtensionSessionView({
    sessionId,
    cwd: prepared.location.cwd,
    name: prepared.sessionName,
    channel: prepared.boundChannel,
    messages,
    registry: prepared.registry,
    store,
    eventBus: state.options.eventBus,
    projectId,
    signal,
    buildSystem: (sections, override) =>
      override ?? buildPreparedSystemPrompt(prepared, sessionId, sections),
    ...(trackActiveTools
      ? {
          onSetActiveTools: (names: readonly string[] | undefined) =>
            state.sessionActiveTools.set(
              sessionId,
              names ? [...names] : undefined,
            ),
        }
      : {}),
  })
}
