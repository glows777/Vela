import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VELA_PROJECT_SESSION_CONTEXT } from '../../src/main/herdr/host-context.ts'
import { HcReplyError } from '../../src/main/herdr/transport.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  ProjectHandoffService,
  renderActiveWorkMarkdown,
} from '../../src/main/projects/handoff.ts'
import {
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { ProjectOrchestrator } from '../../src/main/projects/orchestrator.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { reconcileProjects } from '../../src/main/projects/reconciler.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_MAIN_ARCHIVE_ROLE,
  PROJECT_READONLY_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectEngineId,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'handoff-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# handoff test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function createHandoffHarness() {
  const agentDir = makeTempDir('vela-handoff-agent-')
  const fakeHome = makeTempDir('vela-handoff-home-')
  const repo = initGitRepo()
  const store = new ProjectStore({ agentDir, env: {} })
  const memoryService = new ProjectMemoryService({ store })
  const libraryService = new ProjectLibraryService({ store })
  const worktreeService = new GitWorktreeService({ home: fakeHome })
  cleanupCallbacks.push(() => worktreeService.dispose())

  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const sentMessages: Array<{ terminal: string; text: string }> = []
  let sendFailure: Error | null = null
  let disableSend = false
  let transientUnavailableLeft = 0
  let labelFailureHook:
    | ((address: string, labels: Record<string, string>) => Error | null)
    | null = null

  const getSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/handoff-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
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
      const address = `m${seq++}`
      const term: HerdrTerminal = {
        address,
        machine: input.on ?? null,
        engine: input.argv?.[0] ?? null,
        name: input.name ?? null,
        title: input.name ?? '',
        labels: { ...(input.labels ?? {}) },
        argv: [...(input.argv ?? [])],
        cwd: input.cwd ?? '',
        state: 'live',
        created_ms: 10_000 + seq * 100,
        finished_ms: null,
        pid: 7000 + seq,
        parent: null,
        cols: 120,
        rows: 40,
        keep: input.keep === true,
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
    async get(address: string): Promise<HerdrTerminal> {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      return found
    },
    async label(
      address: string,
      labels: Record<string, string>,
    ): Promise<HerdrTerminal> {
      const injected = labelFailureHook?.(address, labels)
      if (injected) throw injected
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      const updated = { ...found, labels: { ...found.labels, ...labels } }
      terminals.set(address, updated)
      return updated
    },
    async send(terminal: string, text: string) {
      if (transientUnavailableLeft > 0) {
        transientUnavailableLeft--
        throw new HcReplyError(
          'unavailable',
          `${terminal} is still starting: its output has not settled`,
          'nothing was typed; retry',
        )
      }
      if (sendFailure) throw sendFailure
      sentMessages.push({ terminal, text })
      return { turn: 1, started: true, status: 'working' }
    },
    async kill(address: string) {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      const finished = { ...found, state: 'finished', exit_code: 0 }
      terminals.set(address, finished)
      return finished
    },
    async rm(address: string) {
      terminals.delete(address)
    },
  }
  const clientProxy = new Proxy(herdrClient, {
    get(target, prop, receiver) {
      if (prop === 'send' && disableSend) return undefined
      return Reflect.get(target, prop, receiver)
    },
  })

  const launcher = new ProjectLauncher({
    store,
    libraryService,
    worktreeService,
    herdrClient: clientProxy,
    launchOptions: { home: fakeHome, env: {} },
  })
  const handoff = new ProjectHandoffService({
    store,
    launcher,
    herdrClient: clientProxy,
    sendRetryDelaysMs: [10, 15],
  })
  const orchestrator = new ProjectOrchestrator({
    store,
    launcher,
    handoff,
    herdrClient: clientProxy,
  })
  cleanupCallbacks.push(() => orchestrator.dispose())

  return {
    repo,
    store,
    memoryService,
    launcher,
    handoff,
    orchestrator,
    worktreeService,
    terminals,
    sentMessages,
    getSnapshot,
    setSendFailure(err: Error | null) {
      sendFailure = err
    },
    setDisableSend(disabled: boolean) {
      disableSend = disabled
    },
    setTransientUnavailableCount(count: number) {
      transientUnavailableLeft = count
    },
    setLabelFailureHook(
      hook:
        | ((address: string, labels: Record<string, string>) => Error | null)
        | null,
    ) {
      labelFailureHook = hook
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

describe('## Active work anchor & cross-engine Handoff Main', () => {
  test('auto-maintains active-work.md across spawn, proposals, and resolve', async () => {
    const h = createHandoffHarness()
    const proj = await h.store.createProject({
      name: 'Anchor Project',
      goal: 'Keep Main immune to compaction amnesia',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })

    const w1 = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Fix Auth Flow',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: w1.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    await h.orchestrator.proposeThreads(
      proj.slug,
      [{ title: 'Add E2E Coverage', repoId: 'r1', engine: { engine: 'pi' } }],
      { summary: 'Follow-up QA' },
    )

    const activeWork = await h.store.readActiveWork(proj.slug)
    expect(activeWork).toBe(
      renderActiveWorkMarkdown({
        project: proj,
        threads: await h.store.listThreads(proj.slug),
        proposals: await h.store.listProposals(proj.slug),
      }),
    )
    expect(activeWork).toContain('## Active work')
    expect(activeWork).toContain(`[[thread:${w1.thread.id}]]`)
    expect(activeWork).toContain('Fix Auth Flow')
    expect(activeWork).toContain('### Pending thread proposals')
    expect(activeWork).toContain('Add E2E Coverage')

    await h.orchestrator.resolveThread(proj.slug, w1.thread.id)
    const afterResolve = await h.store.readActiveWork(proj.slug)
    expect(afterResolve).toContain('### Recently done')
    expect(afterResolve).toContain(`[[thread:${w1.thread.id}]]`)
  })

  test('hands off Main across all 5 engines with bootstrap message, 0 system-prompt drift, read-only history, and reconciler safety', async () => {
    const h = createHandoffHarness()
    const proj = await h.store.createProject({
      name: 'Cross Engine Main',
      goal: 'Zero-loss cross-engine coordinator handoff',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
      useAccountMemory: true,
      engineDefaults: {
        coordinator: {
          engine: 'claude',
          model: 'claude-sonnet-4-6',
          effort: 'high',
        },
        defaultThread: { engine: 'claude' },
      },
    })

    await h.store.writeInstructions(
      proj.slug,
      'Always keep PRs focused and verify live behavior.',
    )
    await h.memoryService.save(
      { layer: 'project', slug: proj.slug },
      {
        name: 'Architecture Decision',
        description: 'Single-core Electron-free runtime',
        type: 'project',
        content: 'ProjectRuntime lives in apps/desktop/src/main/projects.',
      },
    )
    await h.memoryService.save(
      { layer: 'account' },
      {
        name: 'User Style',
        description: 'Concise engineering summaries',
        type: 'user',
        content: 'Keep status updates short.',
      },
    )

    const worker = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Implement Slice C2',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    const initialMain = await h.launcher.launchMain(proj.slug)
    expect(initialMain.engine).toBe('claude')

    // Handoff from claude -> codex -> agy -> pi -> vela (all 5 engines!)
    const targetEngines: ProjectEngineId[] = ['codex', 'agy', 'pi', 'vela']
    let prevAddr = initialMain.terminal.address

    for (const nextEngine of targetEngines) {
      const result = await h.handoff.handoffMain(proj.slug, {
        engine: nextEngine,
        reason: `Switching coordinator to ${nextEngine}`,
      })

      expect(result.launched.engine).toBe(nextEngine)
      expect(result.project.mainTerminalAddress).toBe(
        result.launched.terminal.address,
      )
      expect(result.project.engineDefaults.coordinator.engine).toBe(nextEngine)
      // Cross-engine switch MUST NOT leak claude-sonnet-4-6 into codex/agy/pi/vela!
      expect(result.launched.argv).not.toContain('claude-sonnet-4-6')
      // Raw launcher argv does not mutate --system-prompt; static pointer is injected by prepareRunParams
      // and NEVER contains mutable project slug, instructions, or memory (0 Prompt Cache drift).
      expect(result.launched.argv).not.toContain('--system-prompt')
      expect(result.launched.argv).not.toContain('--append-system-prompt')
      if (nextEngine !== 'agy') {
        expect(result.launched.terminal.argv.join(' ')).toContain(
          VELA_PROJECT_SESSION_CONTEXT,
        )
        expect(result.launched.terminal.argv.join(' ')).not.toContain(
          'Always keep PRs focused and verify live behavior.',
        )
      }

      // Concise pointer-based handoff message: directs Main to `vela project info` / `memory` / `library`
      // and carries compact `[[thread:<id>]]` refs WITHOUT pasting verbatim instructions.md or MEMORY.md.
      expect(result.bootstrapMessage).toContain('vela project info')
      expect(result.bootstrapMessage).toContain('vela project memory list')
      expect(result.bootstrapMessage).toContain('vela project library list')
      expect(result.bootstrapMessage).toContain(
        'shared project + account memory',
      )
      expect(result.bootstrapMessage).toContain(
        `[[thread:${worker.thread.id}]]`,
      )
      expect(result.bootstrapMessage).not.toContain(
        'Always keep PRs focused and verify live behavior.',
      )
      expect(result.bootstrapMessage).not.toContain('Architecture Decision')
      expect(result.bootstrapMessage).not.toContain('User Style')
      // active-work.md is still refreshed on disk for `vela project info` to read.
      expect(result.activeWorkMarkdown).toContain('## Active work')
      expect(result.activeWorkMarkdown).toContain(
        `[[thread:${worker.thread.id}]]`,
      )

      // Previous Main is relabeled read-only `main_archive`
      const archivedPrev = h.terminals.get(prevAddr)!
      expect(archivedPrev.labels[PROJECT_ROLE_LABEL_KEY]).toBe(
        PROJECT_MAIN_ARCHIVE_ROLE,
      )
      expect(archivedPrev.labels[PROJECT_READONLY_LABEL_KEY]).toBe('1')
      expect(result.previousMain?.terminalAddress).toBe(prevAddr)
      expect(result.previousMain?.readOnly).toBe(true)

      prevAddr = result.launched.terminal.address
    }

    const finalProject = (await h.store.getProject(proj.slug))!
    expect(finalProject.previousMainSessions).toHaveLength(4)
    expect(finalProject.previousMainSessions!.map((s) => s.engine)).toEqual([
      'claude',
      'codex',
      'agy',
      'pi',
    ])
    expect(
      finalProject.previousMainSessions!.every((s) => s.readOnly === true),
    ).toBe(true)

    // Reconciler MUST NOT reattach archived read-only Mains as active Main or discover them as workers!
    const reconciled = await reconcileProjects(h.store, h.getSnapshot())
    const diff = reconciled.projects.find((p) => p.projectSlug === proj.slug)!
    expect(diff.mainTerminalAddress).toBe(finalProject.mainTerminalAddress)
    expect(diff.addedThreads).toHaveLength(0)

    // Disabling useAccountMemory updates the pointer note to mark account memory disabled
    // and deliveryMode='send' rides out transient hc settling unavailable errors
    await h.store.updateProject(proj.slug, { useAccountMemory: false })
    h.setTransientUnavailableCount(2)
    const sendHandoff = await h.handoff.handoffMain(proj.slug, {
      engine: 'claude',
      deliveryMode: 'send',
    })
    expect(sendHandoff.bootstrapMessage).toContain(
      'project memory (account memory disabled)',
    )
    expect(sendHandoff.bootstrapMessage).not.toContain('User Style')
    expect(h.sentMessages).toHaveLength(1)
    expect(h.sentMessages[0]!.terminal).toBe(
      sendHandoff.launched.terminal.address,
    )
  })

  test('rolls back newly launched Main and restores mainTerminalAddress when deliveryMode send fails or is unavailable', async () => {
    const h = createHandoffHarness()
    const proj = await h.store.createProject({
      name: 'Rollback Handoff',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const originalMain = await h.launcher.launchMain(proj.slug)
    const beforeCount = h.terminals.size

    // 1. Missing send() rejects BEFORE launching any terminal
    h.setDisableSend(true)
    await expect(
      h.handoff.handoffMain(proj.slug, {
        engine: 'codex',
        deliveryMode: 'send',
      }),
    ).rejects.toThrow(/requires herdrClient\.send/i)
    expect(h.terminals.size).toBe(beforeCount)
    expect((await h.store.getProject(proj.slug))?.mainTerminalAddress).toBe(
      originalMain.terminal.address,
    )

    // 2. Failing send() after launch rolls back new terminal and restores old Main + project.json
    h.setDisableSend(false)
    h.setSendFailure(new Error('socket write EPIPE'))
    await expect(
      h.handoff.handoffMain(proj.slug, {
        engine: 'codex',
        deliveryMode: 'send',
      }),
    ).rejects.toThrow(/EPIPE/)

    expect(h.terminals.size).toBe(beforeCount)
    expect(h.terminals.has(originalMain.terminal.address)).toBe(true)
    expect(
      h.terminals.get(originalMain.terminal.address)!.labels[
        PROJECT_ROLE_LABEL_KEY
      ],
    ).toBe('main')
    const restored = (await h.store.getProject(proj.slug))!
    expect(restored.mainTerminalAddress).toBe(originalMain.terminal.address)
    expect(restored.previousMainSessions).toBeUndefined()
  })

  test('surfaces previous-Main archive relabel failures with rollback, tolerates missing old Main, prevents reconciler reattachment, and serializes overlapping syncActiveWork calls', async () => {
    const h = createHandoffHarness()
    const proj = await h.store.createProject({
      name: 'Archive Failure & Sync Lock',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const originalMain = await h.launcher.launchMain(proj.slug)
    const beforeCount = h.terminals.size

    // 1. Failing archive relabel on previous Main MUST surface error and roll back newly launched Main
    h.setLabelFailureHook((addr, labels) =>
      addr === originalMain.terminal.address &&
      labels[PROJECT_ROLE_LABEL_KEY] === PROJECT_MAIN_ARCHIVE_ROLE
        ? new Error('hc daemon RPC refused label write')
        : null,
    )
    await expect(
      h.handoff.handoffMain(proj.slug, { engine: 'codex' }),
    ).rejects.toThrow(/refused label write/)

    expect(h.terminals.size).toBe(beforeCount)
    expect(
      h.terminals.get(originalMain.terminal.address)!.labels[
        PROJECT_ROLE_LABEL_KEY
      ],
    ).toBe('main')
    const afterFailedArchive = (await h.store.getProject(proj.slug))!
    expect(afterFailedArchive.mainTerminalAddress).toBe(
      originalMain.terminal.address,
    )
    expect(afterFailedArchive.previousMainSessions).toBeUndefined()

    // 2. If old Main was already removed (not_found), handoff succeeds cleanly
    h.setLabelFailureHook(null)
    h.terminals.delete(originalMain.terminal.address)
    const afterMissingOld = await h.handoff.handoffMain(proj.slug, {
      engine: 'codex',
    })
    expect(afterMissingOld.previousMain?.terminalAddress).toBe(
      originalMain.terminal.address,
    )
    expect(afterMissingOld.project.mainTerminalAddress).toBe(
      afterMissingOld.launched.terminal.address,
    )

    // 3. Defense-in-depth: reconciler never reattaches a terminal listed in previousMainSessions
    //    even if its label still reads vela.role=main and the replacement Main finishes.
    const staleOldMain = {
      ...originalMain.terminal,
      state: 'live',
      labels: {
        ...originalMain.terminal.labels,
        [PROJECT_ROLE_LABEL_KEY]: 'main',
      },
    }
    h.terminals.set(staleOldMain.address, staleOldMain)
    const replacement = h.terminals.get(
      afterMissingOld.launched.terminal.address,
    )!
    h.terminals.set(replacement.address, {
      ...replacement,
      state: 'finished',
      exit_code: 0,
    })
    const rec = await reconcileProjects(h.store, h.getSnapshot())
    const diff = rec.projects.find((p) => p.projectSlug === proj.slug)!
    expect(diff.mainTerminalAddress).toBe(replacement.address)
    expect(diff.addedThreads).toHaveLength(0)

    // 4. Overlapping syncActiveWork() calls serialize read-render-write under project lock
    //    so an earlier sync can never overwrite newer state written by a later sync.
    const spawned = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Thread Alpha',
    })
    const syncA = h.handoff.syncActiveWork(proj.slug)
    await h.orchestrator.resolveThread(proj.slug, spawned.thread.id)
    const syncB = h.handoff.syncActiveWork(proj.slug)
    await Promise.all([syncA, syncB])

    const finalActiveWork = await h.store.readActiveWork(proj.slug)
    expect(finalActiveWork).toContain('### Recently done')
    expect(finalActiveWork).toContain('0 working · 0 ready for review · 1 done')
    expect(finalActiveWork).toContain(spawned.thread.id)
  })
})
