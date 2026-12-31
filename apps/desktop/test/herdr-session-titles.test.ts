import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  encodeClaudeCwd,
  encodePiCwd,
} from '../src/main/herdr/parsers/normalize.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import {
  extractSessionTitleForBinding,
  normalizeSessionTitle,
  parsePbtxtTitle,
  unescapePbtxtString,
} from '../src/main/herdr/session-title-extract.ts'
import { HerdrSessionTitleService } from '../src/main/herdr/session-titles.ts'
import {
  HERDR_TITLE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  createTempDirTracker,
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
  makeHerdrExecResult,
} from './support/fixtures.ts'

const dirs = createTempDirTracker()
const UUID_1 = '11111111-2222-4333-8444-555555555555'
const UUID_2 = '22222222-3333-4444-8555-666666666666'
const UUID_3 = '33333333-4444-4555-8666-777777777777'

const makeTempDir = (prefix = 'vela-herdr-titles-') => dirs.makeTempDir(prefix)

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  writeFile(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal(address, {
    title: '',
    argv: ['claude'],
    cwd: '/work/vela',
    pid: 2000,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_001_000,
    ...overrides,
  })
}

function makeLocalIO(homeDir: string, agyDataDir?: string): TranscriptIO {
  return {
    homeDir,
    ...(agyDataDir ? { agyDataDir } : {}),
    isLocal: (on) => on === null,
    readLines: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
    readLocalFile: async () => null,
    exec: async () => ({ code: 1, stdout: '', stderr: '' }),
  }
}

function makeRemoteIO(
  homeDir: string,
  files: Record<string, string>,
): { io: TranscriptIO; readCalls: string[] } {
  const readCalls: string[] = []
  const io: TranscriptIO = {
    homeDir,
    isLocal: (on) => on === null,
    async readLines({ path: relPath, offset, limit }) {
      readCalls.push(relPath)
      const content = files[relPath]
      if (content === undefined) throw new Error(`ENOENT: ${relPath}`)
      const all = content.replace(/\n$/, '').split('\n')
      if (!content) return { text: '', first: 1, last: 0, lines: 0 }
      const start = Math.max(1, offset)
      const slice = all.slice(start - 1, start - 1 + limit)
      return {
        text: slice.length ? `${slice.join('\n')}\n` : '',
        first: start,
        last: slice.length ? start + slice.length - 1 : start - 1,
        lines: all.length,
      }
    },
    readLocalFile: async () => null,
    exec: async () => ({ code: 1, stdout: '', stderr: '' }),
  }
  return { io, readCalls }
}

const extractFileTitle = (
  engine: 'agy' | 'claude' | 'pi' | 'codex',
  filePath: string,
  io: TranscriptIO,
  opts: {
    on?: string | null
    source?: 'lock' | 'label' | 'pid' | 'manual'
    sessionId?: string
  } = {},
) =>
  extractSessionTitleForBinding({
    binding: {
      kind: 'file',
      engine,
      sessionId: opts.sessionId ?? UUID_1,
      path: filePath,
      source: opts.source ?? 'label',
    },
    on: opts.on ?? null,
    io,
  })

