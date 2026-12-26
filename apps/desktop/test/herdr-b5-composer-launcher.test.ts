import { afterEach, describe, expect, test } from 'bun:test'
import { MAX_ATTACHMENT_UNDO } from '../src/renderer/components/composer-attachment-undo.ts'
import {
  composerDraft,
  discardComposerDraft,
  normalizeReplacedAttachmentName,
} from '../src/renderer/components/composer-drafts.ts'
import { readyFile } from '../src/renderer/components/draft-files.ts'
import { composeReplyMessages } from '../src/renderer/components/markdown-plain.ts'
import { extractClipboardFiles } from '../src/renderer/components/use-composer-type-focus.ts'
import { buildInlineSettingPaletteItems } from '../src/renderer/frame/app-palette-inline-settings.ts'
import {
  BUILTIN_FAST_LAUNCHER_AGENTS,
  buildFastLauncherRequest,
  buildFastLauncherRows,
  canUseFastLauncherWorktree,
  FAST_LAUNCHER_LAST_ENGINE_KEY,
  loadLastFastLauncherEngine,
  resolveDefaultDirectLaunchRequest,
  saveLastFastLauncherEngine,
  stepSpaceIndex,
} from '../src/renderer/herdr/fast-agent-launcher-model.ts'
import { findNextAttentionAfterDone } from '../src/renderer/herdr/herdr-sidebar-sort.ts'
import type {
  ComposerAttachment,
  DesktopPreferences,
  SettingsState,
} from '../src/shared/bridge.ts'
import {
  extractClaudeSuggestion,
  stripSuggestionInlineMarkdown,
} from '../src/shared/claude-suggestion.ts'
import type {
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'

const DRAFT_KEY = 'herdr:b5-unit-draft'
const origLocalStorage = globalThis.localStorage

function installMockStorage() {
  const store = new Map<string, string>()
  const mock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
    clear: () => store.clear(),
    get length() {
      return store.size
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: mock,
    configurable: true,
    writable: true,
  })
  return store
}

afterEach(() => {
  discardComposerDraft(DRAFT_KEY)
  Object.defineProperty(globalThis, 'localStorage', {
    value: origLocalStorage,
    configurable: true,
    writable: true,
  })
})

function makeAttachment(
  id: string,
  name: string,
  isImage = true,
  payload = 'abc',
): ComposerAttachment {
  return {
    id,
    name,
    mimeType: isImage ? 'image/png' : 'text/plain',
    size: payload.length,
    isImage,
    dataBase64: Buffer.from(payload).toString('base64'),
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: address,
    labels: {},
    argv: ['claude'],
    cwd: '/repo/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: { state: 'idle' },
    status_ms: 1_700_000_000_100,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.24',
    coreName: 'local',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [{ name: 'reviewer', description: 'Code reviewer template' }],
    herdrAppAvailable: true,
    sessionTitles: {},
  }
}

