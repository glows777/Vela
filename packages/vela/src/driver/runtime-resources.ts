import { homedir } from 'node:os'
import { join } from 'node:path'
import type { VelaDatabase } from '../db/index.ts'
import { canonicalLocalPath, savedTrust } from '../db/trust.ts'
import { resolveProviderTools } from '../providers/index.ts'
import {
  type ResolvedModel,
  reasoningOption,
  type ThinkingLevel,
} from '../providers/models/index.ts'
import type { SessionGroupScope } from '../runtime/group-scope.ts'
import type {
  MemoryDirs,
  MemoryRegistry,
  MemoryScope,
  MemoryStore,
} from '../runtime/memory/index.ts'
import { resolveMemoryDirs } from '../runtime/memory/index.ts'
import { isReleaseProject } from '../shared/environment.ts'
import { resolveHostSkillDirs } from './config/paths.ts'
import { loadProjectSettings } from './config/project-settings.ts'
import { readLocalSystemFile } from './config/runtime-resources.ts'
import type { ExecutionEnv, ExecutionLocation } from './execution/types.ts'
import type { ExtensionRunner } from './extensions/runner.ts'
import {
  serperSearchTool,
  tavilySearchTool,
  webFetchTool,
} from './extensions/web/tools.ts'
import type { DreamScope } from './memory/dream.ts'
import {
  type ContextFile,
  loadAgentContextFile,
} from './prompt/context-files.ts'
import { loadEnvironmentContextFiles } from './prompt/environment-context-files.ts'
import { loadEnvironmentTemplates } from './prompt/environment-templates.ts'
import { loadPromptTemplates, type PromptTemplate } from './prompt/templates.ts'
import type { RuntimeSessionOverride } from './runtime-types.ts'
import { sessionSystemFile } from './session/resources.ts'
import { loadEnvironmentSkills } from './skills/environment-skills.ts'
import { type SkillDefinition, SkillLoader } from './skills/loader.ts'
import type { ToolDefinition, ToolRegistry } from './tools/registry.ts'

const EMPTY_MEMORY_MESSAGE =
  '[memory] No memories stored yet. Use the memory tool to save important information.'

export interface TrustedRuntimeResources {
  trusted: boolean
  systemPrompt?: string
  appendSystemPrompt?: string
  contextFiles: ContextFile[]
  skills: SkillDefinition[]
  promptTemplates: PromptTemplate[]
}

export async function sessionTrustOverride(
  location: ExecutionLocation,
  override?: RuntimeSessionOverride,
  host?: (
    location: ExecutionLocation,
  ) => boolean | undefined | Promise<boolean | undefined>,
) {
  if (
    override?.approve === false ||
    (override?.approve === true &&
      (!override.approveLocation ||
        (location.environment === 'local' &&
          canonicalLocalPath(location.cwd) ===
            canonicalLocalPath(override.approveLocation))))
  )
    return override.approve
  return host?.(location)
}

/**
 * Resolves whether a Runtime session's workspace is trusted (`trusted_paths`) and loads
 * workspace `AGENTS.md`, skills, and prompt templates only when trusted.
 */
