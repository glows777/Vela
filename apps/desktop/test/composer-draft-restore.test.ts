import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ComposerRestoreNotice } from '../src/renderer/components/composer-restore-notice.tsx'
import { readyFile } from '../src/renderer/components/draft-files.ts'
import {
  COMPOSER_DRAFTS_STORAGE_KEY,
  loadPersistedDraftAttachments,
  loadPersistedDrafts,
  savePersistedDrafts,
} from '../src/renderer/frame/ui-persistence.ts'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import type { ComposerAttachment } from '../src/shared/bridge.ts'

const bluePNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)
let store: Map<string, string>
let freshSeq = 0

function installMemoryStorage() {
  store = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
    },
  })
}

type ComposerModule =
  typeof import('../src/renderer/components/composer-drafts.ts')

function freshComposer(tag: string): Promise<ComposerModule> {
  freshSeq += 1
  return import(
    `../src/renderer/components/composer-drafts.ts?restart=${tag}-${freshSeq}`
  ) as Promise<ComposerModule>
}

function attachment(
  name: string,
  overrides: Partial<ComposerAttachment> = {},
): ComposerAttachment {
  return {
    id: `id-${name}`,
    name,
    mimeType: 'image/png',
    size: 69,
    isImage: true,
    path: `/secret/private/${name}`,
    dataBase64: bluePNG,
    ...overrides,
  }
}

beforeEach(() => {
  installMemoryStorage()
  applyLocalePreference('en', 'en', false)
})