describe('Composer B5: in-place image replace, Cmd+Z attachment undo, multi-quote stacking', () => {
  test('replace() updates pending image attachment in-place while preserving order, siblings, and caption', () => {
    const draft = composerDraft(DRAFT_KEY)
    draft.write('Please check the highlighted area')
    const first = readyFile(makeAttachment('a1', 'before.png', true, 'raw-1'))
    const second = readyFile(makeAttachment('a2', 'notes.md', false, 'md'))
    const third = readyFile(makeAttachment('a3', 'after.png', true, 'raw-3'))
    draft.add([first, second, third])

    const annotated = makeAttachment(
      'new-id',
      'before.png',
      true,
      'annotated-png-bytes',
    )
    expect(draft.replace(first, annotated)).toBe(true)

    expect(draft.text).toBe('Please check the highlighted area')
    expect(draft.files.map((f) => [f.id, f.name, f.ready?.size])).toEqual([
      ['a1', 'before.png', 'annotated-png-bytes'.length],
      ['a2', 'notes.md', 2],
      ['a3', 'after.png', 5],
    ])
    const missing = readyFile(makeAttachment('missing-id', 'x.png'))
    expect(draft.replace(missing, annotated)).toBe(false)

    // Replacing non-PNG images (.jpg/.webp/.heic) with exported image/png normalizes extension to .png.
    expect(normalizeReplacedAttachmentName('photo.jpg', 'image/png')).toBe(
      'photo.png',
    )
    expect(normalizeReplacedAttachmentName('banner.webp', 'image/png')).toBe(
      'banner.png',
    )
    expect(normalizeReplacedAttachmentName('v1.2.shot.HEIC', 'image/png')).toBe(
      'v1.2.shot.png',
    )
    expect(normalizeReplacedAttachmentName('already.png', 'image/png')).toBe(
      'already.png',
    )
    const jpgAttachment: ComposerAttachment = {
      id: 'jpg-1',
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 4,
      isImage: true,
      dataBase64: Buffer.from('jpeg').toString('base64'),
    }
    const jpgDraft = readyFile(jpgAttachment)
    draft.add([jpgDraft])
    expect(draft.replace(jpgDraft, annotated)).toBe(true)
    const replacedJpg = draft.files.find((f) => f.id === 'jpg-1')
    expect(replacedJpg?.name).toBe('photo.png')
    expect(replacedJpg?.ready?.name).toBe('photo.png')
    expect(replacedJpg?.ready?.mimeType).toBe('image/png')
  })

  test('Cmd+Z attachment undo restores removed attachment at original index only when text did not change', () => {
    const draft = composerDraft(DRAFT_KEY)
    draft.write('keep this text')
    const f1 = readyFile(makeAttachment('u1', 'first.png'))
    const f2 = readyFile(makeAttachment('u2', 'second.pdf', false, 'pdf'))
    const f3 = readyFile(makeAttachment('u3', 'third.ts', false, 'ts'))
    draft.add([f1, f2, f3])

    draft.remove(f2)
    expect(draft.files.map((f) => f.id)).toEqual(['u1', 'u3'])

    // Text matches textAtRemoval -> Cmd+Z restores u2 back at index 1.
    expect(draft.undoRemoveAttachment()).toBe(true)
    expect(draft.files.map((f) => f.id)).toEqual(['u1', 'u2', 'u3'])

    // Remove again, then edit text -> Cmd+Z returns false so native text undo runs.
    draft.remove(f1)
    draft.write('keep this text + typed after removal')
    expect(draft.undoRemoveAttachment()).toBe(false)
    expect(draft.files.map((f) => f.id)).toEqual(['u2', 'u3'])

    // Bounded stack obeys MAX_ATTACHMENT_UNDO.
    draft.write('bulk')
    const bulk = Array.from({ length: MAX_ATTACHMENT_UNDO + 3 }, (_, i) =>
      readyFile(makeAttachment(`b-${i}`, `file-${i}.txt`, false, `x${i}`)),
    )
    draft.add(bulk)
    for (const item of bulk) draft.remove(item)
    let restored = 0
    while (draft.undoRemoveAttachment()) restored += 1
    expect(restored).toBe(MAX_ATTACHMENT_UNDO)
  })

  test('Multi-quote (d.cites) stacks, deduplicates, removes individually, and formats cleanly with single-quote compatibility', () => {
    const draft = composerDraft(DRAFT_KEY)
    const q1 = {
      messageId: 'm1',
      authorLabel: 'Claude',
      timestamp: '10:01',
      text: 'First quoted paragraph',
    }
    const q2 = {
      messageId: 'm2',
      authorLabel: 'Vela',
      text: 'Second quoted detail',
    }
    draft.addReplyQuote(q1)
    // Exact duplicate ignored.
    draft.addReplyQuote({ ...q1 })
    draft.addReplyQuote(q2)

    expect(draft.replyQuotes).toHaveLength(2)
    expect(draft.replyQuote?.messageId).toBe('m1')

    const formatted = composeReplyMessages(
      draft.replyQuotes.map((q) => q.text),
      'Please reconcile both.',
    )
    expect(formatted).toBe(
      '> First quoted paragraph\n\n> Second quoted detail\n\nPlease reconcile both.',
    )

    draft.removeReplyQuote(q1)
    expect(draft.replyQuotes.map((q) => q.messageId)).toEqual(['m2'])

    // Single-quote backwards-compatible setter still works.
    draft.setReplyQuote(null)
    expect(draft.replyQuotes).toEqual([])
  })

  test('extractClipboardFiles keeps images when imagesOnly=true and keeps non-images when imagesOnly=false', () => {
    const img = new File(['png'], 'clip.png', { type: 'image/png' })
    const pdf = new File(['pdf'], 'doc.pdf', { type: 'application/pdf' })
    const fakeDt = {
      items: [
        { kind: 'file', getAsFile: () => img },
        { kind: 'file', getAsFile: () => pdf },
      ],
      files: [img, pdf],
    } as unknown as DataTransfer

    expect(extractClipboardFiles(fakeDt, true).map((f) => f.name)).toEqual([
      'clip.png',
    ])
    expect(extractClipboardFiles(fakeDt, false).map((f) => f.name)).toEqual([
      'clip.png',
      'doc.pdf',
    ])
  })
})

