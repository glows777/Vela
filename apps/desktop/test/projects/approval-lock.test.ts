import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectHandoffService } from '../../src/main/projects/handoff.ts'
import {
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import {
  computeApprovalFingerprint,
  type ProjectApprovalAdapter,
  ProjectConflictError,
  ProjectOrchestrator,
} from '../../src/main/projects/orchestrator.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  extractThreadOutputExcerpt,
  truncateHeadTail,
} from '../../src/main/projects/truncation.ts'
import type { Message } from '../../src/shared/bridge-messages.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'ask-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# ask lock test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function makeApprovalSnapshot(
  address: string,
  overrides: {
    turn?: number
    foregroundPid?: number | null
    title?: string
    command?: string
    promptKey?: string
  } = {},
): HerdrApprovalSnapshot {
  const title = overrides.title ?? 'Run shell command?'
  const command = overrides.command ?? 'bun test'
  return {
    address,
    foregroundPid:
      overrides.foregroundPid !== undefined ? overrides.foregroundPid : 4242,
    turn: overrides.turn ?? 3,
    statusKind: 'permission',
    observedAtMs: Date.now(),
    promptKey: overrides.promptKey ?? `key:${title}:${command}`,
    parsed: {
      kind: 'permission',
      mode: 'numbered',
      title,
      screen: `${title}\n${command}\n1. Allow\n2. Deny`,
      context: { title: 'Bash command', detail: [command], command, notes: [] },
      options: [
        { label: 'Allow', number: '1', keys: ['1', 'enter'], primary: true },
        { label: 'Deny', number: '2', keys: ['2', 'enter'] },
      ],
    },
  }
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Head 1/3 + Tail 2/3 tail-preserving truncation', () => {
  test('preserves opening 1/3 and final 2/3 conclusions/PR URLs with exact omitted-char marker', () => {
    const short = truncateHeadTail('short output', 200)
    expect(short.truncated).toBe(false)
    expect(short.omittedChars).toBe(0)
    expect(short.text).toBe('short output')

    const headPart = 'HEADER_CONTEXT: investigating auth token race condition. '
    const middleNoise = 'verbose debug log line 0123456789\n'.repeat(120)
    const tailPart =
      'FINAL CONCLUSION: fixed lock ordering bug.\nPR: https://github.com/glows777/Vela/pull/4242\nERROR_STACK: zero failures.'
    const full = `${headPart}${middleNoise}${tailPart}`

    const res = truncateHeadTail(full, 360)
    expect(res.truncated).toBe(true)
    expect(res.text.length).toBeLessThanOrEqual(360)
    expect(res.text).toContain('HEADER_CONTEXT: investigating auth')
    expect(res.text).toContain('FINAL CONCLUSION: fixed lock ordering bug.')
    expect(res.text).toContain('https://github.com/glows777/Vela/pull/4242')
    expect(res.text).toContain(`… [omitted ${res.omittedChars} chars] …`)
    expect(res.omittedChars).toBe(
      res.originalLength - res.headChars - res.tailChars,
    )
    expect(res.tailChars).toBeGreaterThanOrEqual(res.headChars * 1.9)
    expect(res.headChars).toBeGreaterThan(80)

    // Never splits UTF-16 surrogate pairs
    const emojiStr = `${'🚀'.repeat(40)}${'x'.repeat(500)}${'🎯'.repeat(60)}`
    const emojiTrunc = truncateHeadTail(emojiStr, 150)
    expect(emojiTrunc.text.length).toBeLessThanOrEqual(150)
    expect(emojiTrunc.text.includes('\uFFFD')).toBe(false)
  })

  test('extractThreadOutputExcerpt reads only latest assistant message (never entire transcript)', () => {
    const msgs: Pick<Message, 'role' | 'text'>[] = [
      { role: 'user', text: 'Run audit' },
      { role: 'assistant', text: 'OLD_TURN_SECRET_SHOULD_NOT_BE_COPIED' },
      { role: 'user', text: 'Now fix it' },
      {
        role: 'assistant',
        text: `${'step '.repeat(200)}DONE_PR_URL: https://github.com/glows777/Vela/pull/777`,
      },
    ]
    const excerpt = extractThreadOutputExcerpt({
      messages: msgs,
      maxChars: 240,
    })
    expect(excerpt).not.toBeNull()
    expect(excerpt!.text).not.toContain('OLD_TURN_SECRET_SHOULD_NOT_BE_COPIED')
    expect(excerpt!.text).toContain(
      'DONE_PR_URL: https://github.com/glows777/Vela/pull/777',
    )
  })
})

