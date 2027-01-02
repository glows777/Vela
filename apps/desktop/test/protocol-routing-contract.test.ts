import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import type { HerdrIpcSender } from '../src/main/herdr/ipc-dispatch.ts'
import type { RemoteHostBridgeClient } from '../src/main/remote-hosts/bridge-client.ts'
import { dispatchTerminalContractRequest } from '../src/main/remote-hosts/contract-router.ts'
import {
  createRemoteHerdrProxy,
  type RemoteHerdrProxy,
} from '../src/main/remote-hosts/herdr-proxy.ts'
import {
  createHostAwareProjectsRouter,
  type HostAwareProjectsRouter,
} from '../src/main/remote-hosts/projects-router.ts'
import type { RemoteHostRegistry } from '../src/main/remote-hosts/registry.ts'
import { applyHerdrResponseRewrite } from '../src/main/remote-hosts/snapshot-overlay.ts'
import { createContractMethodProxy } from '../src/preload/contract-proxy.ts'
import type { HerdrBridge, HerdrRequest } from '../src/shared/herdr.ts'
import { defineRoutedRpcContract } from '../src/shared/protocol/contract.ts'
import {
  type HerdrCustomRoutingMethod,
  herdrRpcContract,
} from '../src/shared/protocol/herdr-contract.ts'
import { HOST_PROTOCOL_CONTRACTS } from '../src/shared/protocol/index.ts'
import {
  HERDR_METHODS,
  PROJECTS_METHODS,
  WORKSPACE_INSPECTOR_METHODS,
} from '../src/shared/protocol/methods.ts'
import {
  ARTIFACTS_PRELOAD_METHOD_SPECS,
  type ContractMethodSpec,
  HERDR_PRELOAD_METHOD_SPECS,
  INTEGRATIONS_PRELOAD_METHOD_SPECS,
  MODELS_CONFIG_PRELOAD_METHOD_SPECS,
  OPEN_ARTIFACTS_PRELOAD_METHOD_SPECS,
  PROJECTS_PRELOAD_METHOD_SPECS,
  UI_PRELOAD_METHOD_SPECS,
  USAGE_PRELOAD_METHOD_SPECS,
  WORKSPACE_PRELOAD_METHOD_SPECS,
} from '../src/shared/protocol/preload-specs.ts'
import {
  type ProjectsCustomRoutingMethod,
  projectsRpcContract,
} from '../src/shared/protocol/projects-contract.ts'
import {
  type HerdrRoutingPolicy,
  routeByProjectKey,
  routeByTerminal,
} from '../src/shared/protocol/routing.ts'
import { workspaceRpcContract } from '../src/shared/protocol/workspace-contract.ts'
import type { RemoteHostSummary } from '../src/shared/remote-hosts.ts'
import type {
  WorkspaceInspectorBridge,
  WorkspaceInspectorRequest,
} from '../src/shared/workspace-inspector.ts'

const activeProxies: RemoteHerdrProxy[] = []
const activeRouters: HostAwareProjectsRouter[] = []

afterEach(() => {
  for (const proxy of activeProxies.splice(0)) proxy.dispose()
  for (const router of activeRouters.splice(0)) router.dispose()
})

type StubHostCall = {
  hostId: string
  scope: string
  payload: Record<string, unknown>
}