export async function loadTrustedRuntimeResources(options: {
  db: VelaDatabase
  agentDir: string
  location: ExecutionLocation
  resolveEnv: () => Promise<ExecutionEnv>
  signal: AbortSignal
  systemPrompt?: string
  appendSystemPrompt?: string
  hostContextFiles?: readonly ContextFile[]
  hostSkills?: readonly SkillDefinition[]
  homeDir?: string
  hostSkillDirs?: readonly string[]
  hostPromptTemplates?: readonly PromptTemplate[]
  hostEnv?: Record<string, string | undefined>
  trustOverride?: boolean
  loadUntrustedContextFiles?: boolean
}): Promise<TrustedRuntimeResources> {
  const homeDir = options.homeDir ?? homedir()
  const contextFiles: ContextFile[] = []
  const skillsByName = new Map<string, SkillDefinition>()
  const templatesByName = new Map<string, PromptTemplate>()

  if (options.hostContextFiles !== undefined) {
    contextFiles.push(...options.hostContextFiles)
  } else {
    const userContext = loadAgentContextFile(options.agentDir)
    if (userContext) contextFiles.push(userContext)
  }
  const promptDir = join(options.agentDir, 'prompts')
  const userTemplates =
    options.hostPromptTemplates ?? loadPromptTemplates([promptDir]).templates
  for (const tpl of userTemplates) {
    templatesByName.set(tpl.name, tpl)
  }

  let env: ExecutionEnv | undefined
  const targetCwd = options.location.cwd
  const trusted =
    options.trustOverride !== undefined
      ? options.trustOverride
      : savedTrust(options.db, options.location, options.agentDir) === true

  for (const skill of options.hostSkills ??
    new SkillLoader(
      options.hostSkillDirs ?? resolveHostSkillDirs(options.agentDir, homeDir),
      homeDir,
    ).load())
    skillsByName.set(skill.name, skill)

  const appendUniqueContextFiles = (loaded: readonly ContextFile[]) => {
    const seenPaths = new Set(contextFiles.map((f) => f.path))
    for (const file of loaded) {
      if (!seenPaths.has(file.path)) {
        seenPaths.add(file.path)
        contextFiles.push(file)
      }
    }
  }
  const buildResult = (
    isTrusted: boolean,
    systemPrompt: string | undefined,
    appendSystemPrompt: string | undefined,
  ): TrustedRuntimeResources => ({
    trusted: isTrusted,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
    contextFiles,
    skills: [...skillsByName.values()],
    promptTemplates: [...templatesByName.values()],
  })

  if (!trusted || isReleaseProject(targetCwd)) {
    if (
      options.loadUntrustedContextFiles &&
      options.hostContextFiles === undefined
    ) {
      env ??= await options.resolveEnv()
      appendUniqueContextFiles(
        await loadEnvironmentContextFiles(
          env,
          options.location.cwd,
          options.signal,
        ),
      )
    }
    return buildResult(
      false,
      options.systemPrompt ??
        readLocalSystemFile([options.agentDir], 'SYSTEM.md'),
      options.appendSystemPrompt ??
        readLocalSystemFile([options.agentDir], 'APPEND_SYSTEM.md'),
    )
  }

  env ??= await options.resolveEnv()
  const systemPrompt =
    options.systemPrompt ??
    (await sessionSystemFile(
      env,
      'SYSTEM.md',
      true,
      options.agentDir,
      options.signal,
    ))
  const appendSystemPrompt =
    options.appendSystemPrompt ??
    (await sessionSystemFile(
      env,
      'APPEND_SYSTEM.md',
      true,
      options.agentDir,
      options.signal,
    ))
  const project = await loadProjectSettings(env, {
    cwd: targetCwd,
    trusted: true,
    agentDir: options.agentDir,
    env: options.hostEnv ?? {},
    signal: options.signal,
  })
  appendUniqueContextFiles(
    await loadEnvironmentContextFiles(env, targetCwd, options.signal),
  )

  const loadedSkills = await loadEnvironmentSkills(
    env,
    targetCwd,
    options.signal,
    false,
    () => {},
    project.skillDirs,
    homeDir,
  )
  for (const skill of loadedSkills) {
    skillsByName.set(skill.name, skill)
  }

  const loadedTemplates = await loadEnvironmentTemplates(
    env,
    targetCwd,
    options.signal,
    project.promptDirs,
  )
  for (const tpl of loadedTemplates) {
    templatesByName.set(tpl.name, tpl)
  }

  return buildResult(true, systemPrompt, appendSystemPrompt)
}

function promptLayer(label: string, store: MemoryStore): string | null {
  const index = store.buildIndex(4000 - label.length - 2)
  return index ? `${label}:\n${index}` : null
}

/**
 * Resolves memory stores and dream scope for a Runtime session:
 * - Channel group sessions share `<agentDir>/channels/<channel>/<safeChatId>/memory` (+ read-only global).
 * - Non-channel hub groups share `<agentDir>/sessions/<hubSessionId>/memory` (+ read-only global).
 * - Standalone and DM sessions use global `<agentDir>/memory`.
 */