describe('Unified Ask 409 optimistic lock', () => {
  test('rejects stale fingerprint/version/promptKey, expired prompts, concurrent races, and unblocks repeat identical prompts in the same turn', async () => {
    const agentDir = makeTempDir('vela-ask-agent-')
    const fakeHome = makeTempDir('vela-ask-home-')
    const repo = initGitRepo()
    const store = new ProjectStore({ agentDir, env: {} })
    const memoryService = new ProjectMemoryService({ store })
    const libraryService = new ProjectLibraryService({ store })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    cleanupCallbacks.push(() => worktreeService.dispose())

    let seq = 1
    const terminals = new Map<string, HerdrTerminal>()
    const approvals = new Map<string, HerdrApprovalSnapshot | null>()
    const resolvedApprovals: HerdrResolveApprovalInput[] = []
    let resolveHook:
      | ((
          input: HerdrResolveApprovalInput,
        ) => Promise<HerdrResolveApprovalResult>)
      | null = null

    const getSnapshot = (): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/ask-hc.sock',
      version: '0.1.23',
      coreName: 'local',
      features: ['automatic_input'],
      terminals: [...terminals.values()],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    })

    const herdrClient: ProjectHerdrClient = {
      getSnapshot,
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        const address = `a${seq++}`
        const term: HerdrTerminal = {
          address,
          machine: null,
          engine: input.argv?.[0] ?? null,
          name: null,
          title: '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 6100 + seq,
          parent: null,
          cols: 120,
          rows: 40,
          keep: true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'working' },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: '',
        }
        terminals.set(address, term)
        return term
      },
      async get(address) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Missing terminal ${address}`)
        return found
      },
      async label(address, labels) {
        const found = terminals.get(address)!
        const updated = { ...found, labels: { ...found.labels, ...labels } }
        terminals.set(address, updated)
        return updated
      },
    }

    const approvalAdapter: ProjectApprovalAdapter = {
      async getApproval(address) {
        return approvals.get(address) ?? null
      },
      async resolveApproval(input) {
        resolvedApprovals.push(input)
        if (resolveHook) return await resolveHook(input)
        return { ok: true, via: 'automatic_input' }
      },
    }

    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      launchOptions: { home: fakeHome, env: {} },
    })
    const handoff = new ProjectHandoffService({
      store,
      memoryService,
      launcher,
      herdrClient,
    })
    const orchestrator = new ProjectOrchestrator({
      store,
      launcher,
      handoff,
      herdrClient,
      approval: approvalAdapter,
    })
    cleanupCallbacks.push(() => orchestrator.dispose())

    const proj = await store.createProject({
      name: 'Ask Lock',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const worker = await orchestrator.spawnThread(proj.slug, {
      title: 'Dangerous Shell Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    const safePrompt = makeApprovalSnapshot(worker.terminal.address, {
      title: 'Run safe unit tests?',
      command: 'bun test apps/desktop/test/projects/',
    })
    const dangerPrompt = makeApprovalSnapshot(worker.terminal.address, {
      title: 'Delete production directory?',
      command: 'rm -rf /important/prod',
    })
    expect(computeApprovalFingerprint(safePrompt)).not.toBe(
      computeApprovalFingerprint(dangerPrompt),
    )

    approvals.set(worker.terminal.address, safePrompt)
    const seen = await orchestrator.getThreadApproval(
      proj.slug,
      worker.thread.id,
    )
    expect(seen).not.toBeNull()
    expect(seen!.version).toBe(1)

    // Missing optimistic lock fails loudly
    await expect(
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toThrow(/Optimistic lock required/i)

    // Prompt changes to dangerous command -> 409 prompt_fingerprint_mismatch, ZERO keystrokes!
    approvals.set(worker.terminal.address, dangerPrompt)
    await expect(
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: seen!.version,
        promptFingerprint: seen!.promptFingerprint,
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toMatchObject({
      status: 409,
      statusCode: 409,
      reason: 'prompt_fingerprint_mismatch',
    })
    expect(resolvedApprovals).toHaveLength(0)

    const fresh = await orchestrator.getThreadApproval(
      proj.slug,
      worker.thread.id,
    )
    expect(fresh!.version).toBe(2)

    // Stale version & mismatched expectedPromptKey -> 409 with ZERO keystrokes
    await expect(
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: 1,
        promptFingerprint: fresh!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'version_mismatch' })
    await expect(
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: fresh!.version,
        promptFingerprint: fresh!.promptFingerprint,
        expectedPromptKey: 'key:wrong-prompt-key',
        action: { kind: 'select', optionIndex: 1 },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'prompt_key_mismatch' })
    expect(resolvedApprovals).toHaveLength(0)

    // Concurrent double-resolve race -> EXACTLY 1 succeeds, 1 throws 409 already_resolved
    resolveHook = async () => {
      await Bun.sleep(25)
      return { ok: true, via: 'automatic_input' }
    }
    const [r1, r2] = await Promise.allSettled([
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: fresh!.version,
        promptFingerprint: fresh!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      }),
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: fresh!.version,
        promptFingerprint: fresh!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      }),
    ])
    expect([r1, r2].filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = [r1, r2].filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    )
    expect(rejected).toHaveLength(1)
    expect(rejected[0]!.reason).toBeInstanceOf(ProjectConflictError)
    expect((rejected[0]!.reason as ProjectConflictError).status).toBe(409)
    expect(resolvedApprovals).toHaveLength(1)

    // While un-dismissed on screen, getThreadApproval hides consumed prompt (returns null),
    // while stale resolve still throws 409 already_resolved.
    expect(
      await orchestrator.getThreadApproval(proj.slug, worker.thread.id),
    ).toBeNull()
    await expect(
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: fresh!.version,
        promptFingerprint: fresh!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'already_resolved' })

    // Once prompt clears (snapshot === null), asking identical prompt again in same turn succeeds!
    resolveHook = null
    approvals.set(worker.terminal.address, null)
    expect(
      await orchestrator.getThreadApproval(proj.slug, worker.thread.id),
    ).toBeNull()
    approvals.set(worker.terminal.address, dangerPrompt)
    const repeat = await orchestrator.getThreadApproval(
      proj.slug,
      worker.thread.id,
    )
    expect(repeat).not.toBeNull()
    expect(repeat!.version).toBeGreaterThan(fresh!.version)
    const repeatRes = await orchestrator.resolveThreadApproval(
      proj.slug,
      worker.thread.id,
      {
        expectedVersion: repeat!.version,
        promptFingerprint: repeat!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      },
    )
    expect(repeatRes.ok).toBe(true)

    // Expired prompt throws 409 approval_expired; live TOCTOU staleness maps to 409 prompt_changed
    approvals.set(worker.terminal.address, null)
    await expect(
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: repeat!.version,
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'approval_expired' })

    const thirdPrompt = makeApprovalSnapshot(worker.terminal.address, {
      title: 'Confirm push?',
      command: 'git push',
      turn: 4,
    })
    approvals.set(worker.terminal.address, thirdPrompt)
    const third = await orchestrator.getThreadApproval(
      proj.slug,
      worker.thread.id,
    )
    resolveHook = async () => ({
      ok: false,
      stale: true,
      reason: 'prompt_changed',
    })
    await expect(
      orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: third!.version,
        promptFingerprint: third!.promptFingerprint,
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'prompt_changed' })
  })
})