describe('Fast Keyboard Cmd+N Launcher and Claude suggestion parser', () => {
  test('Fast launcher builds rows, remembers last engine, wraps spaces, and resolves 1-keystroke direct launch', () => {
    const store = installMockStorage()
    const t = createTranslator('en')
    const snap = makeSnapshot([
      makeTerminal('t1', { cwd: '/repo/alpha' }),
      makeTerminal('t2', { cwd: '/repo/beta' }),
    ])

    const rows = buildFastLauncherRows(snap, t)
    expect(rows.slice(0, 5).map((r) => r.value)).toEqual(
      BUILTIN_FAST_LAUNCHER_AGENTS.filter((a) => !a.isShell).map(
        (a) => a.value,
      ),
    )
    expect(rows.some((r) => r.value === 'template:reviewer')).toBe(true)
    expect(rows.at(-1)?.value).toBe('zsh')

    expect(loadLastFastLauncherEngine()).toBe('claude')
    saveLastFastLauncherEngine('codex')
    expect(store.get(FAST_LAUNCHER_LAST_ENGINE_KEY)).toBe('codex')
    expect(loadLastFastLauncherEngine()).toBe('codex')

    expect(stepSpaceIndex(0, 3, -1)).toBe(2)
    expect(stepSpaceIndex(2, 3, 1)).toBe(0)
    expect(stepSpaceIndex(0, 1, 1)).toBe(0)

    const localSpace = {
      key: 'local:/repo/alpha',
      name: 'alpha',
      machine: null,
      folder: '/repo/alpha',
    }
    const remoteSpace = {
      key: 'remote:box:/srv',
      name: 'srv',
      machine: 'box',
      folder: '/srv',
    }
    const folderlessSpace = {
      key: 'remote:box:nofolder',
      name: 'empty',
      machine: 'box',
      folder: null,
    }
    expect(canUseFastLauncherWorktree(localSpace)).toBe(true)
    expect(canUseFastLauncherWorktree(remoteSpace)).toBe(true)
    expect(canUseFastLauncherWorktree(folderlessSpace)).toBe(false)

    const wtReq = buildFastLauncherRequest({
      agent: 'claude',
      space: localSpace,
      worktree: true,
      worktreeBaseRef: 'origin/main',
      bypassPermissions: true,
    })
    expect(wtReq.intent.worktree).toBe(true)
    expect(wtReq.intent.worktreeBaseRef).toBe('origin/main')
    expect(wtReq.input.worktree).toBe(true)
    expect(wtReq.input.worktreeBaseRef).toBe('origin/main')

    const remoteReq = buildFastLauncherRequest({
      agent: 'claude',
      space: remoteSpace,
      worktree: true,
      worktreeBaseRef: 'release/v2',
    })
    expect(remoteReq.intent.worktree).toBe(true)
    expect(remoteReq.intent.worktreeBaseRef).toBe('release/v2')
    expect(remoteReq.input.worktree).toBe(true)
    expect(remoteReq.input.worktreeBaseRef).toBe('release/v2')

    const folderlessReq = buildFastLauncherRequest({
      agent: 'claude',
      space: folderlessSpace,
      worktree: true,
      worktreeBaseRef: 'main',
    })
    expect(folderlessReq.intent.worktree).toBeUndefined()
    expect(folderlessReq.intent.worktreeBaseRef).toBeUndefined()

    expect(
      resolveDefaultDirectLaunchRequest({
        snapshot: snap,
        defaultAgent: null,
        t,
      }),
    ).toBeNull()
    const direct = resolveDefaultDirectLaunchRequest({
      snapshot: snap,
      defaultAgent: 'codex',
      activeAgentAddress: 't2',
      t,
    })
    expect(direct?.intent.agent).toBe('codex')
    expect(direct?.cwd).toBe('/repo/beta')
  })

  test('extractClaudeSuggestion extracts genuine dim follow-ups and filters status bars, placeholders, and non-dim input', () => {
    expect(
      stripSuggestionInlineMarkdown('Run **`bun test`** on `auth.ts`'),
    ).toBe('Run bun test on auth.ts')

    const valid = [
      'Done updating the parser.',
      '────────────────────────────────────────',
      '❯ \x1b[2mRun bun test and verify the edge cases\x1b[0m',
      '  ? for shortcuts · shift+tab to cycle',
    ].join('\n')
    expect(extractClaudeSuggestion(valid)).toBe(
      'Run bun test and verify the edge cases',
    )

    // Real hc 0.1.23 observe-only attach output (with CAN \x18, 2-byte \x1bH, and CSI cursor positioning)
    const realHcAttach =
      '\x18\x1b[!p\x1b[?25l\x1b[193G\x1bH\x1b[H❯ \x1b[0m\x1b[2mVerify the edge cases with unit tests\x1b[0m\x1b[2;1H  ? for shortcuts'
    expect(extractClaudeSuggestion(realHcAttach)).toBe(
      'Verify the edge cases with unit tests',
    )

    // Non-dim user typed text MUST NOT be treated as a suggestion.
    expect(
      extractClaudeSuggestion('❯ user is already typing something'),
    ).toBeNull()

    // SGR foreground resets (39, 30-37, 91-97, bright 256-color, bright/colored RGB) MUST reset dim!
    expect(
      extractClaudeSuggestion(
        '❯ \x1b[90m \x1b[39mUser typed secret command\x1b[0m',
      ),
    ).toBeNull()
    expect(
      extractClaudeSuggestion(
        '❯ \x1b[38;5;244m \x1b[37mUser typed text\x1b[0m',
      ),
    ).toBeNull()
    expect(
      extractClaudeSuggestion(
        '❯ \x1b[38;5;244m \x1b[38;5;255mBright white user text\x1b[0m',
      ),
    ).toBeNull()
    expect(
      extractClaudeSuggestion(
        '❯ \x1b[38;2;120;120;120m \x1b[38;2;255;255;255mWhite RGB user text\x1b[0m',
      ),
    ).toBeNull()
    expect(
      extractClaudeSuggestion(
        '❯ \x1b[38;2;120;120;120m \x1b[38;2;220;60;60mRed RGB user text\x1b[0m',
      ),
    ).toBeNull()

    // Static placeholder rejected.
    expect(
      extractClaudeSuggestion('❯ \x1b[2mTry "fix lint errors"\x1b[0m'),
    ).toBeNull()

    // Status bar text rejected even if dim.
    expect(
      extractClaudeSuggestion(
        '❯ \x1b[2m? for shortcuts · 42% context left\x1b[0m',
      ),
    ).toBeNull()
  })
})

