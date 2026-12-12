import { useEffect } from 'react'
import { approvalDrafts } from './components/approval-drafts.ts'
import { attachmentDrafts, drafts } from './components/composer-drafts.ts'
import type { View } from './frame/app-navigation.ts'
import type { Panel } from './panel.ts'
import { branchEdits } from './session/branch-drafts.ts'

import { vela } from './vela.ts'

export type Resume = { view: View; panel: Panel; homePick?: string }

export function saveDrafts(resume: Resume) {
  return JSON.stringify({
    ...resume,
    drafts: [...drafts],
    attachments: [...attachmentDrafts],
    approvals: [...approvalDrafts],
    edits: [...branchEdits],
  })
}

export function restoreDrafts(json: string): Resume {
  const saved = JSON.parse(json)
  for (const [key, value] of saved.drafts) drafts.set(key, value)
  for (const [key, value] of saved.attachments) attachmentDrafts.set(key, value)
  for (const [key, value] of saved.approvals) approvalDrafts.set(key, value)
  for (const [key, value] of saved.edits) branchEdits.set(key, value)
  return { view: saved.view, panel: saved.panel, homePick: saved.homePick }
}

export function useUpdateSnapshot(
  view: View,
  panel: Panel,
  fullViewSessionId?: string,
) {
  useEffect(() => {
    const edited = (event: Event) => {
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement
      )
        event.target.dataset.edited = ''
    }
    document.addEventListener('input', edited, true)
    const off = vela.onUpdateSnapshot(() => {
      if (
        document.querySelector(
          '[role="dialog"]:not([data-update-dialog]),[data-edited]:not([data-draft])',
        )
      )
        throw Error('Save or close open editors before restarting.')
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
      if (state.phase === 'failed') document.body.inert = false
    })
    return () => {
      document.removeEventListener('input', edited, true)
      unfreeze()
      off()
    }
  }, [view, panel, fullViewSessionId])
}
