import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrArchiveService } from '../src/main/herdr/archive-service.ts'
import { dispatchHerdrRequest } from '../src/main/herdr/ipc-dispatch.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import {
  HerdrSubagentTranscriptService,
  readSubagentTranscript,
} from '../src/main/herdr/subagent-transcript.ts'
import {
  listPiSubagentRecords,
  readClaudeSubagentMetas,
} from '../src/main/herdr/subagent-transcript-io.ts'
import { HostServiceRouter } from '../src/main/protocol-router/index.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'
import { herdrRpcContract } from '../src/shared/protocol/herdr-contract.ts'
import { HERDR_SUBAGENT_MODELS } from '../src/shared/protocol/herdr-subagent-schemas.ts'
import {
  makeLocalIO as makeBaseLocalIO,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'vela-subagent-rpc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeLocalIO(homeDir: string): TranscriptIO {
  return makeBaseLocalIO(homeDir)
}

function makeRemoteIO(homeDir: string, remoteRoot: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null || on === '',
    exec: async ({ argv }) => {
      try {
        const stdout = execFileSync(argv[0]!, argv.slice(1), {
          env: { ...process.env, HOME: remoteRoot },
          encoding: 'utf8',
          timeout: 5_000,
        })
        return { code: 0, stdout, stderr: '' }
      } catch (err) {
        return {
          code: 1,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
        }
      }
    },
    readLines: async ({ path, offset, limit }) => {
      const full = join(remoteRoot, path)
      const raw = await Bun.file(full).text()
      const all = raw.split(/\r?\n/)
      if (all.at(-1) === '') all.pop()
      const first = Math.max(1, offset)
      const slice = all.slice(first - 1, first - 1 + limit)
      const last = slice.length > 0 ? first + slice.length - 1 : first - 1
      return {
        text: slice.join('\n'),
        lines: all.length,
        first,
        last,
        eof: last >= all.length,
      }
    },
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    title: address,
    argv: ['claude'],
    cwd: '/workspace/app',
    created_ms: 1_000,
    pid: 100,
    rows: 36,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    identity: `id-${address}`,
    ...overrides,
  })
}

