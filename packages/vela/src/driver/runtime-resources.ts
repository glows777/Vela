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
import type {
  MemoryDirs,
  MemoryRegistry,
  MemoryStore,
} from '../runtime/memory/index.ts'
import { resolveMemoryDirs } from '../runtime/memory/index.ts'
import { projectWorkspace } from '../runtime/project-workspace.ts'
import type { MaterializedSkillLocation } from '../runtime/skill-materializer.ts'
import { checkoutAdmin } from '../runtime/worktrees/identity.ts'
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
import type { ModelMessage } from './messages.ts'
import {
  type ContextFile,
  loadAgentContextFile,
} from './prompt/context-files.ts'
import { loadEnvironmentContextFiles } from './prompt/environment-context-files.ts'
import { loadEnvironmentTemplates } from './prompt/environment-templates.ts'
import {
  loadOwnerPromptTemplates,
  loadPromptTemplates,
  type PromptTemplate,
} from './prompt/templates.ts'
import type { RuntimeSessionOverride } from './runtime-types.ts'
import type { SessionStore } from './session/index.ts'
import { messageText } from './session/message-queue.ts'
import { canonicalEnvironmentPath } from './session/project-config.ts'
import { sessionSystemFile } from './session/resources.ts'
import {
  type InventoryEnv,
  workspaceDiscovery,
} from './session/workspace-discovery.ts'
import { parseSkill } from './skills/definition.ts'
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

export async function sessionTrust(
  db: VelaDatabase,
  sessionId: string,
  location: ExecutionLocation,
  scope: string,
  resolveEnv: () => Promise<ExecutionEnv>,
) {
  const direct = savedTrust(db, location, scope)
  const row = db.get<{
    repo_root: string
    path: string
    environment: string
    status: string
  }>(
    `SELECT w.repo_root,w.path,w.environment,w.status FROM sessions s JOIN worktrees w ON w.id=s.worktree_id WHERE s.id=? AND w.project_id IS s.project_id`,
    sessionId,
  )
  if (!row) return { saved: direct, managed: false }
  if (
    direct === false ||
    row.environment !== location.environment ||
    row.path !== location.cwd ||
    row.status !== 'active'
  )
    return { saved: false, managed: true }
  const inherited = savedTrust(
    db,
    { environment: row.environment, cwd: row.repo_root },
    scope,
  )
  if (inherited === false || !(direct || inherited))
    return { saved: false, managed: true }
  await checkoutAdmin(
    await resolveEnv(),
    row.environment,
    row.repo_root,
    row.path,
  )
  return { saved: true, managed: true }
}

/**
 * Resolves whether a Runtime session's workspace is trusted (`trusted_paths`) and loads
 * workspace `AGENTS.md`, skills, and prompt templates only when trusted.
 */
