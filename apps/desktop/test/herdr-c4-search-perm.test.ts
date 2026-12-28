import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import { clientEnv } from '../../../test/support/loopback.ts'
import { ensurePiTelemetryExtensionFile } from '../src/main/herdr/adapters/pi/telemetry-extension.ts'
import { getHerdrApproval } from '../src/main/herdr/approval-service.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import type { SessionBinding } from '../src/main/herdr/parsers/types.ts'
import {
  type HerdrPermissionClient,
  HerdrPermissionService,
  inspectTerminalPermissionState,
  permissionTierFromArgv,
} from '../src/main/herdr/permission-service.ts'
import { DEFAULT_HERDR_SETTINGS } from '../src/main/herdr/preferences.ts'
import {
  isPythonUnavailable,
  isPythonUnavailableError,
  normalizeRemoteTranscriptPath,
} from '../src/main/herdr/remote-probe/exec.ts'
import { createPerIoHostCache } from '../src/main/herdr/remote-probe/host-cache.ts'
import { PYTHON_OPEN_SAFE_HELPER } from '../src/main/herdr/remote-probe/scripts.ts'
import { resolveHerdrSocket } from '../src/main/herdr/socket.ts'
import {
  extractChatMessagesFromRecord,
  extractSnippetForTerms,
  findNewestMatchInIndexed,
  foldSearchText,
  HerdrTranscriptSearchService,
  tokenizeSearchQuery,
} from '../src/main/herdr/transcript-search.ts'
import {
  shouldSearchAgentChats,
  splitHighlightSpans,
} from '../src/renderer/frame/palette-agent-search.tsx'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptSearchHit,
} from '../src/shared/herdr.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_700_000_050_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/vela',
    },
    first_message: null,
    template: null,
    identity: 'id-t1',
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
}

