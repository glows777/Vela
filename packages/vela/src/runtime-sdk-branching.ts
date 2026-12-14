import { activeBranch } from './db/active-branch.ts'
import { nativePoints } from './driver/external/native-session.ts'
import { nativePeers } from './driver/external/peers.ts'
import type { RuntimeControlHandle } from './driver/runtime-control.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type { ForkWorkspaces } from './runtime/worktrees/fork.ts'
import {
  assertEditableSession,
  branchBusy,
} from './runtime-sdk-branch-guards.ts'
import { driverSessionControls } from './runtime-sdk-driver-controls.ts'
import type { VelaRuntime } from './runtime-sdk-types.ts'
import type { BranchEntrySummary } from './shared/branching.ts'
import { isExternalDriver } from './shared/external-drivers.ts'

export function sessionBranchControls(
  engine: VelaRuntimeEngine,
  native: RuntimeControlHandle,
  workspaces: ForkWorkspaces,
  refresh: () => Promise<void>,
) {
  const drivers = driverSessionControls(engine, refresh)
  function session(id: string) {
    const s = engine.sessions.get(id)
    if (!s) throw Error(`Session ${id} not found`)
    return s
  }
  function nativeSession(id: string) {
    if (session(id).driver !== 'vela')
      throw Error('In-session branch navigation requires a Vela session')
  }
  function mutate<T>(
    id: string,
    task: () => Promise<T>,
    inPlace = false,
  ): Promise<T> {
    return engine.admission.withBranch(id, async () => {
      if (session(id).archived) throw Error('This session is archived')
      if (inPlace) assertEditableSession(engine, id)
      if (session(id).state === 'waiting_human')
        throw Error(
          'An unresolved human decision is waiting. Resolve it before branching.',
        )
      if (branchBusy(engine, id))
        throw Error(
          `Session ${id} is running or has pending work. Wait for it to finish before branching.`,
        )
      return task()
    })
  }
  function changed(id: string, navigation: boolean) {
    engine.eventBus.append({
      sessionId: id,
      projectId: session(id).projectId,
      payload: { type: 'branch_changed', navigation },
    })
  }
  const controls: Pick<
    VelaRuntime['sessions'],
    | 'tree'
    | 'navigateTree'
    | 'setLabel'
    | 'fork'
    | 'clone'
    | 'branchInfo'
    | 'forkPreview'
  > = {
    async tree(id) {
      nativeSession(id)
      return native.tree(id)
    },
    navigateTree: async (id, target, opts) =>
      mutate(
        id,
        async () => {
          const result = await native.navigateTree(id, target, opts)
          if (!result.cancelled) changed(id, true)
          return result
        },
        true,
      ),
    setLabel: async (id, entry, label) =>
      mutate(
        id,
        async () => {
          await native.setLabel(id, entry, label)
          changed(id, false)
        },
        true,
      ),
    fork: async (id, entry, opts) =>
      mutate(id, () => {
        if (
          session(id).driver === 'pi' &&
          engine.db.get(
            `${activeBranch('?')} SELECT 1 FROM vela_messages WHERE session_id=? AND id=? AND id NOT IN (SELECT id FROM branch)`,
            id,
            id,
            id,
            entry,
          )
        )
          throw Error('This Pi entry is outside the active branch')
        return drivers.fork(id, entry, opts)
      }),
    clone: async (id, opts) => mutate(id, () => drivers.clone(id, opts)),
    forkPreview: (id) => workspaces.preview(id),
    async branchInfo(id) {
      const source = session(id)
      const isNative = source.driver === 'vela'
      const hosted =
        isExternalDriver(source.driver) && !!nativePeers[source.driver]
      const canFork =
        hosted &&
        !!source.externalSessionId &&
        !!engine.db.get(
          "SELECT 1 FROM kv_meta WHERE key=? AND json_extract(value_json,'$.nativeId')=? AND json_extract(value_json,'$.history')='confirmed' AND json_extract(value_json,'$.fork')=1",
          `native-session:${id}`,
          source.externalSessionId,
        )
      const points = canFork
        ? nativePoints(engine.db, id, source.externalSessionId!)
        : undefined
      const acpFork =
        !hosted &&
        !!source.externalSessionId &&
        engine.db.get<{ value_json: string }>(
          'SELECT value_json FROM kv_meta WHERE key=?',
          `acp-fork:${id}`,
        )?.value_json === JSON.stringify(source.externalSessionId)
      const rows = engine.db.all<{
        id: string
        seq: number
        parent_id: string | null
        role: string | null
        kind: string
        label: string | null
        text: string | null
        piId: string | null
        cursor: string | null
        position: string | null
      }>(
        `SELECT m.id,m.seq,m.parent_id,m.role,m.kind,m.label,substr(v.text,1,140) AS text,
        json_extract(m.details_json,'$.piEntryId') AS piId,CASE WHEN json_extract(m.details_json,'$.acpFork.nativeId')=? THEN json_extract(m.details_json,'$.acpFork.cursorId') END AS cursor,
        json_extract(m.details_json,'$.acpFork.position') AS position FROM vela_messages m LEFT JOIN vela_search_visible v ON v.session_id=m.session_id AND v.id=m.id WHERE m.session_id=? ORDER BY m.seq`,
        source.externalSessionId,
        id,
      )
      const byId = new Map(rows.map((row) => [row.id, row]))
      const active = new Set<string>()
      let tip = source.leafMessageId
      while (tip && !active.has(tip)) {
        active.add(tip)
        tip = byId.get(tip)?.parent_id ?? null
      }
      const tips = new Map<string, string>()
      for (const row of rows.toReversed()) {
        const terminal = tips.get(row.id) ?? row.id
        if (!row.parent_id) continue
        const previous = tips.get(row.parent_id)
        if (!previous || byId.get(previous)!.seq < byId.get(terminal)!.seq)
          tips.set(row.parent_id, terminal)
      }
      const visibleParents = new Map<string, string | null>()
      const entries: BranchEntrySummary[] = []
      for (const row of rows) {
        const parentId = row.parent_id
          ? (visibleParents.get(row.parent_id) ?? null)
          : null
        const visible =
          (row.kind === 'message' &&
            (row.role === 'user' || row.role === 'assistant')) ||
          !!row.label ||
          row.kind === 'bash_execution' ||
          row.kind === 'branch_summary'
        visibleParents.set(row.id, visible ? row.id : parentId)
        if (!visible) continue
        const role = row.kind === 'message' ? (row.role ?? row.kind) : row.kind
        const cursor = row.kind === 'message' && acpFork && row.cursor
        const forkPosition = cursor
          ? row.position === 'after'
            ? 'at'
            : 'before'
          : row.kind === 'message' &&
              row.role === 'user' &&
              (isNative ||
                (source.driver === 'pi' && row.piId && active.has(row.id)))
            ? 'before'
            : undefined
        entries.push({
          id: row.id,
          parentId,
          tipId: tips.get(row.id) ?? row.id,
          role,
          text: row.text || role,
          label: row.label ?? undefined,
          active: active.has(row.id),
          forkPosition: points?.get(row.id)?.position ?? forkPosition,
        })
      }
      return {
        native: isNative,
        leafId: source.leafMessageId,
        canClone: isNative
          ? entries.some((e) => e.active)
          : !!source.externalSessionId &&
            (source.driver === 'pi' || acpFork || canFork),
        busy: branchBusy(engine, id),
        entries,
      }
    },
  }
  return { ...drivers, ...controls }
}
