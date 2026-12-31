/**
 * Domain tests for the unified five-engine adapter registry (`adapters/registry.ts`)
 * covering exhaustive registration, title extraction/cleaning, rewind/branch capability
 * dispatch, worktree trust strategy dispatch, oversized-line salvage, and active
 * subagent fold dispatch across `claude`, `codex`, `agy`, `pi`, and `vela`.
 */

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  ADAPTER_REGISTRY,
  getHerdrEngineAdapter,
  isHerdrEngineId,
  listConversationRewindEngines,
  listHerdrEngineAdapters,
  REGISTERED_ENGINE_IDS,
  requireHerdrEngineAdapter,
} from '../src/main/herdr/adapters/registry.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import { parsePiPastHead } from '../src/main/herdr/past-sessions-scope.ts'
import { extractSessionTitleForBinding } from '../src/main/herdr/session-title-extract.ts'
import {
  createPendingSubagentFoldState,
  foldPendingSubagentLine,
  snapshotPendingSubagents,
} from '../src/main/herdr/subagent-active-detect.ts'
import {
  compactOversizedLine,
  salvageTruncatedOversizedLine,
} from '../src/main/herdr/transcript-byte-salvage.ts'

const tempRoots: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeLocalIo(homeDir: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    readLines: async () => ({
      text: '',
      first: 1,
      last: 0,
      lines: 0,
      eof: true,
    }),
    readLocalFile: async () => null,
    exec: async () => ({ code: 1, stdout: '', stderr: '' }),
  }
}

describe('5-Engine Capability Driver Registry completeness', () => {
  it('registers all 5 canonical engines and normalizes known aliases', () => {
    expect(REGISTERED_ENGINE_IDS).toEqual([
      'claude',
      'codex',
      'agy',
      'pi',
      'vela',
    ])
    expect(listHerdrEngineAdapters().map((d) => d.id)).toEqual(
      REGISTERED_ENGINE_IDS,
    )
    for (const id of REGISTERED_ENGINE_IDS) {
      expect(isHerdrEngineId(id)).toBe(true)
      expect(ADAPTER_REGISTRY[id].id).toBe(id)
      expect(requireHerdrEngineAdapter(id).id).toBe(id)
      expect(ADAPTER_REGISTRY[id].capabilities.modelControlMode).toMatch(
        /^(?:slash|tui-picker-fallback)$/,
      )
    }
    expect(getHerdrEngineAdapter('claude-code')?.id).toBe('claude')
    expect(getHerdrEngineAdapter('antigravity')?.id).toBe('agy')
    expect(getHerdrEngineAdapter('unknown')).toBeUndefined()
    expect(getHerdrEngineAdapter(null)).toBeUndefined()
  })

  it('derives conversation rewind engine sets and point-mode matrices per driver', () => {
    expect([
      ...listConversationRewindEngines({ includeVelaRpc: false }),
    ]).toEqual(['claude', 'codex', 'agy', 'pi'])
    expect([
      ...listConversationRewindEngines({ includeVelaRpc: true }),
    ]).toEqual(['claude', 'codex', 'agy', 'pi', 'vela'])

    // Agy natively offers both & conversation even without Git checkpoints.
    expect(
      requireHerdrEngineAdapter('agy').rewind.listPointModes({
        canConv: true,
        canCode: false,
      }),
    ).toEqual(['both', 'conversation'])
    expect(
      requireHerdrEngineAdapter('agy').rewind.listPointModes({
        canConv: true,
        canCode: true,
      }),
    ).toEqual(['both', 'conversation', 'code'])

    // File-fork and RPC engines only offer `both` when code checkpoints exist.
    for (const id of ['claude', 'codex', 'pi', 'vela'] as const) {
      expect(
        requireHerdrEngineAdapter(id).rewind.listPointModes({
          canConv: true,
          canCode: false,
        }),
      ).toEqual(['conversation'])
      expect(
        requireHerdrEngineAdapter(id).rewind.listPointModes({
          canConv: true,
          canCode: true,
        }),
      ).toEqual(['both', 'conversation', 'code'])
    }

    // Verify branching & session label capability matrix.
    expect(requireHerdrEngineAdapter('agy').rewind.supportsBranchLocal).toBe(
      false,
    )
    expect(requireHerdrEngineAdapter('vela').rewind.supportsBranchLocal).toBe(
      true,
    )
    expect(requireHerdrEngineAdapter('vela').rewind.supportsBranchRemote).toBe(
      false,
    )
    expect(
      requireHerdrEngineAdapter('pi').transcript.buildSessionLabels(
        's1',
        '/tmp/s1.jsonl',
      ),
    ).toEqual({
      'vela.session': 'pi:id:s1',
      'pi.session_file': '/tmp/s1.jsonl',
    })
    expect(
      requireHerdrEngineAdapter('pi').rewind.buildResumeRef({
        sessionId: 's1',
        file: '/tmp/s1.jsonl',
      }),
    ).toEqual({ sessionId: 's1', path: '/tmp/s1.jsonl' })
    expect(
      requireHerdrEngineAdapter('codex').rewind.buildResumeRef({
        sessionId: 's1',
        file: '/tmp/s1.jsonl',
      }),
    ).toEqual({ sessionId: 's1' })
  })
})

