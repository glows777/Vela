/**
 * Decoupled bridge wiring `ProjectRuntime` repo roots and managed thread/main
 * session IDs into `HerdrArchiveService` without creating any import cycle
 * from `main/herdr/` into `main/projects/`.
 */

import {
  parseHerdrSessionLabel,
  toStaticResumeTarget,
} from '../../shared/herdr-resume.ts'
import { PROJECT_LABEL_KEY } from '../../shared/projects.ts'
import type { PastWorkspaceSeed } from '../herdr/archive-store.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import {
  collectStaticIdentityClaims,
  normalizeIdentitySessionId,
  resolveTerminalSessionIdentity,
} from '../herdr/session-identity.ts'
import type { ProjectRuntime, ProjectRuntimeEvent } from './runtime.ts'

const REFRESH_EVENT_TYPES = new Set<ProjectRuntimeEvent['type']>([
  'project_created',
  'project_updated',
  'project_deleted',
  'main_launched',
  'main_handed_off',
  'thread_launched',
  'thread_adopted',
  'reconciled',
  'thread_resolved',
  'thread_reopened',
  'thread_slept',
  'thread_woken',
])

export type ProjectsPastSessionsBridge = {
  refresh(): Promise<void>
  dispose(): void
}

/**
 * Registers `ProjectRuntime` repo roots (local + remote) and managed thread/main
 * session IDs with `herdrRuntime.archiveService` and cleans up on `dispose()`.
 */
export function attachProjectsPastSessionsBridge(
  projectRuntime: ProjectRuntime,
  herdrRuntime: HerdrRuntime,
): ProjectsPastSessionsBridge {
  let cachedWorkspaces: PastWorkspaceSeed[] = []
  let cachedManagedSessionIds = new Set<string>()
  let cachedManagedAddresses = new Set<string>()
  let refreshGen = 0
  let disposed = false

  const refresh = async (): Promise<void> => {
    if (disposed) return
    const gen = ++refreshGen
    try {
      const projects = await projectRuntime.listProjects({
        includeArchived: false,
      })
      const nextWorkspaces: PastWorkspaceSeed[] = []
      const nextSessionIds = new Set<string>()
      const nextAddresses = new Set<string>()

      for (const proj of projects) {
        for (const repo of proj.repos) {
          const cwd = repo.path.trim()
          if (!cwd) continue
          nextWorkspaces.push({
            cwd,
            machine: repo.machine,
            spaceName: repo.label?.trim() || proj.name,
          })
        }
        if (proj.mainTerminalAddress) {
          nextAddresses.add(proj.mainTerminalAddress)
        }
        for (const prev of proj.previousMainSessions ?? []) {
          if (prev.terminalAddress) nextAddresses.add(prev.terminalAddress)
        }
        const threads = await projectRuntime
          .listThreads(proj.slug)
          .catch(() => [])
        for (const thread of threads) {
          if (thread.terminalAddress) nextAddresses.add(thread.terminalAddress)
          if (thread.sessionLabel) {
            const target = toStaticResumeTarget(
              parseHerdrSessionLabel(thread.sessionLabel, thread.engine),
            )
            if (target?.sessionId) {
              nextSessionIds.add(target.sessionId)
              nextSessionIds.add(
                normalizeIdentitySessionId(target.engine, target.sessionId),
              )
            }
          }
        }
      }

      if (gen === refreshGen && !disposed) {
        const prevSig = `${cachedWorkspaces.map((w) => `${w.machine ?? ''}:${w.cwd}`).join('|')}##${[...cachedManagedSessionIds].sort().join(',')}##${[...cachedManagedAddresses].sort().join(',')}`
        const nextSig = `${nextWorkspaces.map((w) => `${w.machine ?? ''}:${w.cwd}`).join('|')}##${[...nextSessionIds].sort().join(',')}##${[...nextAddresses].sort().join(',')}`
        cachedWorkspaces = nextWorkspaces
        cachedManagedSessionIds = nextSessionIds
        cachedManagedAddresses = nextAddresses
        if (nextSig !== prevSig) {
          herdrRuntime.archiveService.setPastSessionsProviders({
            getExtraWorkspaces: () => cachedWorkspaces,
            getManagedProjectSessionIds,
          })
        }
      }
    } catch {
      // Best-effort refresh; never fail project startup or reconcile.
    }
  }

  const getManagedProjectSessionIds = (): ReadonlySet<string> => {
    const out = new Set<string>(cachedManagedSessionIds)
    const snapshot = herdrRuntime.client.getSnapshot()
    for (const terminal of snapshot.terminals) {
      const isProjectTerm =
        Boolean(terminal.labels[PROJECT_LABEL_KEY]?.trim()) ||
        cachedManagedAddresses.has(terminal.address)
      if (!isProjectTerm) continue
      const cachedBinding = herdrRuntime.transcriptService.getCachedBinding(
        terminal.address,
      )
      if (
        cachedBinding &&
        (cachedBinding.kind === 'file' || cachedBinding.kind === 'vela-rpc')
      ) {
        out.add(cachedBinding.sessionId)
        out.add(
          normalizeIdentitySessionId(
            cachedBinding.engine,
            cachedBinding.sessionId,
          ),
        )
      }
      const identity = resolveTerminalSessionIdentity({
        terminal,
        cachedBinding,
      })
      if (identity) {
        out.add(identity.sessionId)
        out.add(normalizeIdentitySessionId(identity.engine, identity.sessionId))
      }
      for (const claim of collectStaticIdentityClaims(terminal)) {
        out.add(claim.sessionId)
        out.add(normalizeIdentitySessionId(claim.engine, claim.sessionId))
      }
    }
    return out
  }

  herdrRuntime.archiveService.setPastSessionsProviders({
    getExtraWorkspaces: () => cachedWorkspaces,
    getManagedProjectSessionIds,
  })

  const unsubscribe = projectRuntime.subscribe((event) => {
    if (REFRESH_EVENT_TYPES.has(event.type)) {
      void refresh()
    }
  })

  return {
    refresh,
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      cachedWorkspaces = []
      cachedManagedSessionIds.clear()
      cachedManagedAddresses.clear()
      herdrRuntime.archiveService.setPastSessionsProviders(null)
    },
  }
}