export function resolveRuntimeMemoryStores(options: {
  registry: MemoryRegistry
  agentDir: string
  groupScope: SessionGroupScope
  db: VelaDatabase
  location: ExecutionLocation
}): {
  local: MemoryStore
  global: MemoryStore
  dirs: MemoryDirs
  dreamScope: DreamScope
} {
  const { groupScope, agentDir, db, location } = options
  let memoryScope: MemoryScope = { kind: 'global' }
  let dreamScope: DreamScope = { kind: 'global' }
  if (groupScope.inGroup) {
    if (groupScope.rootBinding) {
      memoryScope = {
        kind: 'channel',
        channel: groupScope.rootBinding.channel,
        externalId: groupScope.rootBinding.externalId,
        ...(groupScope.defaults.legacyProjectId
          ? { legacyProjectId: groupScope.defaults.legacyProjectId }
          : {}),
      }
      dreamScope = {
        kind: 'channel',
        channel: groupScope.rootBinding.channel,
        externalId: groupScope.rootBinding.externalId,
      }
    } else if (groupScope.hubSessionId) {
      let legacyProjectId: string | undefined
      const legacyRow = db.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key = ?',
        `legacy_hub_project:${groupScope.hubSessionId}`,
      )
      if (legacyRow) {
        try {
          const parsed = JSON.parse(legacyRow.value_json) as unknown
          if (typeof parsed === 'string' && parsed.trim()) {
            legacyProjectId = parsed.trim()
          }
        } catch {}
      }
      memoryScope = {
        kind: 'hub',
        hubSessionId: groupScope.hubSessionId,
        ...(legacyProjectId ? { legacyProjectId } : {}),
      }
      dreamScope = { kind: 'hub', hubSessionId: groupScope.hubSessionId }
    }
  }

  const dirs = resolveMemoryDirs(agentDir, memoryScope, {
    readonly: db.readonly,
  })
  const groupWorkspace: ExecutionLocation = groupScope.defaults.cwd
    ? { environment: 'local', cwd: groupScope.defaults.cwd }
    : location
  const global = options.registry.global(
    agentDir,
    memoryScope.kind === 'global' ? location.cwd : '.',
  )
  const local =
    memoryScope.kind === 'global'
      ? global
      : options.registry.forGroup(agentDir, memoryScope, groupWorkspace, {
          readonly: db.readonly,
        })
  return { local, global, dirs, dreamScope }
}

export function formatRuntimeMemoryContent(options: {
  local: MemoryStore
  global: MemoryStore
  isGroup: boolean
  hadPreviousMemoryMessage: boolean
}): string | null {
  const index = options.isGroup
    ? [
        promptLayer('Group memory', options.local),
        promptLayer(
          'Global notes (read/search with scope: global; group writes stay in group memory)',
          options.global,
        ),
      ]
        .filter(Boolean)
        .join('\n\n')
    : options.local.buildIndex()

  if (index) return index
  return options.hadPreviousMemoryMessage ? EMPTY_MEMORY_MESSAGE : null
}

/** Bind hosted-only capabilities (e.g. keyless web search) before building the session prompt. */
export async function bindHostedTools(
  registry: ToolRegistry,
  runner: ExtensionRunner,
  model: ResolvedModel | undefined,
  thinking: ThinkingLevel,
): Promise<void> {
  const candidates = registry
    .getAllTools()
    .filter(
      (tool) =>
        tool.hostedOnly &&
        !runner.hasHandlers('tool_call', tool.name, { scopedOnly: true }),
    )
  const hosted =
    model && candidates.length
      ? await resolveProviderTools(model.model, candidates, {
          reasoning: reasoningOption(thinking, model.info),
        })
      : undefined
  registry.setHostedTools(Object.keys(hosted?.sdkTools ?? {}))
}

/** Creates `web_fetch` and `web_search` tools for Runtime sessions. */
export function createRuntimeWebTools(options: {
  webConfig?: Record<string, unknown>
  hostEnv?: Record<string, string | undefined>
  offline?: boolean
}): ToolDefinition[] {
  if (options.offline) return []
  const tavilyKey =
    (typeof options.webConfig?.tavilyKey === 'string' &&
      options.webConfig.tavilyKey) ||
    options.hostEnv?.TAVILY_API_KEY
  const serperKey =
    (typeof options.webConfig?.serperKey === 'string' &&
      options.webConfig.serperKey) ||
    options.hostEnv?.SERPER_API_KEY

  const fetchTool: ToolDefinition = {
    ...webFetchTool,
    name: 'web_fetch',
  }
  const searchTool: ToolDefinition = tavilyKey
    ? { ...tavilySearchTool(tavilyKey), name: 'web_search' }
    : serperKey
      ? { ...serperSearchTool(serperKey), name: 'web_search' }
      : {
          ...tavilySearchTool(''),
          name: 'web_search',
          hostedOnly: true as const,
        }
  return [fetchTool, searchTool]
}