function createStubRegistry(
  hosts: ReadonlyArray<{
    id: string
    name: string
    connected?: boolean
    handler?: (
      scope: string,
      payload: Record<string, unknown>,
    ) => unknown | Promise<unknown>
  }>,
): {
  registry: RemoteHostRegistry
  calls: StubHostCall[]
} {
  const calls: StubHostCall[] = []
  const summaries = new Map<string, RemoteHostSummary>()
  const clients = new Map<string, RemoteHostBridgeClient>()
  const eventListeners = new Map<
    string,
    Map<string, Set<(payload: unknown) => void>>
  >()

  for (const host of hosts) {
    const connected = host.connected ?? true
    summaries.set(host.id, {
      id: host.id,
      name: host.name,
      baseUrl: `http://127.0.0.1:4747`,
      serverId: `srv-${host.id}`,
      source: 'pair_uri',
      addedAt: 1,
      updatedAt: 1,
      hasToken: true,
      tokenStorage: 'private_file',
      status: {
        state: connected ? 'connected' : 'disconnected',
        latencyMs: 1,
        lastConnectedAt: 1,
      },
    })
    clients.set(host.id, {
      isConnected: () => connected,
      getSnapshot: () => null,
      on: (event: string, fn: (payload: unknown) => void) => {
        let map = eventListeners.get(host.id)
        if (!map) {
          map = new Map()
          eventListeners.set(host.id, map)
        }
        let set = map.get(event)
        if (!set) {
          set = new Set()
          map.set(event, set)
        }
        set.add(fn)
        return () => {
          set?.delete(fn)
        }
      },
      request: async (scope: string, payload: Record<string, unknown>) => {
        calls.push({ hostId: host.id, scope, payload })
        if (host.handler) return await host.handler(scope, payload)
        return { ok: true }
      },
    } as unknown as RemoteHostBridgeClient)
  }

  const registry = {
    hasHost: (id: string) => summaries.has(id),
    getSummary: (id: string) => summaries.get(id),
    listSummaries: () => [...summaries.values()],
    getClient: (id: string) => clients.get(id),
    subscribe: () => () => {},
  } as unknown as RemoteHostRegistry

  return {
    registry,
    calls,
    emitHostEvent: (hostId: string, event: string, payload: unknown) => {
      for (const fn of eventListeners.get(hostId)?.get(event) ?? []) {
        fn(payload)
      }
    },
  }
}

const dummySender: HerdrIpcSender = {
  id: 42,
  isDestroyed: () => false,
  sendEvent: () => {},
}

function getZodObjectShape(
  schema: z.ZodType,
): Record<string, z.ZodType> | null {
  if (schema instanceof z.ZodObject) {
    return schema.shape as Record<string, z.ZodType>
  }
  return null
}

function specArgNames(spec: ContractMethodSpec): {
  positional: readonly string[]
  picked: readonly string[]
} {
  if (Array.isArray(spec)) return { positional: spec, picked: [] }
  if (typeof spec === 'function') return { positional: [], picked: [] }
  const obj = spec as {
    readonly args: readonly string[]
    readonly pickFromLast?: readonly string[]
  }
  return { positional: obj.args, picked: obj.pickFromLast ?? [] }
}

