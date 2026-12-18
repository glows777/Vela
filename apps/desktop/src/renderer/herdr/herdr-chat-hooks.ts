/**
 * Focused `⌘F` / `Ctrl+F` (`FIND_IN_SESSION_EVENT`) find-bar state hook for `HerdrChatView`,
 * resetting cleanly on `terminal.address` switches while `<HerdrChatView />` stays mounted.
 */

import { type RefObject, useEffect, useState } from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { HERDR_MAX_PUT_BYTES } from '../../shared/herdr.ts'
import { FIND_IN_SESSION_EVENT } from '../frame/use-app-shortcuts.ts'
import { isImageAttachmentName } from './herdr-attachment-chips.tsx'
import { sanitizePutFilename } from './view-helpers.ts'

export function joinHerdrMessageLines(
  body: string,
  extras: readonly string[],
): string {
  if (extras.length === 0) return body
  return body ? `${body}\n${extras.join('\n')}` : extras.join('\n')
}

export function prepareHerdrSendAttachments(
  attachments: ComposerAttachment[] | undefined,
):
  | { ok: true; items: Array<{ name: string; isImage: boolean }> }
  | { ok: false; error: string } {
  const items: Array<{ name: string; isImage: boolean }> = []
  for (const attachment of attachments ?? []) {
    if (attachment.size > HERDR_MAX_PUT_BYTES) {
      return {
        ok: false,
        error: `${attachment.name} exceeds the 8 MiB Herdr upload limit.`,
      }
    }
    if (!attachment.dataBase64) {
      return {
        ok: false,
        error: `Could not read ${attachment.name} for upload.`,
      }
    }
    const name = sanitizePutFilename(attachment.name)
    items.push({
      name,
      isImage: attachment.isImage || isImageAttachmentName(name),
    })
  }
  return { ok: true, items }
}

/** Listens for `⌘F` / `Ctrl+F` find events on the active Herdr chat `<main>` container. */
export function useHerdrFindInSession(
  containerRef: RefObject<HTMLElement | null>,
  address: string,
  enabled: boolean,
): {
  findOpen: boolean
  findFocusSeq: number
  closeFind: () => void
} {
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusSeq, setFindFocusSeq] = useState(0)
  const [tracked, setTracked] = useState(address)

  if (tracked !== address) {
    setTracked(address)
    setFindOpen(false)
  }

  useEffect(() => {
    const node = containerRef.current
    if (!node || !enabled) return
    const openFind = () => {
      setFindOpen(true)
      setFindFocusSeq((value) => value + 1)
    }
    node.addEventListener(FIND_IN_SESSION_EVENT, openFind)
    return () => node.removeEventListener(FIND_IN_SESSION_EVENT, openFind)
  }, [containerRef, enabled])

  return {
    findOpen,
    findFocusSeq,
    closeFind: () => setFindOpen(false),
  }
}
