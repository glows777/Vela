import { useEffect } from 'react'
import {
  attachmentDrafts,
  clearRestoredAttachmentNotice,
  drafts,
  hasTransientDrafts,
} from './components/composer-drafts.ts'
import type { DesktopSnapshot } from './desktop-store.ts'
import type { View } from './frame/app-navigation.ts'
import { parsePersistedView } from './frame/ui-persistence.ts'
import { vela } from './vela.ts'

export type Resume = { view: View }

export function saveDrafts(resume: Resume) {
  return JSON.stringify({
    ...resume,
    drafts: [...drafts].filter(
      ([key, text]) => text.length > 0 || key.startsWith('edit:'),
    ),
    attachments: [...attachmentDrafts],
  })
}

export function restoreDrafts(json: string): Resume {
  const saved = JSON.parse(json)
  for (const [key, value] of saved.drafts ?? []) drafts.set(key, value)
  for (const [key, value] of saved.attachments ?? []) {
    attachmentDrafts.set(key, value)
    clearRestoredAttachmentNotice(key)
  }
  return { view: parsePersistedView(saved.view) ?? { name: 'home' } }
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

export function useUpdateLifecycle(snapshot: DesktopSnapshot, view: View) {
  useEffect(() => {
    const off = vela.onUpdateSnapshot(() => {
      const blocked = updateBlocked()
      if (blocked) throw Error(blocked)
      const json = saveDrafts({ view })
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
  }, [view])

  useEffect(() => {
    if (!snapshot.ready) return
    void vela.update('ready')
  }, [snapshot.ready])
}