describe('Sidechain subagent JSONL discovery, security guards, remote SSH & RPC', () => {
  test('reads Claude sidechain JSONL (local & remote SSH) and rejects symlinks / path traversal', async () => {
    const home = makeTempDir('vela-home-claude-')
    const projDir = join(home, '.claude', 'projects', 'vela')
    const parentFile = join(projDir, 'sess-claude.jsonl')
    const subDir = join(projDir, 'sess-claude', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(parentFile, '{}\n')

    const sideJsonl = join(subDir, 'agent-a9.jsonl')
    writeFileSync(
      join(subDir, 'agent-a9.meta.json'),
      JSON.stringify({
        toolUseId: 'toolu_side_9',
        agentType: 'Explore',
        description: 'Inspect desktop build',
        finished: false,
      }),
    )
    writeFileSync(
      sideJsonl,
      `${[
        JSON.stringify({
          type: 'user',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:00.000Z',
          message: {
            role: 'user',
            content: 'Inspect package scripts and report back.',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:02.000Z',
          message: {
            id: 'sub-a1',
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Checking package.json scripts.' },
              {
                type: 'tool_use',
                id: 'sub_tool_1',
                name: 'Read',
                input: { file_path: 'apps/desktop/package.json' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:03.000Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'sub_tool_1',
                content: '{"name":"@vela/desktop"}',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:05.000Z',
          message: {
            id: 'sub-a2',
            role: 'assistant',
            content: [{ type: 'text', text: 'Found desktop scripts cleanly.' }],
          },
        }),
      ].join('\n')}\n`,
    )

    // Symlinked sidecar pointing outside ~/.claude/projects AND symlinked sidecar pointing INSIDE ~/.claude/projects.
    const outsideSecret = join(home, 'secret.jsonl')
    writeFileSync(
      outsideSecret,
      '{"type":"user","message":{"role":"user","content":"TOP_SECRET"}}\n',
    )
    writeFileSync(
      join(subDir, 'agent-evil.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_evil', finished: false }),
    )
    symlinkSync(outsideSecret, join(subDir, 'agent-evil.jsonl'))

    writeFileSync(
      join(subDir, 'agent-innerlink.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_innerlink', finished: false }),
    )
    symlinkSync(sideJsonl, join(subDir, 'agent-innerlink.jsonl'))

    // Symlinked parent inside ~/.claude/projects pointing to the legitimate parent.
    const symlinkedParent = join(projDir, 'sess-symlink.jsonl')
    symlinkSync(parentFile, symlinkedParent)

    const nowMs = Date.now()
    const target = {
      engine: 'claude',
      binding: {
        kind: 'file' as const,
        engine: 'claude' as const,
        path: parentFile,
        sessionId: 'sess-claude',
      },
      machine: null,
      cwd: '/workspace/vela',
      isArchived: false,
    }

    const res = await readSubagentTranscript({
      target,
      toolUseId: 'toolu_side_9',
      io: makeLocalIO(home),
      nowMs,
    })
    const parsedRes =
      HERDR_SUBAGENT_MODELS.HerdrSubagentTranscriptResult.parse(res)
    expect(parsedRes.status).toBe('ready')
    expect(parsedRes.agentType).toBe('Explore')
    expect(parsedRes.description).toBe('Inspect desktop build')
    expect(parsedRes.finished).toBe(false)
    expect(parsedRes.messages.length).toBeGreaterThanOrEqual(2)
    expect(parsedRes.canonicalTurns?.length).toBeGreaterThanOrEqual(2)
    expect(parsedRes.toolCallCount).toBe(1)
    expect(parsedRes.copyText).toContain(
      'Task:\nInspect package scripts and report back.',
    )
    expect(parsedRes.copyText).toContain('[Read] apps/desktop/package.json')
    expect(parsedRes.copyText).toContain('Found desktop scripts cleanly.')
    expect(
      parsedRes.messages.some((m) =>
        m.text.includes('Found desktop scripts cleanly.'),
      ),
    ).toBe(true)

    // Symlinked outside file must NOT be read (returns missing).
    const evilRes = await readSubagentTranscript({
      target,
      toolUseId: 'toolu_evil',
      io: makeLocalIO(home),
      nowMs,
    })
    expect(evilRes.status).toBe('missing')
    expect(evilRes.messages).toEqual([])

    // Path traversal toolUseId must be rejected cleanly.
    const traversal = await readSubagentTranscript({
      target,
      toolUseId: '../secret',
      io: makeLocalIO(home),
      nowMs,
    })
    expect(traversal.status).toBe('error')

    // Remote SSH parity via python3 probe + readLines.
    const remoteIO = makeRemoteIO('/local/unused', home)
    const remoteRes = await readSubagentTranscript({
      target: {
        ...target,
        machine: 'devbox',
        binding: {
          ...target.binding,
          path: '.claude/projects/vela/sess-claude.jsonl',
        },
      },
      toolUseId: 'toolu_side_9',
      io: remoteIO,
      nowMs,
    })
    expect(remoteRes.status).toBe('ready')
    expect(
      remoteRes.messages.some((m) =>
        m.text.includes('Found desktop scripts cleanly.'),
      ),
    ).toBe(true)

    // Remote Python probe must reject symlinks BEFORE realpath (even inside ~/.claude/projects).
    const remoteInnerLink = await readSubagentTranscript({
      target: {
        ...target,
        machine: 'devbox',
        binding: {
          ...target.binding,
          path: '.claude/projects/vela/sess-claude.jsonl',
        },
      },
      toolUseId: 'toolu_innerlink',
      io: remoteIO,
      nowMs,
    })
    expect(remoteInnerLink.status).toBe('missing')

    const remoteSymlinkParentMetas = await readClaudeSubagentMetas(
      '.claude/projects/vela/sess-symlink.jsonl',
      'devbox',
      remoteIO,
    )
    expect(remoteSymlinkParentMetas.size).toBe(0)
  })

  test('reads pi-subagents via subagents:record and piChildSession fallback (local & remote SSH) and rejects in-root symlinks', async () => {
    const home = makeTempDir('vela-home-pi-')
    const sessDir = join(home, '.pi', 'agent', 'sessions', 'proj')
    mkdirSync(sessDir, { recursive: true })
    const parentFile = join(sessDir, '2026-12-28_parent.jsonl')
    const childRecorded = join(sessDir, '2026-12-28_child-rec.jsonl')
    const childFallback = join(sessDir, '2026-12-28_child-fb.jsonl')
    const childSymlink = join(sessDir, '2026-12-28_child-link.jsonl')

    writeFileSync(
      childRecorded,
      `${[
        JSON.stringify({
          type: 'session',
          id: 'child-1',
          parentSession: parentFile,
        }),
        JSON.stringify({
          id: 'u1',
          parentId: null,
          type: 'message',
          timestamp: '2026-12-28T08:20:00.000Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Check pi docs' }],
          },
        }),
        JSON.stringify({
          id: 'a1',
          parentId: 'u1',
          type: 'message',
          timestamp: '2026-12-28T08:20:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Pi docs verified.' }],
          },
        }),
      ].join('\n')}\n`,
    )
    symlinkSync(childRecorded, childSymlink)

    writeFileSync(
      childFallback,
      `${[
        JSON.stringify({
          type: 'session',
          id: 'child-2',
          parentSession: parentFile,
        }),
        JSON.stringify({
          id: 'u1',
          parentId: null,
          type: 'message',
          timestamp: '2026-12-28T08:21:00.000Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Unique fallback prompt alpha-77' },
            ],
          },
        }),
        JSON.stringify({
          id: 'a1',
          parentId: 'u1',
          type: 'message',
          timestamp: '2026-12-28T08:21:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Fallback child OK.' }],
          },
        }),
      ].join('\n')}\n`,
    )

    writeFileSync(
      parentFile,
      `${[
        JSON.stringify({ type: 'session', id: 'pi-parent' }),
        JSON.stringify({
          id: 'p1',
          parentId: null,
          type: 'message',
          timestamp: '2026-12-28T08:19:59.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'call_rec',
                name: 'subagent',
                arguments: {
                  description: 'Recorded worker',
                  prompt: 'Check pi docs',
                },
              },
              {
                type: 'toolCall',
                id: 'call_fb',
                name: 'subagent',
                arguments: {
                  description: 'Fallback worker',
                  prompt: 'Unique fallback prompt alpha-77',
                },
              },
              {
                type: 'toolCall',
                id: 'call_symlink',
                name: 'subagent',
                arguments: {
                  description: 'Symlinked worker',
                  prompt: 'Never match fallback prompt zzz',
                },
              },
            ],
          },
        }),
        JSON.stringify({
          id: 'p2',
          parentId: 'p1',
          type: 'message',
          timestamp: '2026-12-28T08:20:00.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'call_rec',
            content: [{ type: 'text', text: 'bg launched' }],
            details: { status: 'background', agentId: 'worker-rec' },
          },
        }),
        JSON.stringify({
          id: 'p3',
          parentId: 'p2',
          type: 'message',
          timestamp: '2026-12-28T08:20:01.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'call_symlink',
            content: [{ type: 'text', text: 'bg launched' }],
            details: { status: 'background', agentId: 'worker-link' },
          },
        }),
        JSON.stringify({
          type: 'custom',
          customType: 'subagents:record',
          data: {
            id: 'worker-rec',
            status: 'completed',
            type: 'researcher',
            description: 'Recorded worker',
            sessionFile: childRecorded,
          },
        }),
        JSON.stringify({
          type: 'custom',
          customType: 'subagents:record',
          data: {
            id: 'worker-link',
            status: 'running',
            type: 'researcher',
            description: 'Symlinked worker',
            sessionFile: childSymlink,
          },
        }),
      ].join('\n')}\n`,
    )
    const symlinkedParent = join(sessDir, '2026-12-28_parent-link.jsonl')
    symlinkSync(parentFile, symlinkedParent)

    const target = {
      engine: 'pi',
      binding: {
        kind: 'file' as const,
        engine: 'pi' as const,
        path: parentFile,
        sessionId: 'pi-parent',
      },
      machine: null,
      isArchived: false,
    }
    const localIO = makeLocalIO(home)

    const recRes = await readSubagentTranscript({
      target,
      toolUseId: 'call_rec',
      io: localIO,
    })
    expect(recRes.status).toBe('ready')
    expect(recRes.finished).toBe(true)
    expect(recRes.agentType).toBe('researcher')
    expect(
      recRes.messages.some((m) => m.text.includes('Pi docs verified.')),
    ).toBe(true)

    const fbRes = await readSubagentTranscript({
      target,
      toolUseId: 'call_fb',
      io: localIO,
    })
    expect(fbRes.status).toBe('ready')
    expect(
      fbRes.messages.some((m) => m.text.includes('Fallback child OK.')),
    ).toBe(true)

    // Remote SSH parity for pi-subagents (recorded + fallback).
    const remoteIO = makeRemoteIO('/local/unused', home)
    const remoteTarget = {
      ...target,
      machine: 'devbox',
      binding: {
        ...target.binding,
        path: '.pi/agent/sessions/proj/2026-12-28_parent.jsonl',
      },
    }
    const remoteRes = await readSubagentTranscript({
      target: remoteTarget,
      toolUseId: 'call_rec',
      io: remoteIO,
    })
    expect(remoteRes.status).toBe('ready')
    expect(
      remoteRes.messages.some((m) => m.text.includes('Pi docs verified.')),
    ).toBe(true)

    const remoteFbRes = await readSubagentTranscript({
      target: remoteTarget,
      toolUseId: 'call_fb',
      io: remoteIO,
    })
    expect(remoteFbRes.status).toBe('ready')
    expect(
      remoteFbRes.messages.some((m) => m.text.includes('Fallback child OK.')),
    ).toBe(true)

    // Remote Python probe must reject symlinked sessionFile & symlinked parent even inside ~/.pi/agent/sessions!
    const remoteSymlinkChild = await readSubagentTranscript({
      target: remoteTarget,
      toolUseId: 'call_symlink',
      io: remoteIO,
    })
    expect(remoteSymlinkChild.status).toBe('missing')

    const remoteList = await listPiSubagentRecords(
      '.pi/agent/sessions/proj/2026-12-28_parent.jsonl',
      'devbox',
      remoteIO,
    )
    const linkedRecord = remoteList.find((r) => r.id === 'worker-link')
    expect(linkedRecord?.exists).toBe(false)
    expect(linkedRecord?.sessionFile).toBeUndefined()

    const remoteSymlinkParent = await listPiSubagentRecords(
      '.pi/agent/sessions/proj/2026-12-28_parent-link.jsonl',
      'devbox',
      remoteIO,
    )
    expect(remoteSymlinkParent).toEqual([])
  })

  test('HerdrSubagentTranscriptService + HostServiceRouter serves live and archived:<id> RPC and rejects invalid toolUseId', async () => {
    const home = makeTempDir('vela-home-rpc-')
    const userData = makeTempDir('vela-ud-rpc-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const parentFile = join(projDir, 'live-s1.jsonl')
    const subDir = join(projDir, 'live-s1', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(parentFile, '{}\n')
    writeFileSync(
      join(subDir, 'agent-x1.meta.json'),
      JSON.stringify({
        toolUseId: 'toolu_arch_1',
        agentType: 'Explore',
        description: 'Archived subagent audit',
        finished: true,
      }),
    )
    writeFileSync(
      join(subDir, 'agent-x1.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-28T08:30:00.000Z',
        message: {
          id: 'sub-arch',
          role: 'assistant',
          content: [{ type: 'text', text: 'Archived subagent result!' }],
        },
      })}\n`,
    )

    const term = makeTerminal('t-live')
    let archivedList: unknown[] = []
    const archiveService = new HerdrArchiveService({
      userDataDir: userData,
      homeDir: home,
      io: makeLocalIO(home),
      client: {
        getSnapshot: () => ({
          connection: 'connected',
          socketPath: '/tmp/test.sock',
          version: '0.1.24',
          coreName: 'test',
          features: [],
          terminals: [term],
          machines: [],
          docs: {},
          templates: [],
          herdrAppAvailable: false,
          sessionTitles: {},
        }),
        get: async () => term,
        kill: async () => term,
        rm: async () => {},
        run: async () => term,
        label: async () => term,
        machineExec: async () => ({ code: 1, stdout: '', stderr: '' }),
        fileRead: async () => ({
          text: '',
          lines: 0,
          first: 1,
          last: 0,
          eof: true,
        }),
        setArchivedChats: (list) => {
          archivedList = list
        },
      },
      transcriptService: {
        resolveActiveBinding: async () => ({
          binding: {
            kind: 'file',
            engine: 'claude',
            path: parentFile,
            sessionId: 'live-s1',
            source: 'label',
          },
        }),
        getTranscript: async () => ({
          terminal: 't-live',
          binding: {
            kind: 'file',
            engine: 'claude',
            path: parentFile,
            sessionId: 'live-s1',
            source: 'label',
          },
          messages: [],
          hasEarlier: false,
          totalLines: 0,
        }),
      },
    })
    const archived = await archiveService.archiveTerminal('t-live')
    expect(archivedList.length).toBe(1)

    const subagentService = new HerdrSubagentTranscriptService({
      io: makeLocalIO(home),
      resolveLiveTarget: async (addr) =>
        addr === 't-live'
          ? {
              engine: 'claude',
              binding: {
                kind: 'file',
                engine: 'claude',
                path: parentFile,
                sessionId: 'live-s1',
              },
              machine: null,
              cwd: term.cwd,
              isArchived: false,
            }
          : null,
      resolveArchivedTarget: (archiveId) =>
        archiveService.resolveArchivedSubagentTarget(archiveId),
    })

    const router = new HostServiceRouter()
    const sender = { id: 1, isDestroyed: () => false, sendEvent: () => {} }
    router.registerDomain({
      contract: herdrRpcContract,
      handler: (payload) =>
        dispatchHerdrRequest(
          {} as never,
          {} as never,
          {} as never,
          sender,
          payload,
          undefined,
          { subagentTranscriptService: subagentService },
        ),
    })

    const liveRpc = (await router.dispatch(
      'herdr',
      {
        method: 'getSubagentTranscript',
        input: { terminal: 't-live', toolUseId: 'toolu_arch_1' },
      },
      { caller: 'bridge' },
    )) as {
      status: string
      finished: boolean
      messages: Array<{ text: string }>
    }
    expect(liveRpc.status).toBe('ready')
    expect(liveRpc.finished).toBe(true)
    expect(liveRpc.messages[0]?.text).toContain('Archived subagent result!')

    const archivedRpc = (await router.dispatch(
      'herdr',
      {
        method: 'getSubagentTranscript',
        input: {
          terminal: `archived:${archived.id}`,
          toolUseId: 'toolu_arch_1',
        },
      },
      { caller: 'bridge' },
    )) as {
      status: string
      finished: boolean
      messages: Array<{ text: string }>
    }
    expect(archivedRpc.status).toBe('ready')
    expect(archivedRpc.finished).toBe(true)
    expect(archivedRpc.messages[0]?.text).toContain('Archived subagent result!')

    await expect(
      router.dispatch(
        'herdr',
        {
          method: 'getSubagentTranscript',
          input: { terminal: 't-live', toolUseId: '../etc/passwd' },
        },
        { caller: 'bridge' },
      ),
    ).rejects.toThrow()
  })
})