describe('Declarative RPC contract routing metadata and compile-time exhaustiveness', () => {
  test('every method across herdr, projects, and workspace contracts declares a valid routing policy aligned with Zod params', () => {
    expect(Object.keys(herdrRpcContract.methods)).toEqual([...HERDR_METHODS])
    expect(Object.keys(projectsRpcContract.methods)).toEqual([
      ...PROJECTS_METHODS,
    ])
    expect(Object.keys(workspaceRpcContract.methods)).toEqual([
      ...WORKSPACE_INSPECTOR_METHODS,
    ])

    const validKinds = new Set([
      'local-only',
      'by-terminal',
      'by-project-key',
      'custom',
    ])

    for (const [name, spec] of Object.entries(herdrRpcContract.methods)) {
      expect(validKinds.has(spec.routing.kind), `herdr.${name}`).toBe(true)
      const shape = getZodObjectShape(spec.params)
      expect(shape, `herdr.${name} params shape`).not.toBeNull()
      if (spec.routing.kind === 'by-terminal') {
        if (spec.routing.field === 'terminal') {
          expect(shape?.terminal, `herdr.${name} terminal param`).toBeDefined()
        } else if (spec.routing.field === 'input.terminal') {
          expect(shape?.input, `herdr.${name} input param`).toBeDefined()
          const inputShape = getZodObjectShape(shape!.input!)
          expect(
            inputShape?.terminal,
            `herdr.${name} input.terminal param`,
          ).toBeDefined()
        }
      }
    }

    for (const [name, spec] of Object.entries(projectsRpcContract.methods)) {
      expect(validKinds.has(spec.routing.kind), `projects.${name}`).toBe(true)
      expect(spec.routing.kind).not.toBe('by-terminal')
    }

    for (const [name, spec] of Object.entries(workspaceRpcContract.methods)) {
      expect(spec.routing.kind, `workspace.${name}`).toBe('by-terminal')
      if (spec.routing.kind === 'by-terminal') {
        expect(spec.routing.field).toBe('target.address')
      }
      const shape = getZodObjectShape(spec.params)
      expect(shape?.target, `workspace.${name} target param`).toBeDefined()
    }

    // Compile-time negative checks verifying tsc rejects missing routing or
    // wrong-domain policies and enforces exhaustive custom handler maps.
    const compileTimeGuard = () => {
      defineRoutedRpcContract<HerdrRoutingPolicy>()({
        scope: 'herdr',
        channel: 'test',
        label: 'Test',
        methods: {
          // @ts-expect-error routing is mandatory on routed contracts
          missingRouting: {
            exposure: 'bridge' as const,
            params: z.object({ method: z.literal('missingRouting') }),
            result: z.void(),
          },
          wrongDomainPolicy: {
            exposure: 'bridge' as const,
            // @ts-expect-error by-project-key is not assignable to HerdrRoutingPolicy
            routing: routeByProjectKey('none'),
            params: z.object({ method: z.literal('wrongDomainPolicy') }),
            result: z.void(),
          },
          validByTerminal: {
            exposure: 'bridge' as const,
            routing: routeByTerminal('terminal'),
            params: z.object({
              method: z.literal('validByTerminal'),
              terminal: z.string(),
            }),
            result: z.void(),
          },
        },
      })
      // @ts-expect-error missing custom Herdr method must fail exhaustiveness
      const _incompleteHerdr: Record<HerdrCustomRoutingMethod, true> = {
        getSnapshot: true,
      }
      // @ts-expect-error missing custom Projects method must fail exhaustiveness
      const _incompleteProjects: Record<ProjectsCustomRoutingMethod, true> = {
        listProjects: true,
      }
      // @ts-expect-error projectsRpcContract (by-project-key) must not satisfy terminal contract router
      const _rejectNonTerminalContract = () =>
        dispatchTerminalContractRequest({
          contract: projectsRpcContract,
          scope: 'herdr',
          registry: {} as RemoteHostRegistry,
          request: { method: 'info' },
          dispatchLocal: async () => undefined,
          customHandlers: {
            listProjects: async () => [],
            adoptTerminal: async () => ({}),
            setPresenceView: async () => ({}),
          },
        })
      return [_incompleteHerdr, _incompleteProjects, _rejectNonTerminalContract]
    }
    expect(typeof compileTimeGuard).toBe('function')
  })

  test('preload specs cover 100% of proxied Herdr and Workspace methods, match Zod params, and emit exact wire payloads', async () => {
    const customHerdrMethods = ['getSnapshot', 'attach', 'detach'] as const
    const expectedHerdrProxied = HERDR_METHODS.filter(
      (m) => !(customHerdrMethods as readonly string[]).includes(m),
    )
    expect(Object.keys(HERDR_PRELOAD_METHOD_SPECS).sort()).toEqual(
      [...expectedHerdrProxied].sort(),
    )
    expect(Object.keys(WORKSPACE_PRELOAD_METHOD_SPECS).sort()).toEqual(
      [...WORKSPACE_INSPECTOR_METHODS].sort(),
    )

    const verifyContractParams = (
      contractMethods: Record<string, { params: z.ZodType }>,
      specs: Record<string, ContractMethodSpec>,
      label: string,
    ) => {
      for (const [method, spec] of Object.entries(specs)) {
        const shape = getZodObjectShape(contractMethods[method]!.params)!
        const { positional, picked } = specArgNames(spec)
        const declared = new Set([...positional, ...picked])
        for (const arg of declared) {
          expect(shape[arg], `${label}.${method} arg '${arg}'`).toBeDefined()
        }
        for (const [key, fieldSchema] of Object.entries(shape)) {
          if (key === 'method') continue
          if (!fieldSchema.isOptional()) {
            expect(
              declared.has(key),
              `${label}.${method} required field '${key}' missing from preload spec`,
            ).toBe(true)
          }
        }
      }
    }

    verifyContractParams(
      herdrRpcContract.methods,
      HERDR_PRELOAD_METHOD_SPECS,
      'herdr',
    )
    verifyContractParams(
      workspaceRpcContract.methods,
      WORKSPACE_PRELOAD_METHOD_SPECS,
      'workspace',
    )

    const sentHerdr: HerdrRequest[] = []
    const herdrProxy = createContractMethodProxy<
      Required<
        Omit<
          HerdrBridge,
          | 'getSnapshot'
          | 'onSnapshot'
          | 'attach'
          | 'onTranscriptUpdate'
          | 'onLivePreview'
          | 'onReplySuggestions'
          | 'onStepSummary'
          | 'onSkillSuggestion'
          | 'onInteractionState'
          | 'onNavigateTerminal'
        >
      >,
      HerdrRequest
    >(async (req) => {
      sentHerdr.push(req)
      return undefined as never
    }, HERDR_PRELOAD_METHOD_SPECS)

    await herdrProxy.restartTerminal('bridge:macb:t1')
    await herdrProxy.readScreen('t1')
    await herdrProxy.readScreen('t1', { styled: true })
    await herdrProxy.readAttachmentImage('t1', 'img.png', { thumbnail: true })
    await herdrProxy.readAssistantImage('t1', 'out.png', {
      thumbnail: undefined,
    })
    await herdrProxy.getApproval('t1', { probeUnreported: true })
    await herdrProxy.watchInteraction('t1', { probeUnreported: true })
    await herdrProxy.unwatchInteraction('t1')
    await herdrProxy.refreshInteraction('t1')
    await herdrProxy.watchSubagent({
      terminal: 't1',
      subagentId: 'tool:tu-1',
      toolUseId: 'tu-1',
    })
    await herdrProxy.unwatchSubagent('t1', 'tool:tu-1')
    await herdrProxy.setActiveTerminal(null)

    expect(sentHerdr).toEqual([
      { method: 'restartTerminal', terminal: 'bridge:macb:t1' },
      { method: 'readScreen', terminal: 't1' },
      { method: 'readScreen', terminal: 't1', styled: true },
      {
        method: 'readAttachmentImage',
        terminal: 't1',
        path: 'img.png',
        thumbnail: true,
      },
      { method: 'readAssistantImage', terminal: 't1', path: 'out.png' },
      { method: 'getApproval', terminal: 't1', probeUnreported: true },
      { method: 'watchInteraction', terminal: 't1', probeUnreported: true },
      { method: 'unwatchInteraction', terminal: 't1' },
      { method: 'refreshInteraction', terminal: 't1' },
      {
        method: 'watchSubagent',
        input: { terminal: 't1', subagentId: 'tool:tu-1', toolUseId: 'tu-1' },
      },
      { method: 'unwatchSubagent', terminal: 't1', subagentId: 'tool:tu-1' },
      { method: 'setActiveTerminal', terminal: null },
    ])

    const sentWs: WorkspaceInspectorRequest[] = []
    const wsProxy = createContractMethodProxy<
      Required<WorkspaceInspectorBridge>,
      WorkspaceInspectorRequest
    >(async (req) => {
      sentWs.push(req)
      return undefined as never
    }, WORKSPACE_PRELOAD_METHOD_SPECS)

    const target = { kind: 'herdr' as const, address: 'bridge:macb:t1' }
    await wsProxy.commit(target, 'feat: test')
    await wsProxy.commit(target, 'feat: all', { stageAll: true })
    expect(sentWs).toEqual([
      { method: 'commit', target, message: 'feat: test' },
      { method: 'commit', target, message: 'feat: all', stageAll: true },
    ])

    // Auto-derived specs cover all remaining contract-backed preload domains too.
    expect(Object.keys(PROJECTS_PRELOAD_METHOD_SPECS).sort()).toEqual(
      Object.keys(HOST_PROTOCOL_CONTRACTS.projects.methods).sort(),
    )
    expect(Object.keys(USAGE_PRELOAD_METHOD_SPECS).sort()).toEqual(
      Object.keys(HOST_PROTOCOL_CONTRACTS.usage.methods).sort(),
    )
    expect(Object.keys(MODELS_CONFIG_PRELOAD_METHOD_SPECS).sort()).toEqual(
      Object.keys(HOST_PROTOCOL_CONTRACTS.models.methods).sort(),
    )
    expect(Object.keys(ARTIFACTS_PRELOAD_METHOD_SPECS).sort()).toEqual(
      Object.keys(HOST_PROTOCOL_CONTRACTS.artifacts.methods).sort(),
    )
    expect(Object.keys(OPEN_ARTIFACTS_PRELOAD_METHOD_SPECS).sort()).toEqual(
      Object.keys(HOST_PROTOCOL_CONTRACTS.openArtifacts.methods).sort(),
    )
    expect(Object.keys(INTEGRATIONS_PRELOAD_METHOD_SPECS).sort()).toEqual(
      Object.keys(HOST_PROTOCOL_CONTRACTS.integrations.methods).sort(),
    )
    expect(Object.keys(UI_PRELOAD_METHOD_SPECS).sort()).toEqual([
      'dispatch',
      'dispose',
      'disposeScope',
      'render',
    ])

    const sentUsage: Array<Record<string, unknown>> = []
    const usageProxy = createContractMethodProxy<
      {
        getStats(params?: { period?: string }): Promise<unknown>
        getPreferences(): Promise<unknown>
        setIncludedEngines(
          includedEngines: Record<string, boolean>,
        ): Promise<unknown>
      },
      { method: string }
    >(
      async (req) => {
        sentUsage.push(req as Record<string, unknown>)
        return undefined
      },
      {
        getStats: USAGE_PRELOAD_METHOD_SPECS.getStats,
        getPreferences: USAGE_PRELOAD_METHOD_SPECS.getPreferences,
        setIncludedEngines: USAGE_PRELOAD_METHOD_SPECS.setIncludedEngines,
      },
    )

    await usageProxy.getStats({ period: 'week' })
    await usageProxy.getStats()
    await usageProxy.getPreferences()
    await usageProxy.setIncludedEngines({ claude: true })
    expect(sentUsage).toEqual([
      { method: 'getStats', period: 'week' },
      { method: 'getStats' },
      { method: 'getPreferences' },
      { method: 'setIncludedEngines', includedEngines: { claude: true } },
    ])
  })
})

