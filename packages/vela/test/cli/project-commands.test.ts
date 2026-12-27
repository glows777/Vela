import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProjectCommand } from '../../src/cli/project/command.ts'
import {
  type ProjectRpcClient,
  ProjectRpcError,
} from '../../src/cli/project/transport.ts'
import type { ProjectEnvContext } from '../../src/cli/project/types.ts'
import { parseArgs } from '../../src/cli/setup.ts'

const scratchDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

type RecordedCall = {
  request: Record<string, unknown>
  timeoutMs?: number
}

function createFakeClient(
  handler: (
    req: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ) => unknown,
  envContext: ProjectEnvContext = {
    projectSlug: 'alpha',
    projectId: 'proj_alpha',
    threadId: 'main_1',
    role: 'main',
  },
): { client: ProjectRpcClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const client: ProjectRpcClient = {
    mode: 'socket',
    endpoint: '/tmp/fake/projects.sock',
    envContext,
    async call<T = unknown>(
      request: Record<string, unknown>,
      options?: { timeoutMs?: number },
    ): Promise<T> {
      calls.push({ request, timeoutMs: options?.timeoutMs })
      return (await handler(request, options)) as T
    },
  }
  return { client, calls }
}

async function execCmd(
  argv: string[],
  client: ProjectRpcClient,
  opts?: {
    cwd?: string
    stdin?: Buffer
    isStdinTTY?: boolean
    readStdin?: () => Promise<Buffer>
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const parsed = parseArgs(['project', ...argv])
  expect(parsed.project).toBeDefined()
  let stdout = ''
  let stderr = ''
  const code = await runProjectCommand({
    command: parsed.project!,
    agentDir: '/tmp/unused',
    cwd: opts?.cwd ?? process.cwd(),
    hostEnv: {},
    client,
    isStdinTTY: opts?.isStdinTTY ?? opts?.stdin === undefined,
    readStdin:
      opts?.readStdin ?? (opts?.stdin ? async () => opts.stdin! : undefined),
    writeOut: (text) => {
      stdout += text
    },
    writeErr: (text) => {
      stderr += text
    },
  })
  return { code, stdout, stderr }
}

describe('vela project command execution & formatting', () => {
  test('auto-injects env projectSlug/threadId and respects explicit --project override', async () => {
    const { client, calls } = createFakeClient(() => ({
      project: {
        id: 'proj_alpha',
        slug: 'alpha',
        name: 'Alpha',
        goal: 'Ship v2',
        repos: [
          {
            id: 'r1',
            path: '/work/repo',
            machine: null,
            defaultBranch: 'main',
          },
        ],
        engineDefaults: {
          coordinator: { engine: 'claude', model: 'sonnet' },
          defaultThread: { engine: 'codex', effort: 'high' },
        },
        useAccountMemory: false,
        p2pEnabled: true,
        autoSleepIdleThreads: true,
        pinned: false,
        archived: false,
        mainTerminalAddress: 't1',
      },
      instructions: 'Keep changes minimal.',
      activeWork: '## Active work\n- Working on D1',
      threads: [
        {
          id: 'thr_1',
          title: 'CLI client',
          status: 'working',
          engine: 'codex',
          branch: 'vela/alpha/cli',
          worktreePath: '/tmp/wt1',
          pr: { number: 42, state: 'open' },
          todo: { completed: 2, total: 5 },
        },
      ],
      pendingProposals: [],
      pendingP2PApprovals: [],
      p2pGrants: [
        { key: 'alpha:beta', projects: ['alpha', 'beta'], grantedBy: 'user' },
      ],
    }))

    const r1 = await execCmd(['info'], client)
    expect(r1.code).toBe(0)
    expect(calls[0]!.request).toEqual({ method: 'info', projectSlug: 'alpha' })
    expect(r1.stdout).toContain('Project: Alpha (alpha)')
    expect(r1.stdout).toContain('Keep changes minimal.')
    expect(r1.stdout).toContain('PR #42 (open)')
    expect(r1.stdout).toContain('todo:2/5')
    expect(r1.stdout).toContain('alpha <-> beta')

    const r2 = await execCmd(['info', '--project', 'beta', '--json'], client)
    expect(r2.code).toBe(0)
    expect(calls[1]!.request).toEqual({ method: 'info', projectSlug: 'beta' })
    expect(JSON.parse(r2.stdout)).toMatchObject({
      project: { slug: 'alpha' },
    })
  })

  test('filters threads by --status and supports --proposals', async () => {
    const threads = [
      {
        id: 'thr_1',
        title: 'Blocked',
        status: 'waiting_human',
        engine: 'claude',
      },
      { id: 'thr_2', title: 'Coding', status: 'working', engine: 'codex' },
      { id: 'thr_3', title: 'Merged', status: 'done', engine: 'pi' },
    ]
    const { client } = createFakeClient((req) =>
      req.includeProposals
        ? {
            projectSlug: 'alpha',
            threads,
            proposals: [
              {
                id: 'prop_1',
                status: 'pending',
                items: [{ id: 'i1', status: 'pending', title: 'Next' }],
              },
            ],
          }
        : threads,
    )

    const r1 = await execCmd(
      ['threads', '--status', 'waiting_human', '--json'],
      client,
    )
    expect(r1.code).toBe(0)
    expect(JSON.parse(r1.stdout)).toHaveLength(1)
    expect(JSON.parse(r1.stdout)[0].id).toBe('thr_1')

    const r2 = await execCmd(
      ['threads', '--status', 'working', '--proposals'],
      client,
    )
    expect(r2.code).toBe(0)
    expect(r2.stdout).toContain('thr_2')
    expect(r2.stdout).not.toContain('thr_1')
    expect(r2.stdout).toContain('Proposals (1):')
  })

  test('propose supports --file, stdin JSON, repeatable --item, and rejects invalid JSON with exit 2', async () => {
    const dir = makeTempDir('vp-prop-')
    const jsonPath = join(dir, 'plan.json')
    writeFileSync(
      jsonPath,
      JSON.stringify({
        summary: 'Wave 4.5',
        proposals: [
          { title: 'CLI', repo: 'r1', engine: 'codex', prompt: 'Build CLI' },
        ],
      }),
    )

    const { client, calls } = createFakeClient((req) => ({
      id: 'prop_1',
      status: 'pending',
      summary: req.summary,
      items: (req.proposals as Array<{ title: string }>).map((p, idx) => ({
        id: `pitem_${idx + 1}`,
        status: 'pending',
        ...p,
      })),
    }))

    const fromFile = await execCmd(['propose', '--file', jsonPath], client)
    expect(fromFile.code).toBe(0)
    expect(calls[0]!.request).toMatchObject({
      method: 'propose',
      projectSlug: 'alpha',
      summary: 'Wave 4.5',
      createdByThreadId: 'main_1',
      proposals: [
        {
          title: 'CLI',
          repoId: 'r1',
          engine: { engine: 'codex' },
          prompt: 'Build CLI',
        },
      ],
    })

    const fromItems = await execCmd(
      [
        'propose',
        '--item',
        'Write tests',
        '--item',
        '{"title":"Update docs","engine":"pi"}',
      ],
      client,
    )
    expect(fromItems.code).toBe(0)
    expect(calls[1]!.request.proposals).toEqual([
      { title: 'Write tests' },
      { title: 'Update docs', engine: { engine: 'pi' } },
    ])

    const fromStdin = await execCmd(['propose', '--json'], client, {
      stdin: Buffer.from('[{"title":"From stdin"}]', 'utf8'),
    })
    expect(fromStdin.code).toBe(0)
    expect(JSON.parse(fromStdin.stdout).items[0].title).toBe('From stdin')

    const badJson = await execCmd(['propose'], client, {
      stdin: Buffer.from('{bad', 'utf8'),
    })
    expect(badJson.code).toBe(2)
    expect(badJson.stderr).toContain('Invalid proposal JSON')
  })

  test('read enriches waiting_human threads with pending Ask approval and skips getApproval for thread role', async () => {
    const mainHarness = createFakeClient((req) => {
      if (req.method === 'read') {
        return {
          projectSlug: 'alpha',
          thread: {
            id: 'thr_1',
            title: 'Deploy',
            status: 'waiting_human',
            engine: 'claude',
            terminalAddress: 't2',
          },
          terminal: {
            address: 't2',
            state: 'live',
            status: { state: 'blocked' },
          },
          todo: {
            completed: 1,
            total: 2,
            items: [
              { text: 'Build', status: 'completed' },
              { text: 'Deploy', status: 'in_progress' },
            ],
          },
          messages: [{ role: 'assistant', text: 'Need permission to push' }],
        }
      }
      if (req.method === 'getApproval') {
        return {
          projectSlug: 'alpha',
          threadId: 'thr_1',
          version: 3,
          promptFingerprint: 'sha256:abc',
          snapshot: {
            parsed: {
              title: 'Run git push?',
              context: { command: 'git push origin main' },
              options: [{ label: 'Yes' }, { label: 'No' }],
            },
          },
        }
      }
      throw new Error(`Unexpected method ${String(req.method)}`)
    })

    const res = await execCmd(['read', 'thr_1'], mainHarness.client)
    expect(res.code).toBe(0)
    expect(mainHarness.calls.map((c) => c.request.method)).toEqual([
      'read',
      'getApproval',
    ])
    expect(res.stdout).toContain('Todo (1/2):')
    expect(res.stdout).toContain('Pending Approval (v3, sha256:abc):')
    expect(res.stdout).toContain('Command: git push origin main')

    const workerHarness = createFakeClient(
      (req) => {
        if (req.method === 'read') {
          return {
            projectSlug: 'alpha',
            thread: {
              id: 'thr_1',
              title: 'Deploy',
              status: 'waiting_human',
              engine: 'claude',
              terminalAddress: 't2',
            },
            terminal: {
              address: 't2',
              state: 'live',
              status: { state: 'blocked' },
            },
            todo: null,
            messages: [],
          }
        }
        throw new Error(
          'getApproval should not be called automatically for thread role',
        )
      },
      { projectSlug: 'alpha', threadId: 'thr_2', role: 'thread' },
    )
    const workerRes = await execCmd(['read', 'thr_1'], workerHarness.client)
    expect(workerRes.code).toBe(0)
    expect(workerHarness.calls.map((c) => c.request.method)).toEqual(['read'])
  })

  test('resolve supports optional --summary persisted via memory.quickAdd and caps long titles at 256 chars', async () => {
    const longTitle = 'A'.repeat(400)
    const { client, calls } = createFakeClient((req) => {
      if (req.method === 'resolve') {
        return {
          id: req.threadId,
          title: req.threadId === 'thr_long' ? longTitle : 'Fix parser',
          status: 'done',
        }
      }
      if (req.method === 'memory' && req.action === 'quickAdd') {
        return {
          layer: 'project',
          filename: 'resolved-fix-parser.md',
          name: req.name,
          type: 'project',
        }
      }
      throw new Error('unexpected')
    })

    const simple = await execCmd(['resolve', 'thr_1'], client)
    expect(simple.code).toBe(0)
    expect(calls).toHaveLength(1)

    const withSummary = await execCmd(
      ['resolve', 'thr_1', '--summary', 'Fixed UTF-8 split bug'],
      client,
    )
    expect(withSummary.code).toBe(0)
    expect(calls).toHaveLength(3)
    expect(calls[2]!.request).toMatchObject({
      method: 'memory',
      action: 'quickAdd',
      projectSlug: 'alpha',
      text: 'Fixed UTF-8 split bug',
      sourceThreadId: 'thr_1',
    })
    expect(withSummary.stdout).toContain(
      'Summary saved to memory: resolved-fix-parser.md',
    )

    const withLongTitle = await execCmd(
      ['resolve', 'thr_long', '--summary', 'Completed'],
      client,
    )
    expect(withLongTitle.code).toBe(0)
    const quickAddName = String(calls[4]!.request.name)
    expect(quickAddName.length).toBe(256)
    expect(quickAddName.startsWith('Resolved: AAA')).toBe(true)
  })

  test('library register-artifact uploads local text/binary files inline and chunked library read prints next offset', async () => {
    const dir = makeTempDir('vp-lib-')
    const textFile = join(dir, 'summary.md')
    const binFile = join(dir, 'chart.bin')
    writeFileSync(textFile, '# Results\nOK\n', 'utf8')
    writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

    const { client, calls } = createFakeClient((req) => {
      if (req.method === 'library' && req.action === 'registerArtifact') {
        return {
          path: `Artifacts/${String(req.relativePath)}`,
          sizeBytes: 12,
          description: req.description,
        }
      }
      if (req.method === 'library' && req.action === 'readFile') {
        return {
          path: req.targetPath,
          name: 'big.log',
          mimeType: 'text/plain',
          encoding: 'utf8',
          content: 'chunk-1',
          offset: 0,
          bytesRead: 7,
          totalBytes: 20,
          nextOffset: 7,
          hasMore: true,
        }
      }
      return {}
    })

    const regText = await execCmd(
      ['library', 'register-artifact', 'summary.md', '--title', 'Summary'],
      client,
      { cwd: dir },
    )
    expect(regText.code).toBe(0)
    expect(calls[0]!.request).toMatchObject({
      method: 'library',
      action: 'registerArtifact',
      relativePath: 'summary.md',
      content: '# Results\nOK\n',
      encoding: 'utf8',
      description: 'Summary',
      sourceThreadId: 'main_1',
    })

    const regBin = await execCmd(
      [
        'library',
        'register-artifact',
        'out/chart.bin',
        '--file',
        binFile,
        '--title',
        'Chart',
      ],
      client,
      { cwd: dir },
    )
    expect(regBin.code).toBe(0)
    expect(calls[1]!.request).toMatchObject({
      relativePath: 'out/chart.bin',
      encoding: 'base64',
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).toString(
        'base64',
      ),
    })

    // UTF-8 BOM must be preserved byte-for-byte when uploading artifact files (e.g. UTF-8 CSV).
    const bomFile = join(dir, 'bom.csv')
    const bomBytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63])
    writeFileSync(bomFile, bomBytes)
    const regBom = await execCmd(
      ['library', 'register-artifact', 'bom.csv', '--title', 'BOM CSV'],
      client,
      { cwd: dir },
    )
    expect(regBom.code).toBe(0)
    const bomReq = calls[2]!.request
    expect(bomReq.encoding).toBe('utf8')
    expect(Buffer.from(String(bomReq.content), 'utf8')).toEqual(bomBytes)

    // Non-TTY subprocess registering an already-existing host artifact must never block on stdin.
    const regHostExisting = await execCmd(
      [
        'library',
        'register-artifact',
        'Artifacts/already-on-host.md',
        '--title',
        'Host Artifact',
      ],
      client,
      {
        cwd: dir,
        isStdinTTY: false,
        readStdin: () => {
          throw new Error('should not read stdin unless --file - is passed')
        },
      },
    )
    expect(regHostExisting.code).toBe(0)
    expect(calls[3]!.request).toMatchObject({
      method: 'library',
      action: 'registerArtifact',
      relativePath: 'Artifacts/already-on-host.md',
      description: 'Host Artifact',
    })
    expect(calls[3]!.request.content).toBeUndefined()

    const regStdin = await execCmd(
      [
        'library',
        'register-artifact',
        'piped.txt',
        '--file',
        '-',
        '--title',
        'Piped',
      ],
      client,
      { cwd: dir, stdin: Buffer.from('piped body', 'utf8') },
    )
    expect(regStdin.code).toBe(0)
    expect(calls[4]!.request).toMatchObject({
      relativePath: 'piped.txt',
      content: 'piped body',
      encoding: 'utf8',
    })

    // Oversized local file fails pre-read via stat() check with exit code 2 without issuing RPC.
    const hugeFile = join(dir, 'huge.bin')
    writeFileSync(hugeFile, '')
    truncateSync(hugeFile, 9 * 1024 * 1024)
    const callsBeforeOversize = calls.length
    const oversizeFileRes = await execCmd(
      [
        'library',
        'register-artifact',
        'huge.bin',
        '--file',
        hugeFile,
        '--title',
        'Too Big',
      ],
      client,
      { cwd: dir },
    )
    expect(oversizeFileRes.code).toBe(2)
    expect(oversizeFileRes.stderr).toContain('inline RPC limit')
    expect(calls.length).toBe(callsBeforeOversize)

    const b64OversizeFile = join(dir, 'almost-huge.bin')
    writeFileSync(b64OversizeFile, '')
    truncateSync(b64OversizeFile, 7 * 1024 * 1024)
    const b64OversizeRes = await execCmd(
      [
        'library',
        'register-artifact',
        'almost-huge.bin',
        '--base64',
        '--title',
        'Base64 Too Big',
      ],
      client,
      { cwd: dir },
    )
    expect(b64OversizeRes.code).toBe(2)
    expect(b64OversizeRes.stderr).toContain('Base64-encoded')
    expect(calls.length).toBe(callsBeforeOversize)

    const readChunk = await execCmd(
      ['library', 'read', 'big.log', '--offset', '0', '--max-bytes', '7'],
      client,
    )
    expect(readChunk.code).toBe(0)
    expect(readChunk.stdout).toContain('More bytes available: --offset 7')
    expect(readChunk.stdout).toContain('chunk-1')
  })

  test('message ask scales transport timeout beyond --timeout and handles memory/steer/spawn/handoff/errors', async () => {
    const { client, calls } = createFakeClient((req) => {
      if (req.method === 'message' && req.action === 'ask') {
        return {
          status: 'replied',
          fromProjectSlug: 'alpha',
          toProjectSlug: 'beta',
          correlationId: 'c1',
          reply: 'Ready!',
        }
      }
      if (req.method === 'memory' && req.action === 'read') {
        return null
      }
      if (req.method === 'steer') {
        throw new ProjectRpcError({
          kind: 'rpc',
          status: 403,
          message: 'Role "thread" is not authorized to invoke projects.steer.',
        })
      }
      if (req.method === 'handoff') {
        return {
          project: { name: 'Alpha', slug: 'alpha' },
          launched: {
            threadId: 'main_2',
            engine: 'codex',
            terminal: { address: 't9' },
          },
          previousMain: {
            id: 'main_1',
            engine: 'claude',
            terminalAddress: 't1',
            reason: 'Rotate',
          },
        }
      }
      return {}
    })

    const askRes = await execCmd(
      ['message', 'ask', 'beta', 'Status?', '--timeout', '45000'],
      client,
    )
    expect(askRes.code).toBe(0)
    expect(calls[0]!.timeoutMs).toBeGreaterThanOrEqual(60_000)
    expect(askRes.stdout).toContain('Reply: Ready!')

    const missingMem = await execCmd(['memory', 'read', 'missing.md'], client)
    expect(missingMem.code).toBe(1)
    expect(missingMem.stderr).toContain('not found')

    const forbidden = await execCmd(['steer', 'thr_1', 'hello'], client)
    expect(forbidden.code).toBe(4)
    expect(forbidden.stderr).toContain('[403 Forbidden]')

    const handoff = await execCmd(
      ['handoff', '--engine', 'codex', '--reason', 'Rotate'],
      client,
    )
    expect(handoff.code).toBe(0)
    expect(handoff.stdout).toContain(
      'New Main: main_2 (engine=codex, terminal=t9)',
    )
    expect(handoff.stdout).toContain(
      'Previous Main archived (read-only): main_1',
    )
  })
})
