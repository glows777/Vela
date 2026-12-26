import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  deriveProjectThreadStatus,
  detectProjectEngineFromTerminal,
  parseSessionLabelIdentity,
  reconcileProjects,
} from '../../src/main/projects/reconciler.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectThreadRef,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []

function makeStore(): ProjectStore {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-reconcile-'))
  scratchDirs.push(agentDir)
  return new ProjectStore({ agentDir, env: {} })
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  const address = overrides.address ?? 't1'
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
    engine: 'claude',
    name: null,
    title: 'Worker',
    labels: {},
    argv: ['claude'],
    cwd: '/tmp/wt',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 1234,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: null,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: '',
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<HerdrSnapshot> = {}): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...overrides,
  }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('reconciler (startup & hc reconnect)', () => {
  test('reconciles finished, errored, waiting_human, disappeared, and untracked terminals atomically', async () => {
    const store = makeStore()
    const proj = await store.createProject({ name: 'Atlas' })
    const now = 5_000

    const makeStored = (
      id: string,
      address: string,
      status: ProjectThreadRef['status'],
      extra: Partial<ProjectThreadRef> = {},
    ): ProjectThreadRef => ({
      id,
      title: `Thread ${id}`,
      terminalAddress: address,
      machine: address.includes('/') ? address.split('/')[0]! : null,
      engine: 'claude',
      status,
      pinned: false,
      createdAt: 1_000,
      updatedAt: 2_000,
      ...extra,
    })

    await store.upsertThread(
      proj.slug,
      makeStored('thr_done_ok', 't-ok', 'working'),
    )
    await store.upsertThread(
      proj.slug,
      makeStored('thr_err', 't-err', 'working'),
    )
    await store.upsertThread(
      proj.slug,
      makeStored('thr_blocked', 't-blk', 'working'),
    )
    await store.upsertThread(
      proj.slug,
      makeStored('thr_gone', 't-gone', 'working'),
    )
    await store.upsertThread(
      proj.slug,
      makeStored('thr_resolved', 't-res', 'done'),
    )
    await store.upsertThread(
      proj.slug,
      makeStored('thr_booting', 't-boot', 'working'),
    )
    await store.upsertThread(
      proj.slug,
      makeStored('thr_remote_off', 'mbp/t-rem', 'working', { machine: 'mbp' }),
    )

    const labeled = (role: 'main' | 'thread', threadId?: string) => ({
      [PROJECT_LABEL_KEY]: proj.slug,
      [PROJECT_ROLE_LABEL_KEY]: role,
      [PROJECT_ID_LABEL_KEY]: proj.id,
      ...(threadId ? { [PROJECT_THREAD_LABEL_KEY]: threadId } : {}),
    })

    const writtenLabels: Array<{
      addr: string
      labels: Record<string, string>
    }> = []

    const snapshot = makeSnapshot({
      machines: [
        {
          name: 'mbp',
          target: '100.75.47.115',
          id: 'm1',
          host: 'mbp',
          version: '0.1.23',
          state: 'disconnected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: 'offline',
        },
      ],
      terminals: [
        // Live labeled Main terminal -> reattaches project.mainTerminalAddress
        makeTerminal({
          address: 't-main',
          labels: labeled('main', 'main_1'),
        }),
        // Clean exited worker (--keep) -> ready_for_review + completed wake
        makeTerminal({
          address: 't-ok',
          state: 'finished',
          exit_code: 0,
          turn: 2,
          labels: labeled('thread', 'thr_done_ok'),
        }),
        // Errored exited worker -> waiting_human + error wake
        makeTerminal({
          address: 't-err',
          state: 'finished',
          exit_code: 1,
          reason: 'nonzero_exit',
          labels: labeled('thread', 'thr_err'),
        }),
        // Live blocked worker waiting for human approval -> waiting_human + waiting_human wake
        makeTerminal({
          address: 't-blk',
          state: 'live',
          status: { state: 'blocked', msg: 'Approve rm -rf?' },
          labels: labeled('thread', 'thr_blocked'),
        }),
        // Resolved done worker stays done even when live & idle
        makeTerminal({
          address: 't-res',
          state: 'live',
          turn: 3,
          status: null,
          labels: labeled('thread', 'thr_resolved'),
        }),
        // Freshly booted worker (turn 0, null status) stays working
        makeTerminal({
          address: 't-boot',
          state: 'live',
          turn: 0,
          status: null,
          labels: labeled('thread', 'thr_booting'),
        }),
        // Untracked labeled worker discovered on reconnect -> added to threads.json
        makeTerminal({
          address: 't-orphan',
          engine: 'codex',
          argv: ['codex'],
          state: 'live',
          status: { state: 'done' },
          title: 'Recovered Codex Worker',
          labels: {
            ...labeled('thread', 'thr_recovered'),
            [PROJECT_GIT_BRANCH_LABEL_KEY]: 'vela/atlas/recovered',
          },
        }),
        // Terminal pointing to a deleted/unknown project -> unmatchedTerminals
        makeTerminal({
          address: 't-ghost',
          labels: {
            [PROJECT_LABEL_KEY]: 'deleted-proj',
            [PROJECT_ROLE_LABEL_KEY]: 'thread',
          },
        }),
      ],
    })

    const result = await reconcileProjects(store, snapshot, {
      now: () => now,
      resolveSessionIdentity: (terminal) =>
        terminal.address === 't-orphan'
          ? { engine: 'codex', sessionId: 'rollout-123' }
          : null,
      labelTerminal: async (addr, labels) => {
        writtenLabels.push({ addr, labels })
      },
    })

    expect(result.connection).toBe('connected')
    expect(result.unmatchedTerminals).toEqual([
      { address: 't-ghost', projectSlug: 'deleted-proj', role: 'thread' },
    ])
    expect(result.projects).toHaveLength(1)

    const diff = result.projects[0]!
    expect(diff.mainStatus).toBe('reattached')
    expect(diff.mainTerminalAddress).toBe('t-main')
    expect((await store.getProject(proj.slug))?.mainTerminalAddress).toBe(
      't-main',
    )

    // Disconnected remote machine thread was skipped (NOT falsely marked disappeared).
    expect(diff.skippedRemoteMachines).toEqual(['mbp'])
    expect(diff.disappearedThreads.map((t) => t.id)).toEqual(['thr_gone'])
    expect(diff.addedThreads.map((t) => t.id)).toEqual(['thr_recovered'])

    // Verify atomic updates in threads.json
    const persisted = new Map(
      (await store.listThreads(proj.slug)).map((t) => [t.id, t]),
    )
    expect(persisted.get('thr_done_ok')?.status).toBe('ready_for_review')
    expect(persisted.get('thr_err')?.status).toBe('waiting_human')
    expect(persisted.get('thr_blocked')?.status).toBe('waiting_human')
    expect(persisted.get('thr_gone')?.status).toBe('waiting_human')
    expect(persisted.get('thr_resolved')?.status).toBe('done')
    expect(persisted.get('thr_booting')?.status).toBe('working')
    expect(persisted.get('thr_remote_off')?.status).toBe('working')
    expect(persisted.get('thr_recovered')?.status).toBe('ready_for_review')
    expect(persisted.get('thr_recovered')?.branch).toBe('vela/atlas/recovered')

    // Verify H2 identity write-through fired for the discovered terminal
    expect(writtenLabels).toEqual([
      { addr: 't-orphan', labels: { 'vela.session': 'codex:id:rollout-123' } },
    ])

    // Verify catch-up wake events cover every offline transition
    const wakesByThread = new Map(diff.wakeEvents.map((w) => [w.threadId, w]))
    expect(wakesByThread.get('thr_done_ok')?.kind).toBe('completed')
    expect(wakesByThread.get('thr_err')?.kind).toBe('error')
    expect(wakesByThread.get('thr_err')?.exitCode).toBe(1)
    expect(wakesByThread.get('thr_blocked')?.kind).toBe('waiting_human')
    expect(wakesByThread.get('thr_blocked')?.statusMessage).toBe(
      'Approve rm -rf?',
    )
    expect(wakesByThread.get('thr_gone')?.kind).toBe('disappeared')
    expect(wakesByThread.get('thr_recovered')?.kind).toBe('completed')
    expect(wakesByThread.has('thr_resolved')).toBe(false)
    expect(wakesByThread.has('thr_booting')).toBe(false)
    expect(wakesByThread.has('thr_remote_off')).toBe(false)
  })

  test('no-ops cleanly when disconnected and parses engines/session labels accurately', async () => {
    const store = makeStore()
    await store.createProject({ name: 'Offline Safe' })

    const disconnected = await reconcileProjects(
      store,
      makeSnapshot({ connection: 'disconnected' }),
    )
    expect(disconnected.projects).toEqual([])
    expect(disconnected.wakeEvents).toEqual([])

    expect(parseSessionLabelIdentity('claude:id:abc-123')).toEqual({
      engine: 'claude',
      sessionId: 'abc-123',
      sessionLabel: 'claude:id:abc-123',
    })
    expect(parseSessionLabelIdentity('unknown:id:abc')).toBeNull()

    expect(
      detectProjectEngineFromTerminal(
        makeTerminal({
          engine: null,
          argv: ['zsh', '-lic', 'exec "$@"', '_', 'agy', '--add-dir', '/tmp'],
        }),
      ),
    ).toBe('agy')

    expect(
      deriveProjectThreadStatus(
        makeTerminal({ state: 'live', status: { state: 'working' } }),
        'ready_for_review',
        { isSleeping: true },
      ),
    ).toEqual({ status: 'ready_for_review', wakeKind: null })

    // Live-verifier regression: `hc kill` on engines like `pi` that trap SIGHUP/SIGTERM and exit 0
    // reports `{ state: 'finished', exit_code: 0, signal: null, reason: 'killed' }` -> MUST be error/waiting_human!
    expect(
      deriveProjectThreadStatus(
        makeTerminal({
          state: 'finished',
          exit_code: 0,
          signal: null,
          reason: 'killed',
          status: null,
        }),
        'working',
      ),
    ).toEqual({ status: 'waiting_human', wakeKind: 'error' })

    // Normal clean exit (`reason: 'exited'`, `exit_code: 0`) remains completed / ready_for_review.
    expect(
      deriveProjectThreadStatus(
        makeTerminal({
          state: 'finished',
          exit_code: 0,
          signal: null,
          reason: 'exited',
          status: null,
        }),
        'working',
      ),
    ).toEqual({ status: 'ready_for_review', wakeKind: 'completed' })

    // Blocker #4b: waiting_human -> live idle at turn 0 stays working (never premature ready_for_review)
    expect(
      deriveProjectThreadStatus(
        makeTerminal({ state: 'live', status: null, turn: 0 }),
        'waiting_human',
      ),
    ).toEqual({ status: 'working', wakeKind: null })
    expect(
      deriveProjectThreadStatus(
        makeTerminal({ state: 'live', status: null, turn: 1 }),
        'waiting_human',
      ),
    ).toEqual({ status: 'ready_for_review', wakeKind: 'completed' })
  })

  test('prevents disappeared wake spam, skips concurrently deleted projects, and finishes healthy projects on error', async () => {
    const store = makeStore()
    const healthy = await store.createProject({ name: 'Healthy' })
    const doomed = await store.createProject({ name: 'Doomed' })
    const corrupt = await store.createProject({ name: 'Corrupt' })

    const makeRef = (
      id: string,
      address: string,
      status: ProjectThreadRef['status'],
    ): ProjectThreadRef => ({
      id,
      title: id,
      terminalAddress: address,
      machine: null,
      engine: 'claude',
      status,
      pinned: false,
      createdAt: 1_000,
      updatedAt: 2_000,
    })

    // Blocker #4a: ready_for_review missing thread NEVER emits disappeared wake;
    // waiting_human missing thread emits ONLY when catchUpAttention is true.
    await store.upsertThread(
      healthy.slug,
      makeRef('thr_rfr', 't-rfr', 'ready_for_review'),
    )
    await store.upsertThread(
      healthy.slug,
      makeRef('thr_wh', 't-wh', 'waiting_human'),
    )
    await store.upsertThread(
      healthy.slug,
      makeRef('thr_wrk', 't-wrk', 'working'),
    )

    const steady = await reconcileProjects(
      store,
      makeSnapshot({ terminals: [] }),
      {
        catchUpAttention: false,
        now: () => 10_000,
      },
    )
    const steadyHealthy = steady.projects.find(
      (p) => p.projectSlug === healthy.slug,
    )!
    expect(steadyHealthy.disappearedThreads.map((t) => t.id).sort()).toEqual([
      'thr_rfr',
      'thr_wh',
      'thr_wrk',
    ])
    // Only the working -> waiting_human transition emits disappeared in steady state!
    expect(steadyHealthy.wakeEvents.map((w) => w.threadId)).toEqual(['thr_wrk'])

    // A second steady reconcile emits ZERO disappeared wake events (no spam!).
    const steady2 = await reconcileProjects(
      store,
      makeSnapshot({ terminals: [] }),
      {
        catchUpAttention: false,
        now: () => 11_000,
      },
    )
    const steady2Healthy = steady2.projects.find(
      (p) => p.projectSlug === healthy.slug,
    )!
    expect(steady2Healthy.wakeEvents).toEqual([])

    // On reconnect (catchUpAttention: true), waiting_human threads catch up, while ready_for_review stays silent.
    const catchUp = await reconcileProjects(
      store,
      makeSnapshot({ terminals: [] }),
      {
        catchUpAttention: true,
        now: () => 12_000,
      },
    )
    const catchUpHealthy = catchUp.projects.find(
      (p) => p.projectSlug === healthy.slug,
    )!
    expect(catchUpHealthy.wakeEvents.map((w) => w.threadId).sort()).toEqual([
      'thr_wh',
      'thr_wrk',
    ])

    // Blocker #2: concurrent deleteProject skips deleted project cleanly without aborting others.
    const origListThreads = store.listThreads.bind(store)
    store.listThreads = async (slug: string) => {
      if (slug === doomed.slug) {
        await store.deleteProject(doomed.slug)
      }
      return await origListThreads(slug)
    }
    const afterDelete = await reconcileProjects(
      store,
      makeSnapshot({ terminals: [] }),
    )
    expect(afterDelete.projects.map((p) => p.projectSlug).sort()).toEqual([
      corrupt.slug,
      healthy.slug,
    ])
    store.listThreads = origListThreads

    // Blocker #2 & Codex P2: corrupt JSON in one project still preserves healthy sibling's
    // diffs and wakeEvents while reporting the failed project in `result.errors`.
    await store.upsertThread(
      healthy.slug,
      makeRef('thr_live', 't-live', 'working'),
    )
    const { writeFileSync } = await import('node:fs')
    writeFileSync(store.layoutFor(corrupt.slug).threadsFile, '{corrupt')
    const partial = await reconcileProjects(
      store,
      makeSnapshot({
        terminals: [
          makeTerminal({
            address: 't-live',
            state: 'finished',
            exit_code: 0,
            labels: {
              [PROJECT_LABEL_KEY]: healthy.slug,
              [PROJECT_ROLE_LABEL_KEY]: 'thread',
              [PROJECT_THREAD_LABEL_KEY]: 'thr_live',
            },
          }),
        ],
      }),
    )
    expect(partial.errors).toHaveLength(1)
    expect(partial.errors[0]!.projectSlug).toBe(corrupt.slug)
    // Healthy sibling's diff AND wakeEvent are preserved intact!
    expect(
      partial.wakeEvents.some(
        (w) =>
          w.projectSlug === healthy.slug &&
          w.threadId === 'thr_live' &&
          w.kind === 'completed',
      ),
    ).toBe(true)
    const healthyThreads = await store.listThreads(healthy.slug)
    expect(healthyThreads.find((t) => t.id === 'thr_live')?.status).toBe(
      'ready_for_review',
    )
  })
})