function createTitleServiceHarness(opts: {
  terminals: HerdrTerminal[]
  io: TranscriptIO
  snapshotOverrides?: Partial<HerdrSnapshot>
  onTitles?: () => void
}) {
  let snapshot = makeBaseSnapshot(opts.terminals, {
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'default',
    features: [],
    ...opts.snapshotOverrides,
  })
  const service = new HerdrSessionTitleService({
    client: {
      getSnapshot: () => snapshot,
      fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
      machineExec: async () => makeHerdrExecResult({ code: 1 }),
      setSessionTitles: (next) => {
        opts.onTitles?.()
        snapshot = { ...snapshot, sessionTitles: { ...next } }
      },
    },
    io: opts.io,
    maxConcurrency: 2,
  })
  return {
    service,
    getSnapshot: () => snapshot,
    updateTerminals: (fn: (t: HerdrTerminal) => HerdrTerminal) => {
      snapshot = { ...snapshot, terminals: snapshot.terminals.map(fn) }
      return snapshot
    },
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(() => {
  dirs.cleanup()
})

describe('Herdr session title parsing and normalization', () => {
  test('unescapes protobuf text-format ASCII escapes and multi-byte UTF-8 octal sequences', () => {
    // \344\270\255\346\226\207 = "中文"
    expect(
      unescapePbtxtString(
        '\\344\\270\\255\\346\\226\\207 \\"sidebar\\"\\\\fix\\nline2',
      ),
    ).toBe('中文 "sidebar"\\fix\nline2')
    expect(unescapePbtxtString('Mix \\x41\\x42 \\u4e2d')).toBe('Mix AB 中')
    expect(
      parsePbtxtTitle(
        'id: "abc"\ntitle: "\\344\\270\\255\\346\\226\\207\\346\\240\\207\\351\\242\\230"\nupdated_ms: 123\n',
      ),
    ).toBe('中文标题')
  })

  test('normalizes markdown noise, control chars, whitespace, and caps at 80 chars without splitting emoji', () => {
    expect(
      normalizeSessionTitle('##  **Fix** `auth`\n\trefresh   race\x00 '),
    ).toBe('Fix auth refresh race')
    expect(normalizeSessionTitle('> -   Investigate `herdr` titles')).toBe(
      'Investigate herdr titles',
    )
    const long = `${'a'.repeat(78)}🚀extra`
    const capped = normalizeSessionTitle(long)!
    expect(capped.endsWith('…')).toBe(true)
    expect(capped.length).toBeLessThanOrEqual(80)
    // Must not leave a lone high surrogate before '…'.
    expect(capped.charCodeAt(capped.length - 2)).not.toBeGreaterThanOrEqual(
      0xd800,
    )
  })
})

describe('Per-engine session title extraction', () => {
  test('agy reads .pbtxt title (local & remote) and falls back to first USER_INPUT', async () => {
    const root = makeTempDir()
    const agyData = path.join(root, 'agy-data')
    const txPath = path.join(
      agyData,
      'brain',
      UUID_1,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    const pbtxtPath = path.join(agyData, 'annotations', `${UUID_1}.pbtxt`)
    writeFile(
      txPath,
      `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nRefactor Herdr sidebar\n</USER_REQUEST>' })}\n`,
    )
    const io = makeLocalIO(root, agyData)

    // Without .pbtxt -> falls back to USER_INPUT.
    expect(await extractFileTitle('agy', txPath, io, { source: 'lock' })).toBe(
      'Refactor Herdr sidebar',
    )

    // With .pbtxt -> prefers .pbtxt title (including UTF-8 octal Chinese!).
    writeFile(
      pbtxtPath,
      'title: "\\344\\274\\230\\345\\214\\226 Herdr \\344\\276\\247\\350\\276\\271\\346\\240\\217"\n',
    )
    expect(await extractFileTitle('agy', txPath, io, { source: 'lock' })).toBe(
      '优化 Herdr 侧边栏',
    )

    // Remote .pbtxt via file.read.
    const remote = makeRemoteIO('/home/dev', {
      [`.gemini/antigravity-cli/annotations/${UUID_1}.pbtxt`]:
        'title: "Remote Agy Session"\n',
    })
    expect(
      await extractFileTitle(
        'agy',
        `.gemini/antigravity-cli/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
        remote.io,
        { on: 'buildbox' },
      ),
    ).toBe('Remote Agy Session')
  })

  test('claude prioritizes latest custom-title > latest summary > first user across head and tail', async () => {
    const home = makeTempDir()
    const cwd = '/work/vela'
    const claudePath = path.join(
      home,
      '.claude',
      'projects',
      encodeClaudeCwd(cwd),
      `${UUID_1}.jsonl`,
    )
    const io = makeLocalIO(home)
    const padding = 'x'.repeat(20_000)
    const headRows = [
      {
        type: 'user',
        message: { role: 'user', content: 'Initial prompt question' },
      },
      { type: 'assistant', message: { role: 'assistant', content: padding } },
    ]

    // First user only.
    writeJsonl(claudePath, headRows)
    expect(await extractFileTitle('claude', claudePath, io)).toBe(
      'Initial prompt question',
    )

    // Append summary at tail (> 16 KiB into file) -> summary beats first user.
    writeJsonl(claudePath, [
      ...headRows,
      { type: 'summary', summary: 'Old summary' },
      { type: 'summary', summary: 'Latest summary title' },
    ])
    expect(await extractFileTitle('claude', claudePath, io)).toBe(
      'Latest summary title',
    )

    // Append custom-title at tail -> latest custom-title beats summary.
    writeJsonl(claudePath, [
      ...headRows,
      { type: 'summary', summary: 'Latest summary title' },
      { type: 'custom-title', customTitle: 'First custom name' },
      { type: 'custom-title', customTitle: 'Final custom name' },
    ])
    expect(await extractFileTitle('claude', claudePath, io)).toBe(
      'Final custom name',
    )
  })

  test('pi prioritizes latest session_info.name > first user message', async () => {
    const home = makeTempDir()
    const piPath = path.join(
      home,
      '.pi',
      'agent',
      'sessions',
      encodePiCwd('/work/vela'),
      `2026-12-18_${UUID_1}.jsonl`,
    )
    const io = makeLocalIO(home)
    const piHead = [
      { type: 'session', id: UUID_1 },
      {
        type: 'message',
        message: { role: 'user', content: 'Inspect diff parser' },
      },
    ]

    writeJsonl(piPath, piHead)
    expect(await extractFileTitle('pi', piPath, io)).toBe('Inspect diff parser')

    writeJsonl(piPath, [
      ...piHead,
      { type: 'session_info', name: 'Draft name' },
      { type: 'session_info', name: 'Pi Final Title' },
    ])
    expect(await extractFileTitle('pi', piPath, io)).toBe('Pi Final Title')
  })

  test('codex looks up latest thread_name in session_index.jsonl and falls back to rollout user prompt', async () => {
    const home = makeTempDir()
    const rolloutPath = path.join(
      home,
      '.codex',
      'sessions',
      '2026',
      '12',
      '18',
      `rollout-2026-12-18-${UUID_1}.jsonl`,
    )
    const indexPath = path.join(home, '.codex', 'session_index.jsonl')
    const io = makeLocalIO(home)

    writeJsonl(rolloutPath, [
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<environment_context><cwd>/work</cwd></environment_context>',
            },
          ],
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: 'Fix optimistic scroll jump',
        },
      },
    ])

    // Without index entry -> falls back to rollout prompt (ignoring environment_context).
    expect(
      await extractFileTitle('codex', rolloutPath, io, { source: 'pid' }),
    ).toBe('Fix optimistic scroll jump')

    // With session_index.jsonl -> picks latest thread_name for matching id.
    writeJsonl(indexPath, [
      { id: UUID_2, thread_name: 'Unrelated thread' },
      { id: UUID_1, thread_name: 'Early Codex name' },
      { id: UUID_1, thread_name: 'Updated Codex thread' },
    ])
    expect(
      await extractFileTitle('codex', rolloutPath, io, { source: 'pid' }),
    ).toBe('Updated Codex thread')

    // Remote codex session_index.jsonl lookup via file.read.
    const remote = makeRemoteIO('/home/dev', {
      '.codex/session_index.jsonl': `${[
        JSON.stringify({ id: UUID_2, thread_name: 'Other' }),
        JSON.stringify({ id: UUID_1, thread_name: 'Remote Codex Title' }),
      ].join('\n')}\n`,
    })
    expect(
      await extractFileTitle(
        'codex',
        `.codex/sessions/2026/12/18/rollout-2026-12-18-${UUID_1}.jsonl`,
        remote.io,
        { on: 'buildbox' },
      ),
    ).toBe('Remote Codex Title')
  })

  test('local and remote vela-rpc resolve session titles via daemon callback or remote vela sessions read', async () => {
    const home = makeTempDir()
    const io = makeLocalIO(home)
    expect(
      await extractSessionTitleForBinding({
        binding: {
          kind: 'vela-rpc',
          engine: 'vela',
          sessionId: 'sess-vela-1',
          source: 'label',
        },
        on: null,
        io,
        fetchVelaSessionTitle: async (id) =>
          id === 'sess-vela-1' ? '  Vela CLI Session  ' : undefined,
      }),
    ).toBe('Vela CLI Session')

    const seenArgv: string[][] = []
    const remoteIo: TranscriptIO = {
      homeDir: home,
      isLocal: (on) => on === null,
      readLines: async () => {
        throw new Error('unexpected readLines')
      },
      readLocalFile: async () => null,
      async exec({ on, argv }) {
        expect(on).toBe('buildbox')
        seenArgv.push(argv)
        return {
          code: 0,
          stdout: JSON.stringify({
            session: {
              id: 'sess-remote-1',
              title: '##  **Remote** `Vela`  Title\n',
            },
            messages: [],
          }),
          stderr: '',
        }
      },
    }
    expect(
      await extractSessionTitleForBinding({
        binding: {
          kind: 'vela-rpc',
          engine: 'vela',
          sessionId: 'sess-remote-1',
          source: 'label',
        },
        on: 'buildbox',
        io: remoteIo,
      }),
    ).toBe('Remote Vela Title')
    expect(seenArgv).toEqual([
      [
        'vela',
        'sessions',
        'read',
        'sess-remote-1',
        '--recent',
        '--limit',
        '1',
        '--json',
      ],
    ])
  })
})

describe('HerdrSessionTitleService caching, invalidation, concurrency, and skips', () => {
  test('caches settled turns, refreshes on turn <= 2, enforces maxConcurrency, and skips shells/processes/renamed terminals', async () => {
    const home = makeTempDir()
    let activeProbes = 0
    let maxObservedConcurrency = 0
    const readCountByPath = new Map<string, number>()

    const files: Record<string, string> = {
      [`.claude/projects/-work-vela/${UUID_1}.jsonl`]: `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Turn 0 title' } })}\n`,
      [`.claude/projects/-work-vela/${UUID_2}.jsonl`]: `${JSON.stringify({ type: 'summary', summary: 'Second agent title' })}\n`,
      [`.claude/projects/-work-vela/${UUID_3}.jsonl`]: `${JSON.stringify({ type: 'summary', summary: 'Third agent title' })}\n`,
    }

    const remote = makeRemoteIO(home, files)
    const io: TranscriptIO = {
      ...remote.io,
      async readLines(params) {
        activeProbes++
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeProbes)
        readCountByPath.set(
          params.path,
          (readCountByPath.get(params.path) ?? 0) + 1,
        )
        await new Promise((r) => setTimeout(r, 15))
        activeProbes--
        return remote.io.readLines(params)
      },
    }

    const harness = createTitleServiceHarness({
      io,
      snapshotOverrides: {
        herdrAppAvailable: true,
        docs: {
          box: {
            machine: 'box',
            version: 1,
            spaces: [
              {
                id: 's1',
                name: 'app',
                folder: '/work/vela',
                tabs: [
                  {
                    id: 'tab1',
                    name: 'main',
                    terminals: ['box/t-pane-renamed'],
                    panes: {
                      'box/t-pane-renamed': {
                        paneId: 'p1',
                        title: 'Renamed in Herdr',
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      terminals: [
        makeTerminal('box/t1', {
          turn: 0,
          labels: { 'vela.session': `claude:id:${UUID_1}` },
        }),
        makeTerminal('box/t2', {
          turn: 3,
          labels: { 'vela.session': `claude:id:${UUID_2}` },
        }),
        makeTerminal('box/t3', {
          turn: 4,
          labels: { 'vela.session': `claude:id:${UUID_3}` },
        }),
        // Must skip: shell, non-AI process, explicit vela.title, explicit Herdr.app pane.title.
        makeTerminal('box/t-shell', {
          engine: 'zsh',
          argv: ['/bin/zsh'],
          status: null,
        }),
        makeTerminal('box/t-proc', {
          engine: 'nr',
          argv: ['node', '/bin/nr'],
          status: null,
        }),
        makeTerminal('box/t-renamed', {
          labels: {
            'vela.session': `claude:id:${UUID_1}`,
            [HERDR_TITLE_LABEL]: 'Custom Name',
          },
        }),
        makeTerminal('box/t-pane-renamed', {
          labels: { 'vela.session': `claude:id:${UUID_2}` },
        }),
      ],
    })

    harness.service.observeSnapshot(harness.getSnapshot())
    await flushMicrotasks(12)

    expect(maxObservedConcurrency).toBeLessThanOrEqual(2)
    expect(harness.getSnapshot().sessionTitles).toEqual({
      'box/t1': 'Turn 0 title',
      'box/t2': 'Second agent title',
      'box/t3': 'Third agent title',
    })
    // Re-observing the same snapshot performs ZERO additional reads.
    const countAfterFirst = new Map(readCountByPath)
    harness.service.observeSnapshot(harness.getSnapshot())
    await flushMicrotasks(4)
    expect(readCountByPath).toEqual(countAfterFirst)

    // Advancing turn from 3 -> 6 on box/t2 stays settled (ZERO re-reads!).
    harness.service.observeSnapshot(
      harness.updateTerminals((t) =>
        t.address === 'box/t2' ? { ...t, turn: 6 } : t,
      ),
    )
    await flushMicrotasks(4)
    expect(
      readCountByPath.get(`.claude/projects/-work-vela/${UUID_2}.jsonl`),
    ).toBe(countAfterFirst.get(`.claude/projects/-work-vela/${UUID_2}.jsonl`))

    // Advancing turn from 0 -> 1 on box/t1 DOES refresh title (picks up new summary!).
    files[`.claude/projects/-work-vela/${UUID_1}.jsonl`] +=
      `${JSON.stringify({ type: 'summary', summary: 'Turn 1 refined title' })}\n`
    harness.service.observeSnapshot(
      harness.updateTerminals((t) =>
        t.address === 'box/t1' ? { ...t, turn: 1 } : t,
      ),
    )
    await flushMicrotasks(6)
    expect(harness.getSnapshot().sessionTitles['box/t1']).toBe(
      'Turn 1 refined title',
    )

    harness.service.dispose()
  })

  test('refreshes turn=1 empty cache when status settles working -> idle or notifyBinding arrives, and rejects remote path traversal', async () => {
    const home = makeTempDir()
    const relA = `.claude/projects/-work-vela/${UUID_1}.jsonl`
    const relB = `.claude/projects/-work-vela/${UUID_2}.jsonl`
    const files: Record<string, string> = {}
    const remote = makeRemoteIO(home, files)

    // Defense-in-depth: remote path traversal rejected BEFORE calling io.readLines.
    expect(
      await extractFileTitle('claude', '../../etc/passwd', remote.io, {
        on: 'box',
        source: 'manual',
      }),
    ).toBeUndefined()
    expect(remote.readCalls).toEqual([])

    const harness = createTitleServiceHarness({
      io: remote.io,
      terminals: [
        makeTerminal('box/t-settle', {
          turn: 1,
          status: { state: 'working', app: 'claude' },
          labels: { 'vela.session': `claude:id:${UUID_1}` },
        }),
        makeTerminal('box/t-notify', {
          turn: 1,
          status: { state: 'working', app: 'claude' },
          labels: { 'vela.session': `claude:id:${UUID_2}` },
        }),
      ],
    })

    // Initial probe at turn=1 while working finds no file yet -> caches undefined under `:1:w`.
    harness.service.observeSnapshot(harness.getSnapshot())
    await flushMicrotasks(6)
    expect(harness.getSnapshot().sessionTitles).toEqual({})

    // Both transcripts now flush to disk while turn is STILL 1.
    files[relA] =
      `${JSON.stringify({ type: 'summary', summary: 'Settled Turn 1 Title' })}\n`
    files[relB] =
      `${JSON.stringify({ type: 'summary', summary: 'Notified Turn 1 Title' })}\n`

    // Path A: status transitions working -> idle at turn=1 -> re-probes once and picks up title!
    harness.service.observeSnapshot(
      harness.updateTerminals((t) =>
        t.address === 'box/t-settle'
          ? { ...t, status: { state: 'idle', app: 'claude' } }
          : t,
      ),
    )
    await flushMicrotasks(6)
    expect(harness.getSnapshot().sessionTitles['box/t-settle']).toBe(
      'Settled Turn 1 Title',
    )

    // Path B: notifyBinding while still `working` at turn=1 DOES NOT skip cached `undefined` -> extracts title!
    const notifyTerm = harness
      .getSnapshot()
      .terminals.find((t) => t.address === 'box/t-notify')!
    harness.service.notifyBinding(notifyTerm, {
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_2,
      path: relB,
      source: 'label',
    })
    await flushMicrotasks(6)
    expect(harness.getSnapshot().sessionTitles['box/t-notify']).toBe(
      'Notified Turn 1 Title',
    )

    harness.service.dispose()
  })

  test('coalesces burst title broadcasts and shares remote codex session_index.jsonl reads across terminals', async () => {
    const home = makeTempDir()
    const uuids = Array.from(
      { length: 6 },
      (_, i) => `11111111-2222-4333-8444-55555555550${i}`,
    )
    const indexLines = uuids
      .map((id, i) => JSON.stringify({ id, thread_name: `Codex Task ${i}` }))
      .join('\n')
    const remote = makeRemoteIO(home, {
      '.codex/session_index.jsonl': `${indexLines}\n`,
    })
    const io: TranscriptIO = {
      ...remote.io,
      async exec({ argv }) {
        const pattern = argv.at(-1) ?? ''
        const id = uuids.find((u) => pattern.includes(u))
        if (id) {
          return {
            code: 0,
            stdout: `.codex/sessions/2026/12/18/rollout-2026-12-18-${id}.jsonl\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    }
    let broadcasts = 0
    const harness = createTitleServiceHarness({
      io,
      onTitles: () => {
        broadcasts += 1
      },
      terminals: uuids.map((id, i) =>
        makeTerminal(`box/t-${i}`, {
          engine: 'codex',
          turn: 3,
          labels: { 'vela.session': `codex:id:${id}` },
          argv: ['codex'],
          status: { state: 'idle', app: 'codex' },
        }),
      ),
    })
    try {
      harness.service.observeSnapshot(harness.getSnapshot())
      await flushMicrotasks(10)
      expect(Object.keys(harness.getSnapshot().sessionTitles)).toHaveLength(6)
      expect(harness.getSnapshot().sessionTitles['box/t-0']).toBe(
        'Codex Task 0',
      )
      expect(harness.getSnapshot().sessionTitles['box/t-5']).toBe(
        'Codex Task 5',
      )
      expect(remote.readCalls).toEqual(['.codex/session_index.jsonl'])
      expect(broadcasts).toBeLessThanOrEqual(2)
    } finally {
      harness.service.dispose()
    }
  })
})
