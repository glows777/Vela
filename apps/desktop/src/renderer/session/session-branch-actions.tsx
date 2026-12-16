import { ChevronLeft, ChevronRight, GitBranch, Pencil } from 'lucide-react'
import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { Session } from '../../shared/bridge.ts'
import { parseSlashInput } from '../components/slash-commands.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import {
  acceptBranchEdit,
  branchEditFor,
  discardBranchEdit,
  rememberBranchPath,
  rememberedBranchTip,
  restoreBranchEdit,
  startBranchEdit,
  subscribeBranchEdits,
} from './branch-drafts.ts'
import { styles } from './branching-styles.ts'
import { ForkDialog } from './fork-dialog.tsx'
import { InspectorNavigation } from './inspector-navigation.ts'
import type { SessionBranches } from './use-session-branches.ts'

export function useSessionBranchActions(
  session: Session,
  { info, blocked, refresh }: SessionBranches,
  report: (text: string) => void,
  openSession?: (id: string) => void,
) {
  const id = session.sessionId
  const inspector = useContext(InspectorNavigation)
  const edit = useSyncExternalStore(subscribeBranchEdits, () =>
    session.archived ? undefined : branchEditFor(id),
  )
  const [fork, setFork] = useState<{ id: string; entry?: string }>()
  const [pending, setPending] = useState(false)
  const lock = useRef(false)
  const unavailable = blocked || pending || !!edit
  function forgetEdit(key: string) {
    if (branchEditFor(id)?.key !== key) return
    discardBranchEdit(id)
  }
  const run = useCallback(
    async (task: () => Promise<void>) => {
      if (lock.current) return
      lock.current = true
      setPending(true)
      report('')
      try {
        await task()
        await refresh()
      } catch (cause) {
        report(errorMessage(cause))
      } finally {
        lock.current = false
        setPending(false)
      }
    },
    [report, refresh],
  )
  const navigate = useCallback(
    async (entryId: string, exact: boolean, expectedLeafId: string | null) => {
      const result = await vela.branchAction(id, {
        kind: 'navigate',
        entryId,
        exact,
        expectedLeafId,
      })
      if (result.cancelled) throw Error('Navigation cancelled.')
      return result
    },
    [id],
  )
  const beginEdit = useCallback(
    (entryId: string) => {
      if (unavailable || !info?.leafId) return
      const oldLeaf = info.leafId
      void run(async () => {
        await startBranchEdit(id, oldLeaf, async () => {
          const result = await navigate(entryId, false, oldLeaf)
          if (result.editorText === undefined || result.leafId === undefined) {
            await navigate(oldLeaf, true, result.leafId ?? null).catch(() => {})
            throw Error('This message has no editable text')
          }
          return { text: result.editorText, leaf: result.leafId }
        })
      })
    },
    [id, info, navigate, run, unavailable],
  )
  function cancel() {
    if (!edit) return
    void run(async () => {
      await restoreBranchEdit(id, edit)
      forgetEdit(edit.key)
    })
  }
  const entryIndex = useMemo(() => {
    const entries = info?.entries
    const native = Boolean(info?.native)
    if (!entries?.length) return undefined
    const byId = new Map<string, (typeof entries)[number]>()
    const childrenByParent = new Map<
      string | null,
      (typeof entries)[number][]
    >()
    for (const entry of entries) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry)
      if (native) {
        const parentId = entry.parentId ?? null
        const siblings = childrenByParent.get(parentId)
        if (siblings) siblings.push(entry)
        else childrenByParent.set(parentId, [entry])
      }
    }
    return { byId, childrenByParent }
  }, [info?.entries, info?.native])
  const row = useCallback(
    (idOfMessage: string) => {
      if (
        !info ||
        !entryIndex ||
        session.archived ||
        session.channel !== 'local'
      )
        return null
      const entry = entryIndex.byId.get(idOfMessage)
      if (!entry) return null
      const siblings = info.native
        ? (entryIndex.childrenByParent.get(entry.parentId ?? null) ?? [])
        : []
      const index = siblings.findIndex((e) => e.id === entry.id)
      const switchTo = (offset: number) => {
        const next = siblings[index + offset]
        if (!next || unavailable) return
        rememberBranchPath(id, info.entries, info.leafId)
        void run(async () => {
          await navigate(
            rememberedBranchTip(id, next.id) ?? next.tipId,
            true,
            info.leafId,
          )
        })
      }
      if (
        siblings.length < 2 &&
        !entry.forkPosition &&
        !(info.native && entry.role === 'user')
      )
        return null
      return (
        <div
          className={styles.actions}
          data-branches={siblings.length > 1 ? 'true' : undefined}
        >
          {siblings.length > 1 && (
            <>
              <button
                type="button"
                aria-label="Previous branch"
                disabled={unavailable || index < 1}
                onClick={() => switchTo(-1)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
              <span className={styles.branchCount}>
                {index + 1} / {siblings.length}
              </span>
              <button
                type="button"
                aria-label="Next branch"
                disabled={unavailable || index >= siblings.length - 1}
                onClick={() => switchTo(1)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </>
          )}
          {info.native && entry.role === 'user' && (
            <button
              type="button"
              aria-label="Edit & resend"
              title="Edit & resend"
              disabled={unavailable}
              onClick={() => beginEdit(entry.id)}
            >
              <Pencil size={13} aria-hidden="true" />
            </button>
          )}
          {entry.forkPosition && (
            <button
              type="button"
              aria-label="Fork"
              title="Fork from here"
              disabled={unavailable}
              onClick={() => setFork({ id, entry: entry.id })}
            >
              <GitBranch size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      )
    },
    [
      beginEdit,
      entryIndex,
      id,
      info,
      navigate,
      run,
      session.archived,
      session.channel,
      unavailable,
    ],
  )
  const command = (text: string) => {
    const parsed = parseSlashInput(text)
    if (!parsed || !['tree', 'fork', 'clone'].includes(parsed.name)) return
    if (session.channel !== 'local' || session.archived)
      return {
        handled: true,
        error: 'Branch actions require a current Local session.',
      }
    if (parsed.name === 'tree') {
      inspector?.openTree(id)
      return { handled: true }
    }
    if (unavailable)
      return {
        handled: true,
        error: 'Finish the current operation before branching.',
      }
    if (
      parsed.name === 'clone'
        ? !info?.canClone
        : !info?.entries.some((e) => e.forkPosition) && !info?.canClone
    )
      return { handled: true, error: 'The engine has no available fork point.' }
    setFork({ id, entry: parsed.name === 'clone' ? '' : undefined })
    return { handled: true }
  }
  return {
    row,
    command,
    edit,
    acceptEdit: (key: string) => acceptBranchEdit(id, key),
    forgetEdit,
    cancel,
    pending,
    blocked,
    stale: !!edit && !!info && info.leafId !== edit.expectedLeaf,
    dialog:
      fork?.id === id && info ? (
        <ForkDialog
          id={id}
          initial={fork.entry}
          info={info}
          blocked={unavailable}
          openSession={openSession}
          close={() => setFork(undefined)}
        />
      ) : null,
  }
}