export async function loadTrustedRuntimeResources(options: {
  db: VelaDatabase
  agentDir: string
  trustDataDir?: string
  location: ExecutionLocation
  resolveEnv: () => Promise<ExecutionEnv>
  signal: AbortSignal
  systemPrompt?: string
  appendSystemPrompt?: string
  hostContextFiles?: readonly ContextFile[]
  hostSkills?: readonly SkillDefinition[]
  homeDir?: string
  hostSkillDirs?: readonly string[]
  skillAllowlist?: readonly string[]
  materializeSkills?: () => Promise<readonly MaterializedSkillLocation[]>
  hostPromptTemplates?: readonly PromptTemplate[]
  promptAllowlist?: readonly string[]
  hostEnv?: Record<string, string | undefined>
  trustOverride?: boolean
  loadUntrustedContextFiles?: boolean
}): Promise<TrustedRuntimeResources> {
  const isLocal = options.location.environment === 'local'
  const homeDir = options.homeDir ?? homedir()
  const trustScopeDir = options.trustDataDir ?? options.agentDir
  const contextFiles: ContextFile[] = []
  const skillsByName = new Map<string, SkillDefinition>()
  const allowed = options.skillAllowlist && new Set(options.skillAllowlist)
  const templatesByName = new Map<string, PromptTemplate>()

  if (options.hostContextFiles !== undefined) {
    contextFiles.push(...options.hostContextFiles)
  } else if (isLocal) {
    const userContext = loadAgentContextFile(options.agentDir)
    if (userContext) contextFiles.push(userContext)
  }
  const promptDir = join(options.agentDir, 'prompts')
  const userTemplates =
    options.hostPromptTemplates ??
    (isLocal
      ? loadPromptTemplates([promptDir]).templates
      : loadOwnerPromptTemplates(promptDir, options.promptAllowlist ?? []))
  for (const tpl of userTemplates) {
    templatesByName.set(tpl.name, tpl)
  }

  let env: ExecutionEnv | undefined
  let targetCwd = options.location.cwd
  let trusted: boolean
  if (options.trustOverride !== undefined) {
    trusted = options.trustOverride
  } else if (isLocal) {
    trusted = savedTrust(options.db, options.location, trustScopeDir) === true
  } else {
    env = await options.resolveEnv()
    targetCwd = await canonicalEnvironmentPath(
      env,
      options.location.cwd,
      options.signal,
    )
    trusted =
      savedTrust(
        options.db,
        { environment: options.location.environment, cwd: targetCwd },
        trustScopeDir,
      ) === true
  }

  if (isLocal) {
    for (const skill of options.hostSkills ??
      new SkillLoader(
        options.hostSkillDirs ??
          resolveHostSkillDirs(options.agentDir, homeDir),
      ).load())
      skillsByName.set(skill.name, skill)
  } else if (allowed?.size && options.materializeSkills) {
    env ??= await options.resolveEnv()
    for (const location of await options.materializeSkills()) {
      if (!allowed.has(location.name)) continue
      const content = await env.readTextFile(location.filePath, options.signal)
      if (!content.ok) throw content.error
      const skill = parseSkill(location.filePath, content.value, () => {})
      if (skill?.name !== location.name)
        throw Error(`Invalid SKILL.md for ${location.name}`)
      skillsByName.set(skill.name, { ...skill, ...location })
    }
  }

  if (!trusted || (isLocal && isReleaseProject(targetCwd))) {
    if (
      options.loadUntrustedContextFiles &&
      options.hostContextFiles === undefined &&
      isLocal
    ) {
      env ??= await options.resolveEnv()
      const loadedContext = await loadEnvironmentContextFiles(
        env,
        options.location.cwd,
        options.signal,
      )
      const seenPaths = new Set(contextFiles.map((f) => f.path))
      for (const file of loadedContext) {
        if (!seenPaths.has(file.path)) {
          seenPaths.add(file.path)
          contextFiles.push(file)
        }
      }
    }
    const systemPrompt =
      options.systemPrompt ??
      readLocalSystemFile([options.agentDir], 'SYSTEM.md')
    const appendSystemPrompt =
      options.appendSystemPrompt ??
      readLocalSystemFile([options.agentDir], 'APPEND_SYSTEM.md')
    return {
      trusted: false,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
      contextFiles,
      skills: [...skillsByName.values()],
      promptTemplates: [...templatesByName.values()],
    }
  }

  env ??= await options.resolveEnv()
  if (!isLocal && targetCwd === options.location.cwd) {
    targetCwd = await canonicalEnvironmentPath(
      env,
      options.location.cwd,
      options.signal,
    )
  }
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
    env: isLocal ? (options.hostEnv ?? {}) : {},
    signal: options.signal,
  })
  const batch = !isLocal ? (env as InventoryEnv)[workspaceDiscovery] : undefined
  const discovered = batch
    ? await batch(true, options.signal, project.skillDirs, project.promptDirs)
    : undefined
  const loadedContext = discovered
    ? discovered.contextFiles
    : await loadEnvironmentContextFiles(env, targetCwd, options.signal)
  const seenPaths = new Set(contextFiles.map((f) => f.path))
  for (const file of loadedContext) {
    if (!seenPaths.has(file.path)) {
      seenPaths.add(file.path)
      contextFiles.push(file)
    }
  }

  const loadedSkills = discovered
    ? discovered.skills
    : await loadEnvironmentSkills(
        env,
        targetCwd,
        options.signal,
        false,
        () => {},
        project.skillDirs,
        isLocal ? homeDir : undefined,
      )
  for (const skill of loadedSkills) {
    skillsByName.set(skill.name, skill)
  }

  const loadedTemplates = discovered
    ? discovered.promptTemplates
    : await loadEnvironmentTemplates(
        env,
        targetCwd,
        options.signal,
        project.promptDirs,
      )
  for (const tpl of loadedTemplates) {
    templatesByName.set(tpl.name, tpl)
  }

  return {
    trusted: true,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
    contextFiles,
    skills: [...skillsByName.values()],
    promptTemplates: [...templatesByName.values()],
  }
}