describe('driver title extraction and cleaning across engines', () => {
  it('strips Pi <skill> XML consistently in both live title extraction and past-session head parsing', async () => {
    const home = makeTempDir('vela-drv-pi-')
    const piDir = join(home, '.pi', 'agent', 'sessions', '--proj--')
    mkdirSync(piDir, { recursive: true })
    const filePath = join(piDir, '2026-12-31_pi123.jsonl')
    const rawPrompt =
      '<skill name="live-verify" location="/tmp/s">instructions</skill>\n\nVerify dark theme contrast'
    const content = [
      JSON.stringify({ type: 'session', id: 'pi123', cwd: '/proj' }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: rawPrompt },
      }),
    ].join('\n')
    writeFileSync(filePath, `${content}\n`, 'utf8')

    const liveTitle = await extractSessionTitleForBinding({
      binding: {
        kind: 'file',
        engine: 'pi',
        sessionId: 'pi123',
        path: filePath,
        source: 'label',
      },
      on: null,
      io: makeLocalIo(home),
    })
    expect(liveTitle).toBe('Verify dark theme contrast')

    const pastHead = parsePiPastHead(content)
    expect(pastHead?.title).toBe('Verify dark theme contrast')
    expect(pastHead?.cwd).toBe('/proj')
  })

  it('extracts Codex titles from compressed .jsonl.zst rollouts via unified transcript-store I/O', async () => {
    const home = makeTempDir('vela-drv-codex-')
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '31')
    mkdirSync(codexDir, { recursive: true })
    const sid = '33333333-4444-5555-6666-777777777777'
    const zstPath = join(
      codexDir,
      `rollout-2026-12-31T10-00-00-${sid}.jsonl.zst`,
    )
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: '/w' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: 'Compressed rollout title check',
        },
      }),
    ].join('\n')
    writeFileSync(zstPath, zstdCompressSync(Buffer.from(`${lines}\n`, 'utf8')))

    const title = await extractSessionTitleForBinding({
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: sid,
        path: zstPath,
        source: 'label',
      },
      on: null,
      io: makeLocalIo(home),
    })
    expect(title).toBe('Compressed rollout title check')
    expect(
      requireHerdrEngineAdapter('codex').transcript.idFromPath?.(zstPath),
    ).toBe(sid)
  })
})

describe('driver trust, salvage, and active-subagent dispatch', () => {
  it('dispatches worktree trust strategies and CLI flag merging per engine', () => {
    expect(requireHerdrEngineAdapter('claude').trust.mode).toBe('config_write')
    expect(requireHerdrEngineAdapter('claude').trust.needsRemoteWriteLock).toBe(
      true,
    )
    expect(requireHerdrEngineAdapter('codex').trust.mode).toBe('config_write')
    expect(
      requireHerdrEngineAdapter('codex').trust.revokesOnWorktreeRemove,
    ).toBe(true)

    const agyFlags =
      requireHerdrEngineAdapter('agy').trust.buildCliTrustFlags('/wt/a')
    expect(agyFlags).toEqual([
      '--settings',
      JSON.stringify({ trustedWorkspaces: ['/wt/a'] }),
    ])
    const mergedAgy = requireHerdrEngineAdapter('agy').trust.applyTrustArgv(
      ['agy', '--settings', JSON.stringify({ theme: 'dark' }), '--', 'hi'],
      agyFlags,
    )
    expect(JSON.parse(mergedAgy[2]!)).toEqual({
      theme: 'dark',
      trustedWorkspaces: ['/wt/a'],
    })

    const piDriver = requireHerdrEngineAdapter('pi')
    expect(piDriver.trust.buildCliTrustFlags('/wt/a')).toEqual(['--approve'])
    expect(
      piDriver.trust.applyTrustArgv(['pi', '--no-approve'], ['--approve']),
    ).toEqual(['pi', '--no-approve'])
    expect(
      piDriver.trust.applyTrustArgv(['pi', 'prompt'], ['--approve']),
    ).toEqual(['pi', '--approve', 'prompt'])
  })

  it('dispatches oversized-line salvage and active subagent fold across all 4 file-backed engines', () => {
    const big = 'x'.repeat(100_000)
    for (const engine of ['claude', 'codex', 'pi', 'agy'] as const) {
      const sample =
        engine === 'claude'
          ? JSON.stringify({
              type: 'user',
              uuid: 'u1',
              message: { role: 'user', content: big },
            })
          : engine === 'codex'
            ? JSON.stringify({
                type: 'response_item',
                payload: {
                  type: 'function_call_output',
                  call_id: 'c1',
                  output: big,
                },
              })
            : engine === 'pi'
              ? JSON.stringify({
                  type: 'message',
                  id: 'p1',
                  message: { role: 'toolResult', content: big },
                })
              : JSON.stringify({
                  type: 'GENERIC',
                  status: 'DONE',
                  content: big,
                })
      const compacted = compactOversizedLine(sample, engine)
      expect(compacted.length).toBeLessThan(sample.length)
      expect(() => JSON.parse(compacted)).not.toThrow()

      const salvaged = salvageTruncatedOversizedLine(
        Buffer.from(sample.slice(0, 128), 'utf8'),
        Buffer.from(sample.slice(-64), 'utf8'),
        engine,
      )
      expect(salvaged).toBeTruthy()
      expect(() => JSON.parse(salvaged)).not.toThrow()
    }

    const foldPi = createPendingSubagentFoldState('pi')
    foldPendingSubagentLine(
      foldPi,
      JSON.stringify({
        type: 'custom',
        customType: 'subagents:record',
        timestamp: '2026-12-31T10:00:00Z',
        data: { id: 'sub-1', status: 'running', description: 'Explore' },
      }),
      1000,
    )
    const pendingPi = snapshotPendingSubagents(foldPi)
    expect(pendingPi).toHaveLength(1)
    expect(pendingPi[0]?.agentId).toBe('sub-1')
  })
})
