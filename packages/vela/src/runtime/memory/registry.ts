import { cpSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import type { ExecutionLocation } from '../../shared/execution.ts'
import type { VelaLogger } from '../../shared/logger.ts'
import { assertSafePathSegment } from '../driver.ts'
import { safeChatDirSegment } from '../group-scope.ts'
import { MemoryStore } from './store.ts'

export type MemoryScope =
  | {
      kind: 'channel'
      channel: string
      externalId: string
      legacyProjectId?: string
    }
  | { kind: 'hub'; hubSessionId: string; legacyProjectId?: string }
  | { kind: 'global' }

export interface MemoryDirs {
  localDir: string
  globalDir: string
  isGroup: boolean
}

function resolveMigratedMemoryDir(
  agentDir: string,
  canonicalDir: string,
  legacyProjectId?: string,
  readonly = false,
): string {
  if (legacyProjectId && !existsSync(canonicalDir)) {
    assertSafePathSegment(legacyProjectId, 'legacyProjectId')
    const legacyDir = join(agentDir, 'projects', legacyProjectId, 'memory')
    if (existsSync(legacyDir)) {
      if (readonly) return legacyDir
      try {
        mkdirSync(dirname(canonicalDir), { recursive: true })
        renameSync(legacyDir, canonicalDir)
        return canonicalDir
      } catch {
        try {
          cpSync(legacyDir, canonicalDir, { recursive: true })
          return canonicalDir
        } catch {
          return legacyDir
        }
      }
    }
  }
  return canonicalDir
}

/**
 * Resolves memory store directories for a Runtime session:
 * - Channel group sessions store notes at `<agentDir>/channels/<channel>/<safeChatId>/memory`
 *   (seamlessly migrating or falling back from `<agentDir>/projects/<legacyProjectId>/memory` if present)
 *   plus read-only global `<agentDir>/memory`.
 * - Non-channel hub groups store notes at `<agentDir>/sessions/<hubSessionId>/memory`
 *   (similarly migrating or falling back from `<agentDir>/projects/<legacyProjectId>/memory` if present)
 *   plus read-only global `<agentDir>/memory`.
 * - Standalone/DM sessions store notes directly in `<agentDir>/memory`.
 */
export function resolveMemoryDirs(
  agentDir: string,
  scope?: MemoryScope | null,
  options?: { readonly?: boolean },
): MemoryDirs {
  const globalDir = join(agentDir, 'memory')
  if (!scope || scope.kind === 'global') {
    return {
      localDir: globalDir,
      globalDir,
      isGroup: false,
    }
  }
  if (scope.kind === 'channel') {
    assertSafePathSegment(scope.channel, 'channel')
    const safeChatId = safeChatDirSegment(scope.externalId)
    const canonicalDir = join(
      agentDir,
      'channels',
      scope.channel,
      safeChatId,
      'memory',
    )
    return {
      localDir: resolveMigratedMemoryDir(
        agentDir,
        canonicalDir,
        scope.legacyProjectId,
        options?.readonly === true,
      ),
      globalDir,
      isGroup: true,
    }
  }
  assertSafePathSegment(scope.hubSessionId, 'hubSessionId')
  const canonicalDir = join(agentDir, 'sessions', scope.hubSessionId, 'memory')
  return {
    localDir: resolveMigratedMemoryDir(
      agentDir,
      canonicalDir,
      scope.legacyProjectId,
      options?.readonly === true,
    ),
    globalDir,
    isGroup: true,
  }
}

/**
 * Process-local singleton cache of `MemoryStore` instances keyed by canonicalized memory directory path.
 * Ensures all sessions sharing a group or global memory directory reuse the same `MemoryStore`.
 */
export class MemoryRegistry {
  private readonly stores = new Map<string, MemoryStore>()

  constructor(private readonly logger?: VelaLogger) {}

  get(memoryDir: string, workspaceDir = '.'): MemoryStore {
    const normalizedDir = resolve(memoryDir)
    const normalizedWorkspace =
      workspaceDir === '.' ? '.' : resolve(workspaceDir)
    const key = JSON.stringify([normalizedDir, normalizedWorkspace])
    let store = this.stores.get(key)
    if (!store) {
      store = new MemoryStore(normalizedDir, this.logger, normalizedWorkspace)
      this.stores.set(key, store)
    }
    return store
  }

  /** Shared store for a channel group or hub session group. */
  forGroup(
    agentDir: string,
    scope: Exclude<MemoryScope, { kind: 'global' }>,
    workspace?: ExecutionLocation,
    options?: { readonly?: boolean },
  ): MemoryStore {
    const dir = resolveMemoryDirs(agentDir, scope, options).localDir
    const key = JSON.stringify([dir, workspace?.environment, workspace?.cwd])
    let store = this.stores.get(key)
    if (!store) {
      const local = workspace?.environment === 'local'
      const anchor =
        workspace &&
        ((candidate: string) =>
          (local ? resolve : posix.resolve)(workspace.cwd, candidate))
      store = new MemoryStore(
        dir,
        this.logger,
        local ? workspace.cwd : agentDir,
        anchor,
      )
      this.stores.set(key, store)
    }
    return store
  }

  global(agentDir: string, workspaceDir = '.'): MemoryStore {
    return this.get(resolveMemoryDirs(agentDir, null).globalDir, workspaceDir)
  }

  forSession(
    agentDir: string,
    scope?: MemoryScope | null,
    workspaceDir = '.',
    options?: { readonly?: boolean },
  ): { local: MemoryStore; global: MemoryStore; isGroup: boolean } {
    const dirs = resolveMemoryDirs(agentDir, scope, options)
    const global = this.get(dirs.globalDir, dirs.isGroup ? '.' : workspaceDir)
    const local = dirs.isGroup ? this.get(dirs.localDir, workspaceDir) : global
    return { local, global, isGroup: dirs.isGroup }
  }
}