async function waitFor<T>(
  predicate: () =>
    | Promise<T | false | null | undefined>
    | T
    | false
    | null
    | undefined,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

describe('Slice C4 Group 1: Cross-host Herdr transcript search + snippet/highlight', () => {
  test('foldSearchText, tokenizeSearchQuery, snippet extraction, and splitHighlightSpans handle case, diacritics, CJK, and newest match', () => {
    expect(foldSearchText('Café Résumé')).toBe('cafe resume')
    expect(tokenizeSearchQuery('  Café   deploy ')).toEqual(['cafe', 'deploy'])
    expect(tokenizeSearchQuery('a')).toEqual([])
    expect(tokenizeSearchQuery('权')).toEqual(['权'])

    expect(shouldSearchAgentChats('')).toBe(false)
    expect(shouldSearchAgentChats('a')).toBe(false)
    expect(shouldSearchAgentChats('ab')).toBe(true)
    expect(shouldSearchAgentChats('搜')).toBe(true)

    const extracted = extractChatMessagesFromRecord('claude', {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Deployed Café build successfully.' }],
      },
    })
    expect(extracted).toHaveLength(1)
    expect(foldSearchText(extracted[0]!.text)).toContain('cafe')

    const indexed = [
      {
        role: 'user' as const,
        text: 'older token mention here',
        folded: 'older token mention here',
      },
      {
        role: 'assistant' as const,
        text: 'newest TOKEN summary for deploy',
        folded: 'newest token summary for deploy',
      },
    ]
    const newest = findNewestMatchInIndexed(indexed, ['token'])
    expect(newest?.role).toBe('assistant')
    expect(newest?.snippet).toContain('newest TOKEN summary')

    const longRaw = `${'prefix '.repeat(30)}CRITICAL_BUG_MARKER${' suffix'.repeat(30)}`
    const snippet = extractSnippetForTerms(
      longRaw,
      foldSearchText(longRaw),
      ['critical_bug_marker'],
      60,
    )
    expect(snippet).toContain('CRITICAL_BUG_MARKER')
    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)

    const spans = splitHighlightSpans('Check Alpha and alpha metrics', 'alpha')
    expect(spans.filter((s) => s.match).map((s) => s.text)).toEqual([
      'Alpha',
      'alpha',
    ])
    // Offsets are strictly increasing for stable React keys.
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i]!.offset).toBeGreaterThan(spans[i - 1]!.offset)
    }

    // Diacritic-folded highlighting highlights both NFC ("Café") and NFD ("Cafe\u0301") matches.
    const cafeNfc = splitHighlightSpans('Deployed Café gateway', 'cafe')
    expect(cafeNfc.filter((s) => s.match).map((s) => s.text)).toEqual(['Café'])
    const cafeNfd = splitHighlightSpans('Deployed Cafe\u0301 gateway', 'cafe')
    expect(cafeNfd.filter((s) => s.match).map((s) => s.text)).toEqual([
      'Cafe\u0301',
    ])
  })

  test('searches across local, remote (real python3 + hostile query + symlink/hardlink rejection + POSIX fallback), and vela-rpc transcripts', async () => {
    const localHome = makeTempDir('vela-c4-local-')
    const remoteHome = makeTempDir('vela-c4-remote-')

    const localClaudeDir = join(localHome, '.claude', 'projects', 'vela')
    mkdirSync(localClaudeDir, { recursive: true })
    const localClaudePath = join(localClaudeDir, 's-local.jsonl')
    writeFileSync(
      localClaudePath,
      `${[
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Investigate OAuth token refresh' },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'Fixed OAuth refresh race in Café gateway and 权限校验.',
              },
            ],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // Remote transcript + symlink trap + hardlink trap under remoteHome
    const remotePiDir = join(remoteHome, '.pi', 'agent', 'sessions', 'srv')
    mkdirSync(remotePiDir, { recursive: true })
    const remotePiPath = join(remotePiDir, 'remote-pi.jsonl')
    writeFileSync(
      remotePiPath,
      `${[
        JSON.stringify({
          type: 'message',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'Remote GPU cluster hit OAuth refresh timeout $(echo INJECTED); rm -rf /',
              },
            ],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )
    const remoteSecret = join(remoteHome, 'secret-outside.jsonl')
    writeFileSync(remoteSecret, '{"text":"OAuth SECRET_OUTSIDE"}\n', 'utf8')
    const remoteSym = join(remotePiDir, 'sym-trap.jsonl')
    symlinkSync(remoteSecret, remoteSym)
    const remoteHardSrc = join(remotePiDir, 'hard-a.jsonl')
    writeFileSync(remoteHardSrc, '{"text":"OAuth HARDLINK_TRAP"}\n', 'utf8')
    const remoteHard = join(remotePiDir, 'hard-b.jsonl')
    linkSync(remoteHardSrc, remoteHard)

    const localTerm = makeTerminal({
      address: 't-local',
      machine: null,
      engine: 'claude',
      title: 'Local Gateway',
      cwd: '/workspace/vela',
      status_ms: 2000,
    })
    const remoteTerm = makeTerminal({
      address: 'gpu-box/t-remote',
      machine: 'gpu-box',
      engine: 'pi',
      title: 'GPU Trainer',
      cwd: '/srv/ml',
      foreground: { pid: 102, name: 'pi', argv: ['pi'], cwd: '/srv/ml' },
      status_ms: 3000,
    })
    const remoteSymTerm = makeTerminal({
      address: 'gpu-box/t-sym',
      machine: 'gpu-box',
      engine: 'pi',
      title: 'Symlink Trap',
      cwd: '/srv/ml',
      status_ms: 2500,
    })
    const remoteHardTerm = makeTerminal({
      address: 'gpu-box/t-hard',
      machine: 'gpu-box',
      engine: 'pi',
      title: 'Hardlink Trap',
      cwd: '/srv/ml',
      status_ms: 2400,
    })
    const velaTerm = makeTerminal({
      address: 't-vela',
      machine: null,
      engine: 'vela',
      title: 'Vela Helper',
      cwd: '/workspace/vela',
      status_ms: 1500,
    })

    const bindings = new Map<string, SessionBinding>([
      [
        't-local',
        {
          kind: 'file',
          engine: 'claude',
          path: localClaudePath,
          sessionId: '11111111-2222-4333-8444-555555555555',
        },
      ],
      [
        'gpu-box/t-remote',
        {
          kind: 'file',
          engine: 'pi',
          path: remotePiPath,
          sessionId: '22222222-2222-4333-8444-555555555555',
        },
      ],
      [
        'gpu-box/t-sym',
        {
          kind: 'file',
          engine: 'pi',
          path: remoteSym,
          sessionId: '33333333-2222-4333-8444-555555555555',
        },
      ],
      [
        'gpu-box/t-hard',
        {
          kind: 'file',
          engine: 'pi',
          path: remoteHard,
          sessionId: '44444444-2222-4333-8444-555555555555',
        },
      ],
      [
        't-vela',
        {
          kind: 'vela-rpc',
          engine: 'vela',
          sessionId: 'vela-session-1',
        },
      ],
    ])

    let forceMissingPython = false
    const execArgsSeen: string[][] = []
    const pyBin = Bun.which('python3')

    const snapshot: HerdrSnapshot = {
      ...makeSnapshot([
        localTerm,
        remoteTerm,
        remoteSymTerm,
        remoteHardTerm,
        velaTerm,
      ]),
      machines: [
        {
          name: 'gpu-box',
          host: 'gpu-box.internal',
          state: 'connected',
          version: '0.1.23',
        },
      ],
    }
    const service = new HerdrTranscriptSearchService({
      homeDir: localHome,
      client: {
        getSnapshot: () => snapshot,
        fileRead: async () => ({
          content: '',
          total_lines: 0,
          lines_returned: 0,
        }),
        machineExec: async ({ argv }) => {
          execArgsSeen.push([...argv])
          if (forceMissingPython && argv[0] === 'python3') {
            return {
              stdout: '',
              stderr: 'not found',
              code: 127,
              timed_out: false,
              truncated: false,
            }
          }
          const bin = argv[0] === 'python3' && pyBin ? pyBin : argv[0]!
          const res = spawnSync(bin, argv.slice(1), {
            env: { ...process.env, HOME: remoteHome },
            encoding: 'utf8',
            timeout: 5_000,
          })
          return {
            stdout: res.stdout ?? '',
            stderr: res.stderr ?? '',
            code: res.status ?? 1,
            timed_out: false,
            truncated: false,
          }
        },
      },
      resolveActiveBinding: async (address) => {
        const b = bindings.get(address)
        return b ? { binding: b } : null
      },
      getTranscript: async (address) => ({
        terminal: address,
        binding: bindings.get(address) ?? { kind: 'unbound', engine: 'vela' },
        messages: [
          {
            id: 'vm-1',
            role: 'assistant',
            text: 'Vela RPC also documented the OAuth refresh contract.',
            at: '2026-12-25T00:00:00Z',
          },
        ],
        totalLines: 1,
        hasEarlier: false,
      }),
    })

    try {
      // 1. Cross-host search finds local + remote (1-RTT python3) + vela-rpc, NEVER symlink/hardlink traps!
      const res = await service.search({ query: 'oauth refresh', limit: 20 }, 1)
      const addrs = res.hits.map((h) => h.terminal)
      expect(addrs).toContain('t-local')
      expect(addrs).toContain('t-vela')
      if (pyBin) {
        expect(addrs).toContain('gpu-box/t-remote')
      }
      expect(addrs).not.toContain('gpu-box/t-sym')
      expect(addrs).not.toContain('gpu-box/t-hard')
      const remoteHit = res.hits.find((h) => h.terminal === 'gpu-box/t-remote')
      if (pyBin) {
        expect(remoteHit?.machine).toBe('gpu-box')
        expect(remoteHit?.workspace).toBe('ml')
        expect(remoteHit?.snippet).toContain('OAuth refresh')
      }

      // 2. Hostile shell-metacharacter query matches literally with ZERO shell execution!
      if (pyBin) {
        const hostileRes = await service.search(
          { query: '$(echo INJECTED); rm -rf /', limit: 10 },
          1,
        )
        expect(hostileRes.hits.map((h) => h.terminal)).toEqual([
          'gpu-box/t-remote',
        ])
        expect(
          execArgsSeen.every(
            (argv) => argv[0] === 'python3' && argv[1] === '-c',
          ),
        ).toBe(true)
      }

      // 3. CJK 1-char & diacritic folding match locally.
      const cjkRes = await service.search({ query: '权', limit: 10 }, 1)
      expect(cjkRes.hits.map((h) => h.terminal)).toEqual(['t-local'])
      const cafeRes = await service.search({ query: 'cafe', limit: 10 }, 1)
      expect(cafeRes.hits.map((h) => h.terminal)).toEqual(['t-local'])

      // 4. POSIX fallback when python3 is unavailable (exit 127).
      forceMissingPython = true
      const fallbackRes = await service.search(
        { query: 'gpu cluster', limit: 10 },
        1,
      )
      expect(fallbackRes.hits.map((h) => h.terminal)).toEqual([
        'gpu-box/t-remote',
      ])
    } finally {
      service.dispose()
    }
  }, 20_000)

  test('remote search accepts real home-relative, tilde, and symlinked-$HOME paths across python3 and POSIX fallback while blocking traversal', async () => {
    const localHome = makeTempDir('vela-c4-local-rel-')
    const realRemoteHome = makeTempDir('vela-c4-real-home-')
    const symParent = makeTempDir('vela-c4-sym-parent-')
    const symRemoteHome = join(symParent, 'home-link')
    symlinkSync(realRemoteHome, symRemoteHome)

    const piDir = join(realRemoteHome, '.pi', 'agent', 'sessions', 'srv')
    mkdirSync(piDir, { recursive: true })
    const fileName = 'rel-pi.jsonl'
    writeFileSync(
      join(piDir, fileName),
      `${JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: 'Remote home-relative binding needle match.',
            },
          ],
        },
      })}\n`,
      'utf8',
    )

    const tHomeRel = makeTerminal({
      address: 'gpu-box/t-homerel',
      machine: 'gpu-box',
      engine: 'pi',
      title: 'Home Relative Pi',
      cwd: '/srv/ml',
      foreground: { pid: 201, name: 'pi', argv: ['pi'], cwd: '/srv/ml' },
    })
    const tTilde = makeTerminal({
      address: 'gpu-box/t-tilde',
      machine: 'gpu-box',
      engine: 'pi',
      title: 'Tilde Pi',
      cwd: '/srv/ml',
      foreground: { pid: 202, name: 'pi', argv: ['pi'], cwd: '/srv/ml' },
    })
    const tSymHomeAbs = makeTerminal({
      address: 'gpu-box/t-symhome',
      machine: 'gpu-box',
      engine: 'pi',
      title: 'Symlink Home Pi',
      cwd: '/srv/ml',
      foreground: { pid: 203, name: 'pi', argv: ['pi'], cwd: '/srv/ml' },
    })
    const tTraversal = makeTerminal({
      address: 'gpu-box/t-trav',
      machine: 'gpu-box',
      engine: 'pi',
      title: 'Traversal Trap',
      cwd: '/srv/ml',
      foreground: { pid: 204, name: 'pi', argv: ['pi'], cwd: '/srv/ml' },
    })

    const bindings = new Map<string, SessionBinding>([
      [
        'gpu-box/t-homerel',
        {
          kind: 'file',
          engine: 'pi',
          path: `.pi/agent/sessions/srv/${fileName}`,
          sessionId: '55555555-2222-4333-8444-555555555555',
        },
      ],
      [
        'gpu-box/t-tilde',
        {
          kind: 'file',
          engine: 'pi',
          path: `~/.pi/agent/sessions/srv/${fileName}`,
          sessionId: '66666666-2222-4333-8444-555555555555',
        },
      ],
      [
        'gpu-box/t-symhome',
        {
          kind: 'file',
          engine: 'pi',
          path: `${symRemoteHome}/.pi/agent/sessions/srv/${fileName}`,
          sessionId: '77777777-2222-4333-8444-555555555555',
        },
      ],
      [
        'gpu-box/t-trav',
        {
          kind: 'file',
          engine: 'pi',
          path: `~/.pi/agent/sessions/../../etc/passwd`,
          sessionId: '88888888-2222-4333-8444-555555555555',
        },
      ],
    ])

    const pyBin = Bun.which('python3')
    let forceMissingPython = false
    const snapshot: HerdrSnapshot = {
      ...makeSnapshot([tHomeRel, tTilde, tSymHomeAbs, tTraversal]),
      machines: [
        {
          name: 'gpu-box',
          host: 'gpu-box.internal',
          state: 'connected',
          version: '0.1.23',
        },
      ],
    }

    const service = new HerdrTranscriptSearchService({
      homeDir: localHome,
      client: {
        getSnapshot: () => snapshot,
        fileRead: async () => ({
          content: '',
          total_lines: 0,
          lines_returned: 0,
        }),
        machineExec: async ({ argv }) => {
          if (forceMissingPython && argv[0] === 'python3') {
            return {
              stdout: '',
              stderr: 'not found',
              code: 127,
              timed_out: false,
              truncated: false,
            }
          }
          const bin = argv[0] === 'python3' && pyBin ? pyBin : argv[0]!
          const res = spawnSync(bin, argv.slice(1), {
            env: { ...process.env, HOME: symRemoteHome },
            encoding: 'utf8',
            timeout: 5_000,
          })
          return {
            stdout: res.stdout ?? '',
            stderr: res.stderr ?? '',
            code: res.status ?? 1,
            timed_out: false,
            truncated: false,
          }
        },
      },
      resolveActiveBinding: async (address) => {
        const b = bindings.get(address)
        return b ? { binding: b } : null
      },
    })

    try {
      // 1. python3 path: home-relative, tilde, and symlinked-$HOME absolute all match; traversal blocked!
      if (pyBin) {
        const pyRes = await service.search(
          { query: 'home-relative binding needle', limit: 10 },
          1,
        )
        const pyAddrs = pyRes.hits.map((h) => h.terminal).sort()
        expect(pyAddrs).toEqual([
          'gpu-box/t-homerel',
          'gpu-box/t-symhome',
          'gpu-box/t-tilde',
        ])
      }

      // 2. POSIX fallback (python3 -> 127): home-relative, tilde (normalized), and symlinked-$HOME absolute all match; traversal blocked!
      forceMissingPython = true
      const posixRes = await service.search(
        { query: 'home-relative binding needle', limit: 10 },
        1,
      )
      const posixAddrs = posixRes.hits.map((h) => h.terminal).sort()
      expect(posixAddrs).toEqual([
        'gpu-box/t-homerel',
        'gpu-box/t-symhome',
        'gpu-box/t-tilde',
      ])
    } finally {
      service.dispose()
    }
  }, 20_000)

  test('remote-probe host-cache deduplicates in-flight probes, respects TTL/eviction, and exec helpers validate python3/paths', async () => {
    const cache = createPerIoHostCache<string>({ ttlMs: 50, maxEntries: 2 })
    const ioA = {}
    const ioB = {}
    let calls = 0
    const [r1, r2] = await Promise.all([
      cache.getOrResolve(ioA, 'h1', async () => {
        calls++
        await Bun.sleep(10)
        return '/home/a'
      }),
      cache.getOrResolve(ioA, 'h1', async () => {
        calls++
        return '/home/b'
      }),
    ])
    expect(r1).toBe('/home/a')
    expect(r2).toBe('/home/a')
    expect(calls).toBe(1)

    // Separate IO instance does not share cache; null results are never cached.
    expect(await cache.getOrResolve(ioB, 'h1', async () => null)).toBeNull()
    expect(await cache.getOrResolve(ioB, 'h1', async () => '/home/b')).toBe(
      '/home/b',
    )

    // Bounded eviction at maxEntries=2.
    await cache.getOrResolve(ioA, 'h2', async () => '/home/2')
    await cache.getOrResolve(ioA, 'h3', async () => '/home/3')
    let h1Reloaded = false
    expect(
      await cache.getOrResolve(ioA, 'h1', async () => {
        h1Reloaded = true
        return '/home/a-new'
      }),
    ).toBe('/home/a-new')
    expect(h1Reloaded).toBe(true)

    expect(isPythonUnavailable(127, '')).toBe(true)
    expect(isPythonUnavailable(1, 'sh: python3: not found')).toBe(true)
    expect(isPythonUnavailable(1, 'syntax error')).toBe(false)
    expect(isPythonUnavailableError(new Error('spawn python3 ENOENT'))).toBe(
      true,
    )
    expect(
      normalizeRemoteTranscriptPath(
        '~/.pi/agent/sessions/a/b.jsonl',
        '.pi/agent/sessions',
      ),
    ).toBe('.pi/agent/sessions/a/b.jsonl')
    expect(
      normalizeRemoteTranscriptPath(
        '.pi/agent/sessions/../etc/passwd',
        '.pi/agent/sessions',
      ),
    ).toBeNull()
    expect(
      normalizeRemoteTranscriptPath('.claude//tmp/foo', '.claude/projects'),
    ).toBeNull()
    expect(
      normalizeRemoteTranscriptPath(
        '.claude/projects//tmp/foo',
        '.claude/projects',
      ),
    ).toBeNull()

    // Concurrent cold-start probes on a fresh IO instance must not overwrite each other.
    const coldIo = {}
    const [coldA, coldB] = await Promise.all([
      cache.getOrResolve(coldIo, 'host-a', async () => {
        await Bun.sleep(10)
        return '/home/a'
      }),
      cache.getOrResolve(coldIo, 'host-b', async () => {
        await Bun.sleep(5)
        return '/home/b'
      }),
    ])
    expect(coldA).toBe('/home/a')
    expect(coldB).toBe('/home/b')
    let hitB = true
    expect(
      await cache.getOrResolve(coldIo, 'host-b', async () => {
        hitB = false
        return '/home/b-miss'
      }),
    ).toBe('/home/b')
    expect(hitB).toBe(true)

    // Direct Python open_safe_transcript regression: double-slash rel must fail with code 10 before opening.
    const pyBin = Bun.which('python3')
    if (pyBin) {
      const fakeHome = makeTempDir('vela-c4-dblslash-')
      mkdirSync(join(fakeHome, '.claude', 'projects'), { recursive: true })
      const probeScript = [
        'import os, stat, sys',
        PYTHON_OPEN_SAFE_HELPER,
        'fd, fst, err = open_safe_transcript(sys.argv[1], sys.argv[2])',
        'if fd is not None: os.close(fd)',
        'print(err)',
      ].join('\n')
      const res = spawnSync(
        pyBin,
        ['-c', probeScript, '.claude/projects', '.claude/projects//etc/hosts'],
        { env: { ...process.env, HOME: fakeHome }, encoding: 'utf8' },
      )
      expect(res.status).toBe(0)
      expect(res.stdout.trim()).toBe('10')
    }
  })

  test('remote search delegates to canonical host parseTranscript and ignores rewound/abandoned turns across all 4 engines', async () => {
    const pyBin = Bun.which('python3')
    if (!pyBin) return

    const localHome = makeTempDir('vela-c4-rewind-local-')
    const remoteHome = makeTempDir('vela-c4-rewind-remote-')

    const claudeDir = join(remoteHome, '.claude', 'projects', 'srv')
    const codexDir = join(remoteHome, '.codex', 'sessions', '2026', '12', '28')
    const agyDir = join(remoteHome, '.gemini', 'antigravity-cli', 'brain', 's1')
    const piDir = join(remoteHome, '.pi', 'agent', 'sessions', 'srv')
    mkdirSync(claudeDir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })
    mkdirSync(agyDir, { recursive: true })
    mkdirSync(piDir, { recursive: true })

    // 1. Claude: parentUuid rewind drops abandoned branch containing REWOUND_GHOST_TOKEN
    writeFileSync(
      join(claudeDir, 'c-rewind.jsonl'),
      `${[
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          message: { role: 'user', content: 'Root prompt' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-dead',
          parentUuid: 'u1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'REWOUND_GHOST_TOKEN claude' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-live',
          parentUuid: 'u1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'ACTIVE_BRANCH_TOKEN claude' }],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // 2. Codex: thread_rolled_back drops abandoned turn containing REWOUND_GHOST_TOKEN
    writeFileSync(
      join(codexDir, 'rollout-rewind.jsonl'),
      `${[
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-28T00:00:01Z',
          payload: { type: 'user_message', message: 'Turn 1' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-28T00:00:02Z',
          payload: {
            type: 'agent_message',
            message: 'REWOUND_GHOST_TOKEN codex',
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-28T00:00:03Z',
          payload: { type: 'thread_rolled_back', num_turns: 1 },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-28T00:00:04Z',
          payload: { type: 'user_message', message: 'Turn 1 redone' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-28T00:00:05Z',
          payload: {
            type: 'agent_message',
            message: 'ACTIVE_BRANCH_TOKEN codex',
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // 3. Agy: reused step_index drops abandoned step containing REWOUND_GHOST_TOKEN
    writeFileSync(
      join(agyDir, 'transcript.jsonl'),
      `${[
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>First prompt</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'REWOUND_GHOST_TOKEN agy',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'ACTIVE_BRANCH_TOKEN agy',
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // 4. Pi: parentId branch walk drops abandoned branch containing REWOUND_GHOST_TOKEN
    writeFileSync(
      join(piDir, 'p-rewind.jsonl'),
      `${[
        JSON.stringify({
          type: 'message',
          id: 'e1',
          parentId: null,
          message: { role: 'user', content: 'Root pi prompt' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e-dead',
          parentId: 'e1',
          message: { role: 'assistant', content: 'REWOUND_GHOST_TOKEN pi' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e-live',
          parentId: 'e1',
          message: {
            role: 'assistant',
            content: 'ACTIVE_BRANCH_TOKEN pi バグ修正とデプロイ完了',
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    const terms = [
      makeTerminal({
        address: 'gpu-box/c',
        machine: 'gpu-box',
        engine: 'claude',
        foreground: { pid: 301, name: 'claude', argv: ['claude'], cwd: '/srv' },
      }),
      makeTerminal({
        address: 'gpu-box/x',
        machine: 'gpu-box',
        engine: 'codex',
        foreground: { pid: 302, name: 'codex', argv: ['codex'], cwd: '/srv' },
      }),
      makeTerminal({
        address: 'gpu-box/a',
        machine: 'gpu-box',
        engine: 'agy',
        foreground: { pid: 303, name: 'agy', argv: ['agy'], cwd: '/srv' },
      }),
      makeTerminal({
        address: 'gpu-box/p',
        machine: 'gpu-box',
        engine: 'pi',
        foreground: { pid: 304, name: 'pi', argv: ['pi'], cwd: '/srv' },
      }),
    ]
    const bindings = new Map<string, SessionBinding>([
      [
        'gpu-box/c',
        {
          kind: 'file',
          engine: 'claude',
          path: '.claude/projects/srv/c-rewind.jsonl',
          sessionId: 'c-rewind',
          source: 'label',
        },
      ],
      [
        'gpu-box/x',
        {
          kind: 'file',
          engine: 'codex',
          path: '.codex/sessions/2026/12/28/rollout-rewind.jsonl',
          sessionId: 'x-rewind',
          source: 'label',
        },
      ],
      [
        'gpu-box/a',
        {
          kind: 'file',
          engine: 'agy',
          path: '.gemini/antigravity-cli/brain/s1/transcript.jsonl',
          sessionId: 'a-rewind',
          source: 'label',
        },
      ],
      [
        'gpu-box/p',
        {
          kind: 'file',
          engine: 'pi',
          path: '.pi/agent/sessions/srv/p-rewind.jsonl',
          sessionId: 'p-rewind',
          source: 'label',
        },
      ],
    ])

    const snapshot: HerdrSnapshot = {
      ...makeSnapshot(terms),
      machines: [
        {
          name: 'gpu-box',
          host: 'gpu-box.internal',
          state: 'connected',
          version: '0.1.23',
        },
      ],
    }

    const service = new HerdrTranscriptSearchService({
      homeDir: localHome,
      client: {
        getSnapshot: () => snapshot,
        fileRead: async () => ({
          content: '',
          total_lines: 0,
          lines_returned: 0,
        }),
        machineExec: async ({ argv }) => {
          const bin = argv[0] === 'python3' ? pyBin : argv[0]!
          const res = spawnSync(bin, argv.slice(1), {
            env: { ...process.env, HOME: remoteHome },
            encoding: 'utf8',
            timeout: 5_000,
          })
          return {
            stdout: res.stdout ?? '',
            stderr: res.stderr ?? '',
            code: res.status ?? 1,
            timed_out: false,
            truncated: false,
          }
        },
      },
      resolveActiveBinding: async (address) => {
        const b = bindings.get(address)
        return b ? { binding: b } : null
      },
    })

    try {
      // Rewound/abandoned turns must NOT match on any of the 4 engines!
      const ghostRes = await service.search(
        { query: 'REWOUND_GHOST_TOKEN', limit: 10 },
        1,
      )
      expect(ghostRes.hits).toEqual([])

      // Active post-rewind turns MUST match on all 4 engines!
      const activeRes = await service.search(
        { query: 'ACTIVE_BRANCH_TOKEN', limit: 10 },
        1,
      )
      expect(activeRes.hits.map((h) => h.terminal).sort()).toEqual([
        'gpu-box/a',
        'gpu-box/c',
        'gpu-box/p',
        'gpu-box/x',
      ])

      // Non-Latin combining marks (Japanese dakuten バグ / デプロイ) MUST match in remote Python search!
      const jpRes = await service.search(
        { query: 'バグ デプロイ', limit: 10 },
        1,
      )
      expect(jpRes.hits.map((h) => h.terminal)).toEqual(['gpu-box/p'])
    } finally {
      service.dispose()
    }
  }, 20_000)

  test('remote search preserves parentUuid chain across 270KB oversized tool_result and decodes JSON escapes (quotes & \\uXXXX)', async () => {
    const pyBin = Bun.which('python3')
    if (!pyBin) return

    const localHome = makeTempDir('vela-c4-p2-local-')
    const remoteHome = makeTempDir('vela-c4-p2-remote-')
    const claudeDir = join(remoteHome, '.claude', 'projects', 'srv')
    mkdirSync(claudeDir, { recursive: true })

    // 1. Claude transcript with an oversized (270 KiB) tool_result in the middle of the parentUuid chain.
    writeFileSync(
      join(claudeDir, 'c-oversize.jsonl'),
      `${[
        JSON.stringify({
          type: 'user',
          uuid: 'u-root',
          parentUuid: null,
          message: {
            role: 'user',
            content: 'ANCESTOR_BEFORE_OVERSIZE_BLOB check',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-tool',
          parentUuid: 'u-root',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu-1', name: 'read', input: {} },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-big-result',
          parentUuid: 'a-tool',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-1',
                content: 'X'.repeat(270 * 1024),
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-final',
          parentUuid: 'u-big-result',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Done reading huge file.' }],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // 2. Transcript containing JSON-escaped quotes (\"needle\") and \uXXXX escaped unicode (\u00e9 = é).
    writeFileSync(
      join(claudeDir, 'c-escapes.jsonl'),
      `${[
        '{"type":"assistant","uuid":"a-esc","parentUuid":null,"message":{"role":"assistant","content":[{"type":"text","text":"Found \\"needle\\" in caf\\u00e9 report"}]}}',
      ].join('\n')}\n`,
      'utf8',
    )

    const terms = [
      makeTerminal({
        address: 'gpu-box/c-over',
        machine: 'gpu-box',
        engine: 'claude',
        foreground: { pid: 401, name: 'claude', argv: ['claude'], cwd: '/srv' },
      }),
      makeTerminal({
        address: 'gpu-box/c-esc',
        machine: 'gpu-box',
        engine: 'claude',
        foreground: { pid: 402, name: 'claude', argv: ['claude'], cwd: '/srv' },
      }),
    ]
    const bindings = new Map<string, SessionBinding>([
      [
        'gpu-box/c-over',
        {
          kind: 'file',
          engine: 'claude',
          path: '.claude/projects/srv/c-oversize.jsonl',
          sessionId: 'c-over',
          source: 'label',
        },
      ],
      [
        'gpu-box/c-esc',
        {
          kind: 'file',
          engine: 'claude',
          path: '.claude/projects/srv/c-escapes.jsonl',
          sessionId: 'c-esc',
          source: 'label',
        },
      ],
    ])
    const snapshot: HerdrSnapshot = {
      ...makeSnapshot(terms),
      machines: [
        {
          name: 'gpu-box',
          host: 'gpu-box.internal',
          state: 'connected',
          version: '0.1.23',
        },
      ],
    }

    const service = new HerdrTranscriptSearchService({
      homeDir: localHome,
      client: {
        getSnapshot: () => snapshot,
        fileRead: async () => ({
          content: '',
          total_lines: 0,
          lines_returned: 0,
        }),
        machineExec: async ({ argv }) => {
          const bin = argv[0] === 'python3' ? pyBin : argv[0]!
          const res = spawnSync(bin, argv.slice(1), {
            env: { ...process.env, HOME: remoteHome },
            encoding: 'utf8',
            timeout: 5_000,
          })
          return {
            stdout: res.stdout ?? '',
            stderr: res.stderr ?? '',
            code: res.status ?? 1,
            timed_out: false,
            truncated: false,
          }
        },
      },
      resolveActiveBinding: async (address) => {
        const b = bindings.get(address)
        return b ? { binding: b } : null
      },
    })

    try {
      const oversizeRes = await service.search(
        { query: 'ANCESTOR_BEFORE_OVERSIZE_BLOB', limit: 10 },
        1,
      )
      expect(oversizeRes.hits.map((h) => h.terminal)).toEqual([
        'gpu-box/c-over',
      ])

      const quotedRes = await service.search(
        { query: '"needle"', limit: 10 },
        1,
      )
      expect(quotedRes.hits.map((h) => h.terminal)).toEqual(['gpu-box/c-esc'])

      const unicodeEscRes = await service.search(
        { query: 'cafe report', limit: 10 },
        1,
      )
      expect(unicodeEscRes.hits.map((h) => h.terminal)).toEqual([
        'gpu-box/c-esc',
      ])
    } finally {
      service.dispose()
    }
  }, 20_000)

  test('IPC dispatch enforces Zod v4 validation on searchTranscripts, getPermissionState, and setPermissionMode', async () => {
    const t1 = makeTerminal({
      address: 't1',
      engine: 'pi',
      argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
      labels: { 'vela.permission_mode': 'ask' },
    })
    const fakeClient = {
      getSnapshot: () => makeSnapshot([t1]),
    } as unknown as HerdrClient
    const seen = new SeenTracker<HerdrTerminal>(async () => t1)
    const registry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 7,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    const searchHits: HerdrTranscriptSearchHit[] = [
      {
        terminal: 't1',
        title: 'Pi Chat',
        engine: 'pi',
        machine: null,
        workspace: 'vela',
        snippet: 'matched query text',
        role: 'assistant',
        live: true,
        updatedAt: 1000,
      },
    ]
    const extras = {
      transcriptSearchService: {
        search: async () => ({
          query: 'matched',
          hits: searchHits,
          truncated: false,
          scanningCount: 0,
        }),
      },
      permissionService: {
        getPermissionState: async () => inspectTerminalPermissionState(t1),
        setPermissionMode: async () => ({
          ok: true as const,
          tier: 'bypass' as const,
          appliedVia: 'live_label' as const,
          terminal: { ...t1, labels: { 'vela.permission_mode': 'bypass' } },
          restarted: false,
        }),
      },
    }

    const validSearch = await dispatchHerdrRequest(
      fakeClient,
      seen,
      registry,
      sender,
      { method: 'searchTranscripts', input: { query: 'matched', limit: 10 } },
      undefined,
      extras,
    )
    expect((validSearch as { hits: unknown[] }).hits).toHaveLength(1)

    const validPerm = await dispatchHerdrRequest(
      fakeClient,
      seen,
      registry,
      sender,
      {
        method: 'setPermissionMode',
        input: { terminal: 't1', tier: 'bypass' },
      },
      undefined,
      extras,
    )
    expect((validPerm as { ok: boolean; tier: string }).tier).toBe('bypass')

    // Invalid tier / empty query / control chars MUST fail loudly with TypeError.
    await expect(
      dispatchHerdrRequest(
        fakeClient,
        seen,
        registry,
        sender,
        { method: 'searchTranscripts', input: { query: '   ' } },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)

    await expect(
      dispatchHerdrRequest(
        fakeClient,
        seen,
        registry,
        sender,
        {
          method: 'setPermissionMode',
          input: { terminal: 't1', tier: 'superadmin' },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)

    await expect(
      dispatchHerdrRequest(
        fakeClient,
        seen,
        registry,
        sender,
        { method: 'getPermissionState', terminal: 'bad\nterm' },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)
  })
})

describe('Slice C4 Group 3: Permission tier inspection, switching, Ask default & live pi toggle', () => {
  test('defaults to Ask (bypassPermissionsByDefault === false) and accurately inspects argv/labels/transcripts across engines', () => {
    expect(DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault).toBe(false)

    // Argv parsing ignores flags after `--`.
    expect(
      permissionTierFromArgv('claude', [
        'claude',
        '--',
        '--dangerously-skip-permissions',
      ]),
    ).toBeNull()
    expect(
      permissionTierFromArgv('claude', [
        'claude',
        '--dangerously-skip-permissions',
      ]),
    ).toBe('bypass')
    expect(
      permissionTierFromArgv('claude', ['claude', '--permission-mode=auto']),
    ).toBe('auto')
    expect(permissionTierFromArgv('codex', ['codex', '--yolo'])).toBe('bypass')
    expect(
      permissionTierFromArgv('codex', ['codex', '-c', 'approval_policy=never']),
    ).toBe('bypass')
    expect(permissionTierFromArgv('agy', ['agy', '--mode', 'auto'])).toBe(
      'bypass',
    )

    // pi with telemetry extension -> live_label; bare pi without extension -> restart_resume.
    const piManaged = inspectTerminalPermissionState(
      makeTerminal({
        engine: 'pi',
        argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
        foreground: {
          pid: 2,
          name: 'pi',
          argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
          cwd: '/w',
        },
        labels: { 'vela.permission_mode': 'ask' },
      }),
    )
    expect(piManaged).toMatchObject({
      supported: true,
      tier: 'ask',
      source: 'label',
      switchMechanism: 'live_label',
      canSwitch: true,
    })

    const piBare = inspectTerminalPermissionState(
      makeTerminal({
        engine: 'pi',
        argv: ['pi'],
        foreground: { pid: 2, name: 'pi', argv: ['pi'], cwd: '/w' },
        labels: {},
      }),
    )
    expect(piBare).toMatchObject({
      supported: true,
      tier: 'bypass',
      source: 'default',
      switchMechanism: 'restart_resume',
      canSwitch: true,
    })

    // Vela is honest unsupported (never silently faked).
    const velaState = inspectTerminalPermissionState(
      makeTerminal({
        engine: 'vela',
        argv: ['vela'],
        foreground: { pid: 2, name: 'vela', argv: ['vela'], cwd: '/w' },
      }),
    )
    expect(velaState).toMatchObject({
      supported: false,
      switchMechanism: 'unsupported',
      canSwitch: false,
    })
  })

  test('HerdrPermissionService switches pi live via label, restarts claude/codex with resume or fresh turn-0 relaunch, and rejects blocked/busy/unbound/vela', async () => {
    const terminals = new Map<string, HerdrTerminal>()
    const labelCalls: Array<{
      address: string
      labels: Record<string, string>
    }> = []
    const killed: string[] = []
    const removed: string[] = []
    const ran: Array<{ argv: string[]; labels?: Record<string, string> }> = []
    let nextId = 100

    const client: HerdrPermissionClient = {
      getSnapshot: () => makeSnapshot([...terminals.values()]),
      get: async (addr) => {
        const t = terminals.get(addr)
        if (!t) throw new Error('missing')
        return t
      },
      label: async (addr, labels) => {
        labelCalls.push({ address: addr, labels })
        const cur = terminals.get(addr)!
        const next = { ...cur, labels: { ...cur.labels, ...labels } }
        terminals.set(addr, next)
        return next
      },
      kill: async (addr) => {
        killed.push(addr)
        return terminals.get(addr)!
      },
      rm: async (addr) => {
        removed.push(addr)
        terminals.delete(addr)
      },
      run: async (input) => {
        ran.push({ argv: [...input.argv], labels: input.labels })
        const addr = `t-${++nextId}`
        const created = makeTerminal({
          address: addr,
          argv: [...input.argv],
          labels: input.labels ?? {},
          foreground: {
            pid: nextId,
            name: input.argv[0] ?? 'claude',
            argv: [...input.argv],
            cwd: input.cwd ?? '/workspace/vela',
          },
        })
        terminals.set(addr, created)
        return created
      },
    }

    const bindings = new Map<string, SessionBinding>()
    const metaCounts = new Map<string, number>()

    const svc = new HerdrPermissionService({
      client,
      resolveActiveBinding: async (addr) => {
        const b = bindings.get(addr)
        return b ? { binding: b } : null
      },
      getCachedTranscriptMeta: (addr) => ({
        messageCount: metaCounts.get(addr) ?? 0,
      }),
      launchOptions: {
        home: '/tmp/vela-perm-test-home',
        env: { VELA_HERDR_SOCKET: '/tmp/non-default.sock' },
        idGenerator: () => '99999999-2222-4333-8444-555555555555',
      },
    })

    // 1. pi live_label switch: Ask -> Bypass -> Ask without restart!
    terminals.set(
      't-pi',
      makeTerminal({
        address: 't-pi',
        engine: 'pi',
        argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
        foreground: {
          pid: 10,
          name: 'pi',
          argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
          cwd: '/w',
        },
        labels: { 'vela.permission_mode': 'ask' },
      }),
    )
    const piToBypass = await svc.setPermissionMode({
      terminal: 't-pi',
      tier: 'bypass',
    })
    expect(piToBypass.ok).toBe(true)
    if (piToBypass.ok) {
      expect(piToBypass.appliedVia).toBe('live_label')
      expect(piToBypass.restarted).toBe(false)
      expect(piToBypass.terminal.labels['vela.permission_mode']).toBe('bypass')
    }
    expect(labelCalls.at(-1)?.labels).toEqual({
      'vela.permission_mode': 'bypass',
    })

    // 2. Claude with bound session -> restart_resume with --dangerously-skip-permissions + --resume!
    terminals.set(
      't-claude',
      makeTerminal({
        address: 't-claude',
        engine: 'claude',
        argv: ['claude'],
        turn: 3,
      }),
    )
    bindings.set('t-claude', {
      kind: 'file',
      engine: 'claude',
      path: '/tmp/claude.jsonl',
      sessionId: '11111111-2222-4333-8444-555555555555',
    })
    metaCounts.set('t-claude', 4)
    const claudeBypass = await svc.setPermissionMode({
      terminal: 't-claude',
      tier: 'bypass',
    })
    expect(claudeBypass.ok).toBe(true)
    if (claudeBypass.ok) {
      expect(claudeBypass.appliedVia).toBe('restart_resume')
      expect(claudeBypass.restarted).toBe(true)
      expect(claudeBypass.terminal.argv).toContain(
        '--dangerously-skip-permissions',
      )
      expect(claudeBypass.terminal.argv).toContain('--resume')
      expect(claudeBypass.terminal.argv).toContain(
        '11111111-2222-4333-8444-555555555555',
      )
    }
    expect(killed).toContain('t-claude')
    expect(removed).toContain('t-claude')

    // 3. Untouched turn-0 pre-first-message tab relaunches cleanly even without a session binding!
    terminals.set(
      't-fresh',
      makeTerminal({
        address: 't-fresh',
        engine: 'codex',
        argv: ['codex', '--no-daemon'],
        foreground: {
          pid: 20,
          name: 'codex',
          argv: ['codex', '--no-daemon'],
          cwd: '/w',
        },
        turn: 0,
        first_message: null,
      }),
    )
    metaCounts.set('t-fresh', 0)
    const freshSwitch = await svc.setPermissionMode({
      terminal: 't-fresh',
      tier: 'bypass',
    })
    expect(freshSwitch.ok).toBe(true)
    if (freshSwitch.ok) {
      expect(freshSwitch.restarted).toBe(true)
      expect(freshSwitch.terminal.argv).toContain(
        '--dangerously-bypass-approvals-and-sandbox',
      )
    }

    // 4. Rejects blocked, busy, unbound non-empty, and vela honestly.
    terminals.set(
      't-blocked',
      makeTerminal({
        address: 't-blocked',
        engine: 'claude',
        status: { state: 'blocked', app: 'claude-code' },
      }),
    )
    expect(
      await svc.setPermissionMode({ terminal: 't-blocked', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'blocked' })

    terminals.set(
      't-busy',
      makeTerminal({
        address: 't-busy',
        engine: 'claude',
        status: { state: 'working', app: 'claude-code' },
      }),
    )
    expect(
      await svc.setPermissionMode({ terminal: 't-busy', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'busy' })

    terminals.set(
      't-unbound',
      makeTerminal({
        address: 't-unbound',
        engine: 'claude',
        turn: 4,
      }),
    )
    metaCounts.set('t-unbound', 4)
    expect(
      await svc.setPermissionMode({ terminal: 't-unbound', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'no_session' })

    terminals.set(
      't-vela',
      makeTerminal({
        address: 't-vela',
        engine: 'vela',
        argv: ['vela'],
        foreground: { pid: 30, name: 'vela', argv: ['vela'], cwd: '/w' },
      }),
    )
    expect(
      await svc.setPermissionMode({ terminal: 't-vela', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'unsupported' })

    svc.dispose()
  })

  const piBin = Bun.which('pi')
  const hcBin = Bun.which('hc')

  test.skipIf(!piBin || !hcBin)(
    'real isolated hc + real pi toggles Ask -> Bypass -> Ask live via HerdrPermissionService without restarting pi',
    async () => {
      const isoHc = await startIsolatedHerdrCore({
        prefix: 'c4-pi-',
        explicitSocket: false,
        baseEnv: clientEnv(''),
        createdAt: import.meta.path,
      })
      if (!isoHc) return

      const { root, home, env: hcEnv } = isoHc
      let server: ReturnType<typeof Bun.serve> | null = null
      let client: HerdrClient | null = null
      const activeTerminals: string[] = []

      try {
        const workDir = join(root, 'w')
        mkdirSync(workDir, { recursive: true })

        const m1 = join(workDir, 'step1-ask.txt')
        const m2 = join(workDir, 'step2-bypass.txt')
        const m3 = join(workDir, 'step3-ask-again.txt')

        let callIdx = 0
        const commands = [
          `printf STEP1 > ${m1}`,
          `printf STEP2 > ${m2}`,
          `printf STEP3 > ${m3}`,
        ]
        server = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          async fetch(req) {
            if (req.method !== 'POST') return Response.json({ data: [] })
            const body = await req.text()
            // Respond with a tool_use on each fresh user prompt turn; finish after tool_result!
            const parsed = JSON.parse(body) as {
              messages?: Array<{ role?: string; content?: unknown }>
            }
            const lastMsg = parsed.messages?.at(-1)
            const hasToolResult =
              Array.isArray(lastMsg?.content) &&
              lastMsg.content.some(
                (b: { type?: string }) => b?.type === 'tool_result',
              )
            const nextCmd = hasToolResult ? undefined : commands[callIdx++]
            const message = {
              type: 'message',
              id: `msg_${crypto.randomUUID()}`,
              role: 'assistant',
              model: 'mock',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 30, output_tokens: 0 },
            }
            const events = !nextCmd
              ? [
                  { type: 'message_start', message },
                  {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: '' },
                  },
                  {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: 'Turn complete.' },
                  },
                  { type: 'content_block_stop', index: 0 },
                  {
                    type: 'message_delta',
                    delta: { stop_reason: 'end_turn', stop_sequence: null },
                    usage: { output_tokens: 6 },
                  },
                  { type: 'message_stop' },
                ]
              : [
                  { type: 'message_start', message },
                  {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: '' },
                  },
                  {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: 'Executing bash...' },
                  },
                  { type: 'content_block_stop', index: 0 },
                  {
                    type: 'content_block_start',
                    index: 1,
                    content_block: {
                      type: 'tool_use',
                      id: `toolu_c4_${callIdx}`,
                      name: 'bash',
                      input: {},
                    },
                  },
                  {
                    type: 'content_block_delta',
                    index: 1,
                    delta: {
                      type: 'input_json_delta',
                      partial_json: JSON.stringify({ command: nextCmd }),
                    },
                  },
                  { type: 'content_block_stop', index: 1 },
                  {
                    type: 'message_delta',
                    delta: { stop_reason: 'tool_use', stop_sequence: null },
                    usage: { output_tokens: 12 },
                  },
                  { type: 'message_stop' },
                ]
            return new Response(
              events
                .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
                .join(''),
              { headers: { 'Content-Type': 'text/event-stream' } },
            )
          },
        })

        const extPath = ensurePiTelemetryExtensionFile({
          dir: join(root, 'ext'),
        })
        expect(extPath).not.toBeNull()

        const agentDir = join(home, '.pi', 'agent')
        mkdirSync(agentDir, { recursive: true })
        writeFileSync(
          join(agentDir, 'models.json'),
          JSON.stringify({
            providers: {
              local: {
                baseUrl: `http://127.0.0.1:${server.port}`,
                api: 'anthropic-messages',
                apiKey: 'loopback',
                models: [{ id: 'mock', name: 'Mock' }],
              },
            },
          }),
        )
        writeFileSync(
          join(agentDir, 'settings.json'),
          JSON.stringify({
            defaultProvider: 'local',
            defaultModel: 'mock',
            retry: { enabled: false },
          }),
        )

        const sockRes = resolveHerdrSocket({ env: hcEnv, home })
        expect(sockRes.kind).toBe('socket')
        const socketPath = sockRes.kind === 'socket' ? sockRes.path : ''
        expect(socketPath).toBe(isoHc.socketPath)

        client = new HerdrClient({ socketPath, env: hcEnv, home })
        client.start()
        const hcClient = client
        await waitFor(
          () => hcClient.getSnapshot().connection === 'connected',
          'HerdrClient connected',
        )

        const permService = new HerdrPermissionService({ client: hcClient })

        // Fresh pi launched with Ask default (`vela.permission_mode: 'ask'`).
        const term = await hcClient.run({
          argv: [piBin!, '--no-extensions', '--offline', '-e', extPath!],
          cwd: workDir,
          env: {
            ...clientEnv(home),
            PI_CODING_AGENT_DIR: agentDir,
            PI_SKIP_VERSION_CHECK: '1',
          },
          labels: { 'vela.permission_mode': 'ask' },
          size: { cols: 100, rows: 30 },
        })
        activeTerminals.push(term.address)
        const originalPid = term.pid

        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.labels[
              'vela.phase'
            ] === 'idle',
          'pi booted idle',
        )

        // Verify initial permission state is Ask + live_label.
        const initialState = await permService.getPermissionState(term.address)
        expect(initialState).toMatchObject({
          supported: true,
          tier: 'ask',
          switchMechanism: 'live_label',
          canSwitch: true,
        })

        // Turn 1 (Ask): MUST trigger interactive C2 approval card!
        await hcClient.send(term.address, 'Run step 1')
        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.status
              ?.state === 'blocked',
          'Turn 1 blocked in Ask mode',
        )
        const approval1 = await waitFor(async () => {
          const a = await getHerdrApproval(hcClient, term.address)
          return a?.parsed.screen.includes('Allow once') ? a : null
        }, 'Turn 1 Allow once prompt')
        expect(approval1.statusKind).toBe('permission')
        expect(existsSync(m1)).toBe(false)

        // Choose "Allow once" (Enter) -> executes step 1 and settles.
        await hcClient.keys(term.address, ['enter'])
        await waitFor(() => existsSync(m1), 'step1 marker written')
        expect(readFileSync(m1, 'utf8')).toBe('STEP1')
        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.labels[
              'vela.phase'
            ] === 'done',
          'Turn 1 settled',
        )

        // LIVE TOGGLE Ask -> Bypass via HerdrPermissionService (same PID, zero restart!).
        const toBypass = await permService.setPermissionMode({
          terminal: term.address,
          tier: 'bypass',
        })
        expect(toBypass.ok).toBe(true)
        if (toBypass.ok) {
          expect(toBypass.appliedVia).toBe('live_label')
          expect(toBypass.restarted).toBe(false)
          expect(toBypass.terminal.pid).toBe(originalPid)
        }

        // Turn 2 (Bypass): MUST run cleanly without blocking!
        let sawBlockedOnTurn2 = false
        const unsub = hcClient.subscribe((snap) => {
          const live = snap.terminals.find((t) => t.address === term.address)
          if (live?.status?.state === 'blocked') sawBlockedOnTurn2 = true
        })
        try {
          await hcClient.send(term.address, 'Run step 2')
          await waitFor(() => existsSync(m2), 'step2 marker written in Bypass')
          expect(readFileSync(m2, 'utf8')).toBe('STEP2')
          await waitFor(
            () =>
              hcClient
                .getSnapshot()
                .terminals.find((t) => t.address === term.address)?.labels[
                'vela.phase'
              ] === 'done' &&
              hcClient
                .getSnapshot()
                .terminals.find((t) => t.address === term.address)?.status
                ?.state !== 'working',
            'Turn 2 settled cleanly',
          )
          expect(sawBlockedOnTurn2).toBe(false)
        } finally {
          unsub()
        }

        // LIVE TOGGLE BACK Bypass -> Ask via HerdrPermissionService (still same PID!).
        const backToAsk = await permService.setPermissionMode({
          terminal: term.address,
          tier: 'ask',
        })
        expect(backToAsk.ok).toBe(true)
        if (backToAsk.ok) {
          expect(backToAsk.appliedVia).toBe('live_label')
          expect(backToAsk.restarted).toBe(false)
          expect(backToAsk.terminal.pid).toBe(originalPid)
        }

        // Turn 3 (Ask again): MUST trigger interactive approval card again!
        await hcClient.send(term.address, 'Run step 3')
        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.status
              ?.state === 'blocked',
          'Turn 3 blocked after toggling back to Ask',
        )
        expect(existsSync(m3)).toBe(false)
        await hcClient.keys(term.address, ['enter'])
        await waitFor(() => existsSync(m3), 'step3 marker written')
        expect(readFileSync(m3, 'utf8')).toBe('STEP3')

        permService.dispose()
      } finally {
        for (const addr of activeTerminals) {
          await client?.kill(addr).catch(() => {})
        }
        client?.stop()
        server?.stop(true)
        await isoHc.stop()
      }
    },
    45_000,
  )
})