afterEach(() => {
  applyLocalePreference('en', 'en', false)
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('normal restart restores text and shows a dismissible notice for unrestored attachment names only', async () => {
  const first = await freshComposer('text-attachment')
  const draft = first.composerDraft('session:alpha')
  draft.write('text with attachment')
  draft.add([readyFile(attachment('blue-attach.png'))])

  const raw = store.get(COMPOSER_DRAFTS_STORAGE_KEY)!
  expect(raw).toContain('text with attachment')
  expect(raw).toContain('blue-attach.png')
  expect(raw).not.toContain(bluePNG)
  expect(raw).not.toContain('/secret/private')
  expect(raw).not.toContain('dataBase64')
  expect(raw).not.toContain('"path"')

  const restarted = await freshComposer('text-attachment-restart')
  const restored = restarted.composerDraft('session:alpha')
  expect(restored.text).toBe('text with attachment')
  expect(restored.files).toEqual([])
  expect(restored.missingAttachments).toEqual(['blue-attach.png'])
  expect(restarted.hasComposerDraft('session:alpha')).toBe(true)

  restored.dismissMissingAttachments()
  expect(restored.missingAttachments).toEqual([])
  expect(restarted.hasComposerDraft('session:alpha')).toBe(true)
  const afterDismiss = store.get(COMPOSER_DRAFTS_STORAGE_KEY)!
  expect(afterDismiss).toContain('text with attachment')
  expect(afterDismiss).not.toContain('blue-attach.png')
})

test('attachment-only draft restart keeps its notice until dismissed and does not leave a phantom draft', async () => {
  const first = await freshComposer('attachment-only')
  first.composerDraft('session:only').add([readyFile(attachment('only.png'))])

  expect(loadPersistedDrafts().size).toBe(0)
  expect(loadPersistedDraftAttachments().get('session:only')).toEqual([
    'only.png',
  ])

  const restarted = await freshComposer('attachment-only-restart')
  const restored = restarted.composerDraft('session:only')
  expect(restored.text).toBe('')
  expect(restored.missingAttachments).toEqual(['only.png'])
  // The sidebar Draft gate reflects the pending missing-attachment notice instead of hiding it.
  expect(restarted.hasComposerDraft('session:only')).toBe(true)

  restored.dismissMissingAttachments()
  expect(restored.missingAttachments).toEqual([])
  expect(restarted.hasComposerDraft('session:only')).toBe(false)
  expect(store.has(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(false)
})

test('cancelling the picker or attaching a failed file keeps the restore notice', async () => {
  const first = await freshComposer('cancel-picker')
  first.composerDraft('session:cancel').write('keep text')
  first.composerDraft('session:cancel').add([readyFile(attachment('blue.png'))])

  const restarted = await freshComposer('cancel-picker-restart')
  const restored = restarted.composerDraft('session:cancel')
  expect(restored.missingAttachments).toEqual(['blue.png'])

  // Picker placeholder resolves with no files (user canceled the native dialog).
  restored.add([
    {
      id: 'picker',
      name: 'Choose files',
      image: false,
      read: async () => [],
    },
  ])
  await Promise.resolve()
  await Promise.resolve()
  expect(restored.files).toEqual([])
  expect(restored.missingAttachments).toEqual(['blue.png'])
  expect(restarted.hasComposerDraft('session:cancel')).toBe(true)

  // Oversized/failed files never become ready and must not clear the notice either.
  restored.add([
    {
      id: 'too-big',
      name: 'huge.png',
      image: true,
      error: 'Exceeds the 20 MiB attachment limit',
    },
  ])
  expect(restored.missingAttachments).toEqual(['blue.png'])

  // A genuinely attached file clears the notice.
  restored.add([readyFile(attachment('replacement.png'))])
  expect(restored.missingAttachments).toEqual([])
})

test('attaching a new file clears the notice and replaces stale metadata', async () => {
  const first = await freshComposer('reattach')
  first.composerDraft('session:re').write('keep text')
  first.composerDraft('session:re').add([readyFile(attachment('old.png'))])

  const restarted = await freshComposer('reattach-restart')
  const restored = restarted.composerDraft('session:re')
  expect(restored.missingAttachments).toEqual(['old.png'])
  restored.add([readyFile(attachment('replacement.png'))])
  expect(restored.missingAttachments).toEqual([])
  expect(restored.text).toBe('keep text')
  expect(restored.files.map((file) => file.name)).toEqual(['replacement.png'])
  const raw = store.get(COMPOSER_DRAFTS_STORAGE_KEY)!
  expect(raw).toContain('replacement.png')
  expect(raw).not.toContain('old.png')
})

test('sending clears the notice and its persisted metadata', async () => {
  const first = await freshComposer('send')
  first.composerDraft('session:send').write('send me')
  first.composerDraft('session:send').add([readyFile(attachment('sent.png'))])

  const restarted = await freshComposer('send-restart')
  const restored = restarted.composerDraft('session:send')
  expect(restored.missingAttachments).toEqual(['sent.png'])
  let delivered = false
  restored.submit(
    'send me',
    async () => {
      delivered = true
      return true
    },
    () => true,
  )
  expect(restored.missingAttachments).toEqual([])
  await Promise.resolve()
  expect(delivered).toBe(true)
  expect(restarted.hasComposerDraft('session:send')).toBe(false)
  const raw = store.get(COMPOSER_DRAFTS_STORAGE_KEY)
  expect(raw).toBeUndefined()
})

test('persisted attachment metadata stores bounded display names without raw paths or bytes', () => {
  const many = Array.from(
    { length: 30 },
    (_, index) => `name-${index}-${'x'.repeat(200)}.png`,
  )
  savePersistedDrafts(
    new Map([['session:a', 'hello']]),
    new Map([['session:a', ['/Users/me/private/blue.png', ...many]]]),
  )
  const raw = store.get(COMPOSER_DRAFTS_STORAGE_KEY)!
  expect(raw).not.toContain('/Users/me/private')
  expect(raw).not.toContain('dataBase64')
  expect(raw).not.toContain('iVBOR')
  expect(raw).toContain('blue.png')
  expect(raw.length).toBeLessThan(5000)

  const loaded = loadPersistedDraftAttachments().get('session:a') ?? []
  expect(loaded.length).toBeLessThanOrEqual(20)
  expect(loaded[0]).toBe('blue.png')
  expect(loaded.every((name) => name.length <= 120)).toBe(true)

  // C0, DEL, and C1 control characters are stripped from display names.
  savePersistedDrafts(
    new Map(),
    new Map([['session:ctrl', ['\u009bname.png', '\u007fok.png']]]),
  )
  expect(loadPersistedDraftAttachments().get('session:ctrl')).toEqual([
    'name.png',
    'ok.png',
  ])

  // A draft with attachment metadata but no text still round-trips its metadata only.
  savePersistedDrafts(new Map(), new Map([['session:meta', ['report.pdf']]]))
  expect(loadPersistedDrafts().size).toBe(0)
  expect(loadPersistedDraftAttachments().get('session:meta')).toEqual([
    'report.pdf',
  ])
})

test('legacy text-only localStorage format and text-only drafts restore without a notice', async () => {
  store.set(
    COMPOSER_DRAFTS_STORAGE_KEY,
    JSON.stringify({ 'session:legacy': 'legacy text' }),
  )
  const legacy = await freshComposer('legacy')
  const legacyDraft = legacy.composerDraft('session:legacy')
  expect(legacyDraft.text).toBe('legacy text')
  expect(legacyDraft.missingAttachments).toEqual([])
  expect(legacy.hasComposerDraft('session:legacy')).toBe(true)

  store.clear()
  const fresh = await freshComposer('text-only')
  fresh.composerDraft('session:text').write('just text')
  expect(loadPersistedDraftAttachments().size).toBe(0)
  const restarted = await freshComposer('text-only-restart')
  const restored = restarted.composerDraft('session:text')
  expect(restored.text).toBe('just text')
  expect(restored.missingAttachments).toEqual([])
  expect(restarted.hasComposerDraft('session:text')).toBe(true)
})

test('restore notice renders en and zh-Hans copy with localized filenames', () => {
  const en = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'en' },
      createElement(ComposerRestoreNotice, {
        names: ['blue.png'],
        onDismiss: () => {},
      }),
    ),
  )
  expect(en).toContain(
    'An attachment was not restored after restart: blue.png. Re-attach it before sending.',
  )
  expect(en).toContain('Dismiss attachment notice')

  const zh = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'zh-Hans' },
      createElement(ComposerRestoreNotice, {
        names: ['blue.png', 'report.txt'],
        onDismiss: () => {},
      }),
    ),
  )
  expect(zh).toContain('重启后有 2 个附件未恢复：')
  expect(zh).toContain('blue.png')
  expect(zh).toContain('report.txt')
  expect(zh).toContain('请重新添加后再发送')
  expect(zh).toContain('关闭附件恢复提示')
  expect(zh).not.toContain('Dismiss attachment notice')
})
