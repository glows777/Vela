import { ChevronLeft, ChevronRight, GitBranch, Pencil } from 'lucide-react'
import { useContext, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import {
  discardComposerDraft,
  seedComposerDraft,
} from '../components/composer.tsx'
import { parseSlashInput } from '../components/slash-commands.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import styles from './branching.module.css'
import { ForkDialog } from './fork-dialog.tsx'
import { InspectorNavigation } from './inspector-navigation.ts'
import { useSessionBranches } from './use-session-branches.ts'

interface EditDraft {
  key: string
  oldLeaf: string
  expectedLeaf: string | null
}
const edits = new Map<string, EditDraft>()
const remembered = new Map<string, Map<string, string>>()
export function useSessionBranchActions(
  session: Session,
  connected: boolean,
  report: (text: string) => void,
  openSession?: (id: string) => void,
) {
  const id = session.sessionId
  const { info, blocked, refresh } = useSessionBranches(session, connected)
  const inspector = useContext(InspectorNavigation)
  const [, redraw] = useState(0)
  const edit = edits.get(id)
  const [fork, setFork] = useState<{ id: string; entry?: string }>()
  const [pending, setPending] = useState(false)
  const lock = useRef(false)
  const unavailable = blocked || pending || !!edit
  function forgetEdit() {
    const draft = edits.get(id)
    if (draft) discardComposerDraft(draft.key)
    edits.delete(id)
    redraw((n) => n + 1)
  }
  async function run(task: () => Promise<void>) {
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
  }
  async function navigate(
    entryId: string,
    exact: boolean,
    expectedLeafId: string | null,
  ) {
    const result = await vela.branchAction(id, {
      kind: 'navigate',
      entryId,
      exact,
      expectedLeafId,
    })
    if (result.cancelled) throw Error('Navigation cancelled.')
    return result
  }
  function beginEdit(entryId: string) {
    if (unavailable || !info?.leafId) return
    const oldLeaf = info.leafId
    void run(async () => {
      const result = await navigate(entryId, false, oldLeaf)
      if (result.editorText === undefined || result.leafId === undefined) {
        await navigate(oldLeaf, true, result.leafId ?? null).catch(() => {})
        throw Error('This message has no editable text')
      }
      const key = `edit:${id}:${crypto.randomUUID()}`
      seedComposerDraft(key, result.editorText)
      edits.set(id, { key, oldLeaf, expectedLeaf: result.leafId })
      redraw((n) => n + 1)
    })
  }
  function cancel() {
    if (!edit) return
    void run(async () => {
      await navigate(edit.oldLeaf, true, edit.expectedLeaf)
      forgetEdit()
    })
  }
  function row(idOfMessage: string) {
    const entry = info?.entries.find((e) => e.id === idOfMessage)
    if (!entry || !info || session.archived || session.channel !== 'local')
      return null
    const siblings = info.native
      ? info.entries.filter((e) => e.parentId === entry.parentId)
      : []
    const index = siblings.findIndex((e) => e.id === entry.id)
    const switchTo = (offset: number) => {
      const next = siblings[index + offset]
      if (!next || unavailable) return
      const tips = remembered.get(id) ?? new Map<string, string>()
      if (info.leafId)
        for (const item of info.entries)
          if (item.active) tips.set(item.id, info.leafId)
      remembered.set(id, tips)
      void run(() =>
        navigate(tips.get(next.id) ?? next.tipId, true, info.leafId).then(
          () => {},
        ),
      )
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
  }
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