describe('Cmd+K inline settings toggles and Cmd+Shift+S mark-done jump-next', () => {
  test('buildInlineSettingPaletteItems builds keepOpen toggles that apply live preference updates', () => {
    const prefPatches: Array<Partial<DesktopPreferences>> = []
    const herdrPatches: Array<Partial<HerdrSettings>> = []
    const settings: SettingsState = {
      theme: 'system',
      themePreset: 'vela',
      reducedMotion: false,
      notificationStyle: 'hud',
      notificationsMuted: false,
    } as SettingsState
    const herdrSettings: HerdrSettings = {
      enabled: true,
      socketPath: null,
      machines: [],
      mutedTerminals: [],
      mutedSpaces: [],
      notifyOnTurnComplete: true,
      notifyDedupWithHerdrApp: false,
      bypassPermissionsByDefault: false,
      defaultAgent: null,
    }
    let markDoneCalls = 0

    const items = buildInlineSettingPaletteItems({
      locale: 'en',
      shiftMod: '⇧⌘',
      settings,
      herdrConnected: true,
      herdrSettings,
      markDoneAndJumpNext: () => {
        markDoneCalls += 1
      },
      updatePreferences: (patch) => prefPatches.push(patch),
      updateHerdrSettings: (patch) => herdrPatches.push(patch),
    })

    const byId = new Map(items.map((item) => [item.id, item]))
    expect(byId.get('cmd:mark-done-jump-next')?.shortcut).toBe('⇧⌘S')
    byId.get('cmd:mark-done-jump-next')?.onSelect?.()
    expect(markDoneCalls).toBe(1)

    const reducedMotion = byId.get('setting:reduced-motion')
    expect(reducedMotion?.keepOpen).toBe(true)
    expect(reducedMotion?.inlineControl).toEqual({
      kind: 'toggle',
      checked: false,
      valueLabel: 'Off',
    })
    reducedMotion?.onSelect?.()
    expect(prefPatches.at(-1)).toEqual({ reducedMotion: true })

    const notifSound = byId.get('setting:notification-sounds')
    expect(notifSound?.keepOpen).toBe(true)
    notifSound?.onSelect?.()
    expect(prefPatches.at(-1)).toEqual({ notificationsMuted: true })

    const defaultAgent = byId.get('setting:herdr-default-agent')
    expect(defaultAgent?.keepOpen).toBe(true)
    defaultAgent?.onSelect?.()
    expect(herdrPatches.at(-1)).toEqual({ defaultAgent: 'claude' })

    const bypass = byId.get('setting:herdr-bypass-permissions')
    expect(bypass?.keepOpen).toBe(true)
    bypass?.onSelect?.()
    expect(herdrPatches.at(-1)).toEqual({ bypassPermissionsByDefault: true })
  })

  test('findNextAttentionAfterDone skips current chat and returns null when none remain', () => {
    const snap = makeSnapshot([
      makeTerminal('t1', {
        status: { state: 'blocked', msg: 'Approve?' },
        status_ms: 300,
      }),
      makeTerminal('t2', {
        status: { state: 'idle' },
        turn: 2,
        labels: { 'herdr.seen': '1' },
        status_ms: 200,
      }),
      makeTerminal('t3', {
        status: { state: 'working' },
        status_ms: 100,
      }),
    ])

    expect(findNextAttentionAfterDone(snap, 't1')).toBe('t2')
    expect(findNextAttentionAfterDone(snap, 't2')).toBe('t1')

    const onlyOne = makeSnapshot([
      makeTerminal('t1', {
        status: { state: 'blocked', msg: 'Approve?' },
      }),
    ])
    expect(findNextAttentionAfterDone(onlyOne, 't1')).toBeNull()
  })
})