function promptLayer(label: string, store: MemoryStore): string | null {
  const index = store.buildIndex(4000 - label.length - 2)
  return index ? `${label}:\n${index}` : null
}

/**
 * Formats the `[memory]` custom message content for a Runtime session (project-local + read-only global
 * for project sessions, or global for standalone sessions).
 */
export function resolveRuntimeMemoryStores(options: {
  registry: MemoryRegistry
  agentDir: string
  projectId: string | null
  db: VelaDatabase
  cwd: string
}): { local: MemoryStore; global: MemoryStore; dirs: MemoryDirs } {
  const dirs = resolveMemoryDirs(options.agentDir, options.projectId)
  const target = options.projectId
    ? projectWorkspace(options.db, options.projectId)
    : undefined
  const global = options.registry.global(
    options.agentDir,
    options.projectId ? '.' : options.cwd,
  )
  const local = options.projectId
    ? options.registry.forProject(options.agentDir, options.projectId, target)
    : global
  return { local, global, dirs }
}

export function formatRuntimeMemoryContent(options: {
  local: MemoryStore
  global: MemoryStore
  isProject: boolean
  hadPreviousMemoryMessage: boolean
}): string | null {
  const index = options.isProject
    ? [
        promptLayer('Project memory', options.local),
        promptLayer(
          'Global notes (read/search with scope: global; project writes stay in project memory)',
          options.global,
        ),
      ]
        .filter(Boolean)
        .join('\n\n')
    : options.local.buildIndex()

  if (index) return index
  return options.hadPreviousMemoryMessage ? EMPTY_MEMORY_MESSAGE : null
}

/** Looks up the latest active-branch `custom_message` of `customType` stored in `vela_messages`. */
export function lastActiveCustomMessageText(options: {
  db: VelaDatabase
  sessionId: string
  messages: readonly ModelMessage[]
  store: SessionStore
  customType: string
}): string | undefined {
  const activeIds = options.messages
    .map((m) => options.store.idOf(m))
    .filter((id): id is string => typeof id === 'string')
  if (activeIds.length === 0) return undefined
  const placeholders = activeIds.map(() => '?').join(', ')
  const rows = options.db.all<{ id: string; content_json: string }>(
    `SELECT id, content_json FROM vela_messages
     WHERE session_id = ? AND kind = 'custom_message' AND id IN (${placeholders})`,
    options.sessionId,
    ...activeIds,
  )
  if (rows.length === 0) return undefined
  const byId = new Map(rows.map((r) => [r.id, r.content_json]))
  for (let i = options.messages.length - 1; i >= 0; i--) {
    const id = options.store.idOf(options.messages[i]!)
    if (!id) continue
    const raw = byId.get(id)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as { customType?: string }
      if (parsed.customType === options.customType) {
        return messageText(options.messages[i]!)
      }
    } catch {
      /* ignore malformed custom_message */
    }
  }
  return undefined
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
