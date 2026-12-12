import { closeSync, fsyncSync, openSync, rmSync, writeFileSync } from 'node:fs'
import type { SafeStorage } from 'electron'
import type { DesktopTarget } from './feed.ts'

type Storage = Pick<
  SafeStorage,
  | 'isAsyncEncryptionAvailable'
  | 'getSelectedStorageBackend'
  | 'encryptStringAsync'
  | 'decryptStringAsync'
>
export type Restart = {
  target: Pick<DesktopTarget, 'version' | 'coreVersion' | 'sha256'>
  resume?: string
  encrypted?: string
}

// Keep navigation available on Linux without a keyring. Never downgrade to
// plaintext storage for messages, attachments, approval replies or edits.
export async function prepareRestart(
  target: Restart['target'],
  json: string,
  storage: Storage,
): Promise<Restart> {
  const { view, panel, homePick, drafts, attachments, approvals, edits } =
    JSON.parse(json)
  const resume = JSON.stringify({
    view,
    panel,
    homePick,
    drafts: [],
    attachments: [],
    approvals: [],
    edits: [],
  })
  if (
    !drafts.length &&
    !attachments.length &&
    !approvals.length &&
    !edits.length
  )
    return { target, resume }
  if (
    !(await storage.isAsyncEncryptionAvailable()) ||
    (process.platform === 'linux' &&
      ['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()))
  ) {
    throw Error(
      'Unlock secure storage or clear unsent drafts and retry the update.',
    )
  }
  const encrypted = await storage.encryptStringAsync(json)
  return { target, encrypted: encrypted.toString('base64') }
}

export async function readDrafts(record: Restart, storage: Storage) {
  if (record.encrypted === undefined) {
    // The installing release may have written the original owner-only format.
    if ('drafts' in record && typeof record.drafts === 'string')
      return record.drafts
    if (typeof record.resume !== 'string') throw Error('Missing restart data.')
    return record.resume
  }
  return (
    await storage.decryptStringAsync(Buffer.from(record.encrypted, 'base64'))
  ).result
}

export function writeRestart(path: string, record: Restart) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(record))
    fsyncSync(fd)
  } catch (error) {
    rmSync(path)
    throw error
  } finally {
    closeSync(fd)
  }
}
