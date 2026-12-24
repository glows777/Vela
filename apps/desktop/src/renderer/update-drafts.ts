import { useEffect } from 'react'
import { approvalDrafts } from './components/approval-drafts.ts'
import {
  attachmentDrafts,
  clearRestoredAttachmentNotice,
  drafts,
  hasTransientDrafts,
} from './components/composer-drafts.ts'
import type { View } from './frame/app-navigation.ts'
import type { Panel } from './panel.ts'
import { branchEdits } from './session/branch-drafts.ts'
import { loadProject, type Snapshot } from './store.ts'
import { vela } from './vela.ts'

export type Resume = { view: View; panel: Panel; homePick?: string }

export function saveDrafts(resume: Resume) {
  return JSON.stringify({
    ...resume,
    drafts: [...drafts].filter(
      ([key, text]) => text.length > 0 || key.startsWith('edit:'),
    ),
    attachments: [...attachmentDrafts],
    approvals: [...approvalDrafts].filter(([, text]) => text.length > 0),
    edits: [...branchEdits],
  })
}

export function restoreDrafts(json: string): Resume {
  const saved = JSON.parse(json)
  for (const [key, value] of saved.drafts) drafts.set(key, value)
  for (const [key, value] of saved.attachments) {
    attachmentDrafts.set(key, value)
    clearRestoredAttachmentNotice(key)
  }
  for (const [key, value] of saved.approvals) approvalDrafts.set(key, value)
  for (const [key, value] of saved.edits) branchEdits.set(key, value)
  return { view: saved.view, panel: saved.panel, homePick: saved.homePick }
}

// Editors with a save lifecycle declare their current state. Other dialogs
// must close before restart because their local form state cannot be restored.
export function updateBlocked() {
  if (hasTransientDrafts())
    return 'Wait for messages to send and retry or remove failed attachments before updating.'
  if (
    document.querySelector(
      '[data-update-blocked="true"],[role="dialog"]:not([data-update-dialog],[data-update-blocked="false"],[data-state="closed"])',
    )
  )
    return 'Save or close open editors before updating.'
}

export function useUpdateLifecycle(
  resume: Resume | undefined,
  snapshot: Snapshot,
  view: View,
  panel: Panel,
  fullViewSessionId?: string,
) {
  useEffect(() => {
    const off = vela.onUpdateSnapshot(() => {
      const blocked = updateBlocked()
      if (blocked) throw Error(blocked)
      const homePick = document
        .querySelector<HTMLElement>('[data-draft^="home:"]')
        ?.dataset.draft?.slice(5)
      const json = saveDrafts({
        view,
        panel: fullViewSessionId
          ? { open: true, sessionId: fullViewSessionId }
          : panel,
        homePick,
      })
      document.body.inert = true
      return json
    })
    const unfreeze = vela.onUpdate((state) => {
      if (state.phase === 'failed' || state.phase === 'cancelled')
        document.body.inert = false
    })
    return () => {
      unfreeze()
      off()
    }
  }, [view, panel, fullViewSessionId])

  const ready = snapshot.ready && snapshot.connections.local?.connected
  useEffect(() => {
    if (!ready) return
    void vela.update('ready')
    if (resume?.view.name === 'project') void loadProject(resume.view.projectId)
  }, [resume, ready])
}