describe('Contract-driven multi-host Herdr, Workspace, and Projects routing security boundaries', () => {
  test('auto-routes by-terminal methods (including restartTerminal, label, applyModelChange, executeRewind), rewrites responses idempotently, and fails closed on local-only or invalid bridge targets', async () => {
    const { registry, calls, emitHostEvent } = createStubRegistry([
      {
        id: 'macb',
        name: 'Mac Studio B',
        handler: (scope, payload) => {
          if (scope === 'workspace') return { isRepo: true, branch: 'main' }
          switch (payload.method) {
            case 'restartTerminal':
              return {
                ok: true,
                terminal: { address: 't-restarted', parent: 't-parent' },
              }
            case 'label':
              return { address: 't1', parent: null, labels: payload.labels }
            case 'applyModelChange':
              return { ok: true, applied: true, state: { terminal: 't1' } }
            case 'executeRewind':
              return {
                ok: true,
                mode: 'conversation',
                terminal: { address: 't-new', parent: null },
                replacedTerminal: 't1',
              }
            case 'getSkillSuggestions':
              return {
                terminal: 't1',
                sessionKey: 'claude:s1',
                silenced: false,
                quietUntilMs: 0,
                suggestions: [{ id: 's1', terminal: 't1' }],
              }
            case 'acceptSkillSuggestion':
              return {
                ok: true,
                suggestion: {
                  id: payload.id,
                  terminal: 't1',
                  status: 'accepted',
                },
              }
            default:
              return { ok: true }
          }
        },
      },
    ])

    const proxyErrors: string[] = []
    const proxy = createRemoteHerdrProxy({
      registry,
      onError: (ctx) => proxyErrors.push(ctx),
    })
    activeProxies.push(proxy)
    const localCalls: unknown[] = []
    const dispatchLocal = async (req: unknown) => {
      localCalls.push(req)
      return { local: true }
    }

    // 1. Automatic by-terminal forwarding + response rewriting (`restartTerminal`, `label`, `applyModelChange`, `executeRewind`).
    const restarted = (await proxy.interceptHerdrRequest(
      dummySender,
      { method: 'restartTerminal', terminal: 'bridge:macb:t1' },
      dispatchLocal,
    )) as { ok: true; terminal: { address: string; parent: string } }
    expect(restarted.terminal.address).toBe('bridge:macb:t-restarted')
    expect(restarted.terminal.parent).toBe('bridge:macb:t-parent')
    expect(calls[0]).toEqual({
      hostId: 'macb',
      scope: 'herdr',
      payload: { method: 'restartTerminal', terminal: 't1' },
    })

    const labeled = (await proxy.interceptHerdrRequest(
      dummySender,
      {
        method: 'label',
        terminal: 'bridge:macb:t1',
        labels: { 'vela.title': 'Hi' },
      },
      dispatchLocal,
    )) as { address: string }
    expect(labeled.address).toBe('bridge:macb:t1')

    const modelChanged = (await proxy.interceptHerdrRequest(
      dummySender,
      {
        method: 'applyModelChange',
        input: { terminal: 'bridge:macb:t1', binding: 'b1', change: {} },
      },
      dispatchLocal,
    )) as { state: { terminal: string } }
    expect(modelChanged.state.terminal).toBe('bridge:macb:t1')
    expect(calls[2]?.payload).toEqual({
      method: 'applyModelChange',
      input: { terminal: 't1', binding: 'b1', change: {} },
    })

    const rewound = (await proxy.interceptHerdrRequest(
      dummySender,
      {
        method: 'executeRewind',
        input: {
          terminal: 'bridge:macb:t1',
          messageId: 'm1',
          mode: 'conversation',
        },
      },
      dispatchLocal,
    )) as { terminal: { address: string }; replacedTerminal: string }
    expect(rewound.terminal.address).toBe('bridge:macb:t-new')
    expect(rewound.replacedTerminal).toBe('bridge:macb:t1')

    // Idempotent rewrite never double-prefixes.
    expect(
      applyHerdrResponseRewrite(
        'terminal-field',
        { terminal: 'bridge:macb:t1' },
        'macb',
      ),
    ).toEqual({ terminal: 'bridge:macb:t1' })

    const skillSnap = (await proxy.interceptHerdrRequest(
      dummySender,
      { method: 'getSkillSuggestions', terminal: 'bridge:macb:t1' },
      dispatchLocal,
    )) as { terminal: string; suggestions: Array<{ terminal: string }> }
    expect(skillSnap.terminal).toBe('bridge:macb:t1')
    expect(skillSnap.suggestions[0]?.terminal).toBe('bridge:macb:t1')

    const skillAccepted = (await proxy.interceptHerdrRequest(
      dummySender,
      {
        method: 'acceptSkillSuggestion',
        terminal: 'bridge:macb:t1',
        id: 's1',
      },
      dispatchLocal,
    )) as { suggestion: { terminal: string } }
    expect(skillAccepted.suggestion.terminal).toBe('bridge:macb:t1')

    // Malformed remote skillSuggestion push frames are dropped cleanly via onError; valid frames prefix both terminals.
    const receivedSkillUpdates: unknown[] = []
    proxy.subscribeSkillSuggestion((u) => receivedSkillUpdates.push(u))
    emitHostEvent('macb', 'skillSuggestion', {
      terminal: '',
      suggestion: { terminal: 't1' },
    })
    emitHostEvent('macb', 'skillSuggestion', {
      terminal: 't1',
      suggestion: null,
    })
    emitHostEvent('macb', 'skillSuggestion', {
      terminal: 't1',
      suggestion: { id: 's1', terminal: 't1' },
    })
    expect(proxyErrors).toEqual([
      'herdr-proxy:skillSuggestion',
      'herdr-proxy:skillSuggestion',
    ])
    expect(receivedSkillUpdates).toEqual([
      {
        terminal: 'bridge:macb:t1',
        suggestion: { id: 's1', terminal: 'bridge:macb:t1' },
      },
    ])

    expect(localCalls).toHaveLength(0)

    // 2. local-only methods fail closed on remote bridge targets (`openInHerdr`) or stay strictly local (`machineAdd`).
    for (const addr of ['bridge:macb:t1', 'bridge:ghost:t1']) {
      await expect(
        proxy.interceptHerdrRequest(
          dummySender,
          { method: 'openInHerdr', terminal: addr },
          dispatchLocal,
        ),
      ).rejects.toThrow(/remote host bridge terminal/i)
    }

    const callsBeforeLocal = calls.length
    await proxy.interceptHerdrRequest(
      dummySender,
      {
        method: 'machineAdd',
        input: { name: 'box', target: 'user@100.64.0.2' },
      },
      dispatchLocal,
    )
    expect(calls.length).toBe(callsBeforeLocal)
    expect(localCalls).toHaveLength(1)

    // 3. Unregistered, malformed, or nested `bridge:*` targets fail closed and NEVER leak into local dispatch.
    localCalls.length = 0
    for (const badAddr of [
      'bridge:ghost:t1',
      'bridge:local:t1',
      'bridge:BAD HOST:t1',
      'bridge:macb:bridge:macb:t1',
    ]) {
      await expect(
        proxy.interceptHerdrRequest(
          dummySender,
          { method: 'get', terminal: badAddr },
          dispatchLocal,
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })

      await expect(
        proxy.interceptWorkspaceRequest(
          { method: 'gitStatus', target: { kind: 'herdr', address: badAddr } },
          dispatchLocal,
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
    }
    expect(localCalls).toHaveLength(0)

    // 4. `setDraftTerminals` drops unregistered/nested `bridge:*` instead of leaking into local dispatch.
    await proxy.interceptHerdrRequest(
      dummySender,
      {
        method: 'setDraftTerminals',
        terminals: [
          't-local',
          'bridge:ghost:t9',
          'bridge:macb:bridge:macb:t2',
          'bridge:macb:t1',
        ],
      },
      dispatchLocal,
    )
    expect(localCalls).toEqual([
      { method: 'setDraftTerminals', terminals: ['t-local'] },
    ])
  })

  test('routes Projects by composite @<hostId>/<slug> and hostId, rewrites responses, and fails closed on local-only or invalid/conflicting keys', async () => {
    const { registry, calls } = createStubRegistry([
      {
        id: 'macb',
        name: 'Mac Studio B',
        handler: (_scope, payload) => {
          switch (payload.method) {
            case 'info':
              return {
                project: {
                  slug: payload.projectSlug,
                  mainTerminalAddress: 't-main',
                },
                threads: [{ id: 'th-1', terminalAddress: 't-worker' }],
              }
            case 'listMessages':
              return {
                projectSlug: payload.projectSlug,
                target: payload.target,
                messages: [{ id: 'm1', content: 'from remote' }],
                hasMore: false,
              }
            case 'adoptTerminal':
              return {
                project: {
                  slug: payload.projectSlug,
                  mainTerminalAddress: 't-main',
                },
                thread: {
                  id: 'th-2',
                  terminalAddress: payload.terminalAddress,
                },
              }
            case 'routines':
              return {
                routines: [{ id: 'rtn-1', name: 'Nightly' }],
                recentRuns: [
                  { id: 'run-1', terminalAddress: 't-routine-run' },
                  { id: 'run-2', terminalAddress: 'bridge:macb:t-already' },
                ],
              }
            case 'message':
              if (payload.action === 'resolveApproval') {
                return {
                  approval: { id: 'apr-1', status: 'approved' },
                  delivery: {
                    id: 'dlv-1',
                    targetMainTerminalAddress: 't-p2p-target',
                  },
                }
              }
              return { ok: true, forwarded: payload }
            default:
              return { ok: true }
          }
        },
      },
    ])

    const localCalls: unknown[] = []
    const router = createHostAwareProjectsRouter({
      registry,
      dispatchLocalRequest: async (req) => {
        localCalls.push(req)
        return { local: true }
      },
      isMainWindowFocused: () => true,
    })
    activeRouters.push(router)

    // 1. Composite `@<hostId>/<slug>` routing on `by-project-key` methods strips prefix and rewrites response.
    const infoRes = (await router.dispatchRequest({
      method: 'info',
      projectSlug: '@macb/demo',
    })) as {
      project: { hostId: string; hostName: string; mainTerminalAddress: string }
      threads: Array<{ terminalAddress: string }>
    }
    expect(calls[0]?.payload).toEqual({ method: 'info', projectSlug: 'demo' })
    expect(infoRes.project.hostId).toBe('macb')
    expect(infoRes.project.hostName).toBe('Mac Studio B')
    expect(infoRes.project.mainTerminalAddress).toBe('bridge:macb:t-main')
    expect(infoRes.threads[0]?.terminalAddress).toBe('bridge:macb:t-worker')

    const msgsRes = (await router.dispatchRequest({
      method: 'listMessages',
      projectSlug: '@macb/demo',
      target: 'channel',
    })) as { projectSlug: string; messages: Array<{ content: string }> }
    expect(calls[1]?.payload).toEqual({
      method: 'listMessages',
      projectSlug: 'demo',
      target: 'channel',
    })
    expect(msgsRes.messages[0]?.content).toBe('from remote')

    // 2. Custom `adoptTerminal` and `setPresenceView` accept composite `@<hostId>/<slug>`.
    const adopted = (await router.dispatchRequest({
      method: 'adoptTerminal',
      projectSlug: '@macb/demo',
      terminalAddress: 'bridge:macb:t-adopted',
    })) as { thread: { terminalAddress: string } }
    expect(calls[2]?.payload).toEqual({
      method: 'adoptTerminal',
      projectSlug: 'demo',
      terminalAddress: 't-adopted',
    })
    expect(adopted.thread.terminalAddress).toBe('bridge:macb:t-adopted')

    await router.dispatchRequest({
      method: 'setPresenceView',
      projectSlug: '@macb/demo',
      view: 'channel',
    })
    expect(router.isFocusedViewingRemoteChannel('macb', 'demo')).toBe(true)

    // 2b. Nested remote terminal addresses in `routines` (`recentRuns`) and `message` (`resolveApproval.delivery`) are rewritten cleanly.
    const routinesRes = (await router.dispatchRequest({
      method: 'routines',
      action: 'list',
      projectSlug: '@macb/demo',
      includeRecentRuns: true,
    })) as { recentRuns: Array<{ id: string; terminalAddress: string }> }
    expect(routinesRes.recentRuns).toEqual([
      { id: 'run-1', terminalAddress: 'bridge:macb:t-routine-run' },
      { id: 'run-2', terminalAddress: 'bridge:macb:t-already' },
    ])

    const resolvedApproval = (await router.dispatchRequest({
      method: 'message',
      hostId: 'macb',
      action: 'resolveApproval',
      approvalId: 'apr-1',
      decision: 'allow_once',
    })) as { delivery: { targetMainTerminalAddress: string } }
    expect(resolvedApproval.delivery.targetMainTerminalAddress).toBe(
      'bridge:macb:t-p2p-target',
    )

    // Explicit `hostId` with plain slugs remains allowed for same-host P2P.
    const explicitHostP2p = (await router.dispatchRequest({
      method: 'message',
      hostId: 'macb',
      action: 'notify',
      fromProjectSlug: 'alpha',
      toProjectSlug: 'beta',
      body: 'same remote host',
    })) as { forwarded: Record<string, unknown> }
    expect(explicitHostP2p.forwarded).toMatchObject({
      method: 'message',
      action: 'notify',
      fromProjectSlug: 'alpha',
      toProjectSlug: 'beta',
    })

    // 3. Fail-closed: local-only `deleteProject` via composite key or hostId, invalid keys, host mismatch, cross-host P2P (including mixed local + remote), unknown remote method.
    await expect(
      router.dispatchRequest({
        method: 'deleteProject',
        projectSlug: '@macb/demo',
      }),
    ).rejects.toMatchObject({ code: 'unauthorized' })

    const callsBeforeBad = calls.length
    for (const badReq of [
      { method: 'info', projectSlug: '@local/demo' },
      { method: 'info', projectSlug: '@BAD HOST/demo' },
      { method: 'info', projectSlug: '@macb/' },
      { method: 'info', projectSlug: '@macb/a/b' },
      { method: 'info', projectSlug: '@ghost/demo' },
      { method: 'info', hostId: 'local', projectSlug: '@macb/demo' },
      { method: 'info', hostId: 'other', projectSlug: '@macb/demo' },
      {
        method: 'message',
        action: 'notify',
        fromProjectSlug: '@macb/a',
        toProjectSlug: '@other/b',
        body: 'hi',
      },
      {
        method: 'message',
        action: 'notify',
        fromProjectSlug: 'alpha',
        toProjectSlug: '@macb/beta',
        body: 'mixed local-to-remote',
      },
      {
        method: 'message',
        action: 'notify',
        fromProjectSlug: '@macb/alpha',
        toProjectSlug: 'beta',
        body: 'mixed remote-to-local',
      },
      {
        method: 'message',
        action: 'ask',
        fromProjectSlug: 'alpha',
        toProjectSlug: '@macb/beta',
        body: 'mixed ask',
      },
      {
        method: 'message',
        action: 'revokeGrant',
        projectSlugA: 'alpha',
        projectSlugB: '@macb/beta',
      },
      { method: 'nonExistentMethod', hostId: 'macb' },
    ]) {
      await expect(router.dispatchRequest(badReq)).rejects.toMatchObject({
        code: 'invalid_request',
      })
    }
    expect(calls.length).toBe(callsBeforeBad)
    expect(localCalls).toHaveLength(0)
  })
})
