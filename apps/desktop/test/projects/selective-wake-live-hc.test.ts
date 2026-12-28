import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../../test/support/isolated-herdr.ts'
import type { HerdrIpcSender } from '../../src/main/herdr/attach-registry.ts'
import { createHerdrRuntime } from '../../src/main/herdr/runtime.ts'
import { createDesktopProjectsWiring } from '../../src/main/projects/desktop-wiring.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import type { ProjectRuntimeEvent } from '../../src/main/projects/runtime.ts'
import { normalizeUserTurnDisplay } from '../../src/shared/display-projection/plain-preview.ts'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

function initGitRepo(name: string): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# live hc selective wake test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function makeSender(id: number): HerdrIpcSender {
  return {
    id,
    isDestroyed: () => false,
    sendEvent: () => {},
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

describe('Projects v2 selective Main wake live verification against real isolated hc', () => {
  test('real hc daemon: silent thread -> 0 Main wake -> next user send piggybacks update -> waiting_human wakes Main -> zero-repo main routine does not self-wake (leaks=0)', async () => {
    const isoHc = await startIsolatedHerdrCore({
      prefix: 'sw-live-hc-',
      explicitSocket: true,
      createdAt: import.meta.path,
    })
    if (!isoHc) {
      return
    }
    const scratch = makeTempDir('vela-sw-live-state-')
    const agentDir = join(scratch, 'agent')
    const userDataDir = join(scratch, 'userdata')
    const repoDir = initGitRepo('sw-live-repo')

    // LIFO teardown: dispose wiring & herdrRuntime, kill/rm all terminals, stop isolated hc
    cleanupCallbacks.push(() => isoHc.stop())

    const herdrRuntime = createHerdrRuntime(
      {
        socketPath: isoHc.socketPath,
        home: isoHc.home,
        env: isoHc.env,
      },
      { userDataDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    cleanupCallbacks.push(async () => {
      herdrRuntime.dispose()
      await isoHc.killAllTerminals()
    })

    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
      8_000,
      'isolated hc connected',
    )
    // Assert isolation took effect BEFORE spawning any terminal!
    expect(herdrRuntime.client.getSnapshot().socketPath).toBe(isoHc.socketPath)

    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      routineTimeoutMs: 10_000,
      runtimeOptions: {
        wakeBatchWindowMs: 40,
        notificationOptions: { coalesceWindowMs: 25 },
        routinePollIntervalMs: 0,
        sleepPolicyOptions: { sweepIntervalMs: 0 },
      },
    })
    cleanupCallbacks.push(() => wiring.dispose())
    await wiring.start()

    const runtimeEvents: ProjectRuntimeEvent[] = []
    wiring.runtime.subscribe((ev) => runtimeEvents.push(ev))

    // Write a tiny real PTY responder script using raw-mode stdin (matching real
    // interactive CLIs under `hc`) that:
    // - emits OSC 7501 `state=idle:app=codex` on startup so `hc` marks it settled/live
    // - logs every received line/payload to `LOG_FILE`
    // - on `CMD:DONE <msg>` emits working -> done; on `CMD:BLOCK <msg>` emits blocked
    // - when `AUTO_REPLY_MSG` is set (for routine Main), replies working -> done on `[Routine:`
    const ptyScriptPath = join(scratch, 'live-pty-agent.mjs')
    writeFileSync(
      ptyScriptPath,
      [
        "import { appendFileSync } from 'node:fs'",
        'const logFile = process.env.LOG_FILE',
        'const autoReply = process.env.AUTO_REPLY_MSG || ""',
        'const osc = (s) => process.stdout.write("\\x1b]7501;" + s + "\\x1b\\\\")',
        'const b64 = (s) => Buffer.from(s, "utf8").toString("base64")',
        'if (process.stdin.isTTY) process.stdin.setRawMode(true)',
        'process.stdin.resume()',
        'osc("state=idle:app=codex")',
        'let buf = ""',
        'const stripAnsi = (s) => s.replace(/\\x1b\\[[0-9;?]*[A-Za-z~]/g, "")',
        'const handleLine = (raw) => {',
        '  const line = stripAnsi(raw).trim()',
        '  if (!line) return',
        '  if (logFile) appendFileSync(logFile, line + "\\n", "utf8")',
        '  if (line.startsWith("CMD:WORK")) {',
        '    osc("state=working:app=codex")',
        '    return',
        '  }',
        '  if (line.startsWith("CMD:FINISH ")) {',
        '    const msg = line.slice("CMD:FINISH ".length)',
        '    osc("state=done:app=codex:msg=" + b64(msg))',
        '    return',
        '  }',
        '  if (line.startsWith("CMD:DONE ")) {',
        '    const msg = line.slice("CMD:DONE ".length)',
        '    osc("state=working:app=codex")',
        '    setTimeout(() => osc("state=done:app=codex:msg=" + b64(msg)), 220)',
        '    return',
        '  }',
        '  if (line.startsWith("CMD:BLOCK ")) {',
        '    const msg = line.slice("CMD:BLOCK ".length)',
        '    osc("state=blocked:kind=permission:app=codex:msg=" + b64(msg))',
        '    return',
        '  }',
        '  if (autoReply && line.includes("[Routine:")) {',
        '    osc("state=working:app=codex")',
        '    setTimeout(() => osc("state=done:app=codex:msg=" + b64(autoReply)), 220)',
        '  }',
        '}',
        'process.stdin.on("data", (chunk) => {',
        '  buf += chunk.toString("utf8")',
        '  const parts = buf.split(/[\\r\\n]+/)',
        '  buf = parts.pop() ?? ""',
        '  for (const part of parts) handleLine(part)',
        '})',
        'setInterval(() => {}, 10_000)',
      ].join('\n'),
      'utf8',
    )

    // 1. Create repo project + real Main PTY + real silent Worker PTY inside isolated hc
    const proj = await wiring.runtime.createProject({
      name: 'Live Selective Wake',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })

    const mainLog = join(scratch, 'main-inbox.log')
    const mainTerm = await herdrRuntime.client.run({
      argv: [process.execPath, ptyScriptPath],
      cwd: wiring.runtime.store.layoutFor(proj.slug).projectDir,
      env: { LOG_FILE: mainLog },
      labels: {
        [PROJECT_LABEL_KEY]: proj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'main',
        [PROJECT_THREAD_LABEL_KEY]: 'main_live_1',
        [PROJECT_ID_LABEL_KEY]: proj.id,
      },
      keep: true,
    })
    await wiring.runtime.updateProject(proj.slug, {
      mainTerminalAddress: mainTerm.address,
    })

    const workerLog = join(scratch, 'worker-inbox.log')
    const workerId = 'thr_live_silent'
    const workerTerm = await herdrRuntime.client.run({
      argv: [process.execPath, ptyScriptPath],
      cwd: repoDir,
      env: { LOG_FILE: workerLog },
      labels: {
        [PROJECT_LABEL_KEY]: proj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: workerId,
        [PROJECT_ID_LABEL_KEY]: proj.id,
      },
      keep: true,
    })
    await wiring.runtime.store.upsertThread(proj.slug, {
      id: workerId,
      title: 'Live Silent Worker',
      terminalAddress: workerTerm.address,
      machine: null,
      engine: 'codex',
      origin: 'manual',
      notifyMainOnComplete: false,
      status: 'ready_for_review',
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    await waitFor(
      () => {
        const terms = herdrRuntime.client.getSnapshot().terminals
        const m = terms.find((t) => t.address === mainTerm.address)
        const w = terms.find((t) => t.address === workerTerm.address)
        return m?.status?.state === 'idle' && w?.status?.state === 'idle'
      },
      6_000,
      'real hc Main & Worker PTYs settled idle',
    )

    // Trigger real silent worker completion (`working` -> `done`) via real hc PTY!
    await herdrRuntime.client.send(
      workerTerm.address,
      'CMD:DONE Live worker tests green',
    )
    await waitFor(
      () =>
        wiring.runtime
          .listPendingMainUpdates(proj.slug)
          .some((u) => u.summary.includes('Live worker tests green')) &&
        runtimeEvents.some(
          (e) =>
            e.type === 'project_notification' &&
            e.notification.items.some(
              (i) =>
                i.threadId === workerId &&
                i.summary.includes('Live worker tests green'),
            ),
        ),
      6_000,
      'silent thread recorded in pendingMainUpdates and notified human',
    )
    await wiring.runtime.flushPendingWakes(proj.slug)
    await Bun.sleep(100)

    // Verify 0 Main LLM wakes landed on real Main PTY!
    expect(existsSync(mainLog)).toBe(false)
    const pending = wiring.runtime.listPendingMainUpdates(proj.slug)
    expect(pending).toHaveLength(1)
    expect(pending[0]!.summary).toContain('Live worker tests green')

    // 2. Next user send to Main through real dispatch-core piggybacks update & consumes watermark!
    await herdrRuntime.handleRequest(makeSender(1), {
      method: 'send',
      terminal: mainTerm.address,
      text: 'Summarize project status',
    })
    await waitFor(
      () =>
        existsSync(mainLog) &&
        readFileSync(mainLog, 'utf8').includes(
          'Use `vela project read <threadId>` only if you need full details.]',
        ),
      6_000,
      'piggybacked user message delivered to real Main PTY',
    )
    const mainInboxAfterPiggy = readFileSync(mainLog, 'utf8')
    expect(mainInboxAfterPiggy).toContain('Summarize project status')
    expect(mainInboxAfterPiggy).toContain(
      '[Vela project updates since your last turn:',
    )
    expect(mainInboxAfterPiggy).toContain(`[[thread:${workerId}]]`)
    expect(mainInboxAfterPiggy).toContain('Live worker tests green')
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)
    expect(normalizeUserTurnDisplay(mainInboxAfterPiggy).displayText).toBe(
      'Summarize project status',
    )

    // 3. waiting_human on real silent worker PTY wakes Main immediately!
    await herdrRuntime.client.send(
      workerTerm.address,
      'CMD:BLOCK Approve live deploy?',
    )
    await waitFor(
      () =>
        readFileSync(mainLog, 'utf8').includes('[Project Thread Update]') &&
        readFileSync(mainLog, 'utf8').includes('waiting for human input'),
      6_000,
      'waiting_human wake delivered to real Main PTY',
    )
    const mainInboxAfterBlock = readFileSync(mainLog, 'utf8')
    expect(mainInboxAfterBlock).toContain(`[[thread:${workerId}]]`)
    expect(mainInboxAfterBlock).toContain('waiting for human input')

    // 3b. Real hc completed-turn semantics for reportThreadToMain:
    //     working(turn=0) -> report accepted -> done(turn=1) suppressed ->
    //     working(turn=1) -> report accepted (NOT locked out!) -> done(turn=2) suppressed!
    const reporterId = 'thr_live_reporter'
    const reporterTerm = await herdrRuntime.client.run({
      argv: [process.execPath, ptyScriptPath],
      cwd: repoDir,
      labels: {
        [PROJECT_LABEL_KEY]: proj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: reporterId,
        [PROJECT_ID_LABEL_KEY]: proj.id,
      },
      keep: true,
    })
    await wiring.runtime.store.upsertThread(proj.slug, {
      id: reporterId,
      title: 'Live Reporter Worker',
      terminalAddress: reporterTerm.address,
      machine: null,
      engine: 'codex',
      origin: 'main_spawn',
      notifyMainOnComplete: true,
      status: 'ready_for_review',
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === reporterTerm.address)?.status
          ?.state === 'idle',
      6_000,
      'reporter PTY settled idle',
    )

    // Turn 1: working (turn=0)
    await herdrRuntime.client.send(reporterTerm.address, 'CMD:WORK')
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === reporterTerm.address)?.status
          ?.state === 'working',
      6_000,
      'reporter Turn 1 working',
    )
    expect(
      herdrRuntime.client
        .getSnapshot()
        .terminals.find((t) => t.address === reporterTerm.address)?.turn,
    ).toBe(0)
    expect(
      await wiring.runtime.reportThreadToMain(
        proj.slug,
        reporterId,
        'Live Turn 1 report',
      ),
    ).toEqual({ accepted: true })
    expect(
      (
        await wiring.runtime.reportThreadToMain(
          proj.slug,
          reporterId,
          'Live Turn 1 dup',
        )
      ).accepted,
    ).toBe(false)
    await waitFor(
      () => readFileSync(mainLog, 'utf8').includes('Live Turn 1 report'),
      6_000,
      'Turn 1 report delivered to Main PTY',
    )

    // Turn 1 done -> real hc increments turn to 1; reconciler must suppress duplicate wake!
    await herdrRuntime.client.send(
      reporterTerm.address,
      'CMD:FINISH Turn 1 finished',
    )
    await waitFor(
      () => {
        const t = herdrRuntime.client
          .getSnapshot()
          .terminals.find((item) => item.address === reporterTerm.address)
        return t?.status?.state === 'done' && t.turn === 1
      },
      6_000,
      'reporter Turn 1 done at turn=1',
    )
    await wiring.runtime.reconcileNow()
    await wiring.runtime.flushPendingWakes(proj.slug)
    expect(readFileSync(mainLog, 'utf8')).not.toContain('Turn 1 finished')

    // Turn 2: real hc enters working with turn STILL === 1 -> report MUST be accepted!
    await herdrRuntime.client.send(reporterTerm.address, 'CMD:WORK')
    await waitFor(
      () => {
        const t = herdrRuntime.client
          .getSnapshot()
          .terminals.find((item) => item.address === reporterTerm.address)
        return t?.status?.state === 'working' && t.turn === 1
      },
      6_000,
      'reporter Turn 2 working at turn=1',
    )
    expect(
      await wiring.runtime.reportThreadToMain(
        proj.slug,
        reporterId,
        'Live Turn 2 report',
      ),
    ).toEqual({ accepted: true })
    await waitFor(
      () => readFileSync(mainLog, 'utf8').includes('Live Turn 2 report'),
      6_000,
      'Turn 2 report delivered to Main PTY',
    )
    await herdrRuntime.client.send(
      reporterTerm.address,
      'CMD:FINISH Turn 2 finished',
    )
    await waitFor(
      () => {
        const t = herdrRuntime.client
          .getSnapshot()
          .terminals.find((item) => item.address === reporterTerm.address)
        return t?.status?.state === 'done' && t.turn === 2
      },
      6_000,
      'reporter Turn 2 done at turn=2',
    )
    await wiring.runtime.reconcileNow()
    await wiring.runtime.flushPendingWakes(proj.slug)
    expect(readFileSync(mainLog, 'utf8')).not.toContain('Turn 2 finished')

    // 4. Zero-repo project `target: 'main'` routine completes non-silently with ZERO self-wake!
    const zeroProj = await wiring.runtime.createProject({
      name: 'Live Zero Repo Routine',
    })
    const main2Log = join(scratch, 'main2-inbox.log')
    const main2Term = await herdrRuntime.client.run({
      argv: [process.execPath, ptyScriptPath],
      cwd: wiring.runtime.store.layoutFor(zeroProj.slug).projectDir,
      env: {
        LOG_FILE: main2Log,
        AUTO_REPLY_MSG: 'Zero-repo digest ready: 2 tasks',
      },
      labels: {
        [PROJECT_LABEL_KEY]: zeroProj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'main',
        [PROJECT_THREAD_LABEL_KEY]: 'main_live_2',
        [PROJECT_ID_LABEL_KEY]: zeroProj.id,
      },
      keep: true,
    })
    await wiring.runtime.updateProject(zeroProj.slug, {
      mainTerminalAddress: main2Term.address,
    })
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === main2Term.address)?.status
          ?.state === 'idle',
      6_000,
      'zero-repo Main PTY settled idle',
    )

    const routine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: zeroProj.slug,
      routine: {
        name: 'Live Zero-Repo Digest',
        prompt: 'Check status',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
        target: 'main',
      },
    })) as { id: string }

    const runRec = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: zeroProj.slug,
      routineId: routine.id,
    })) as { status: string; silent: boolean; output?: string }

    expect(runRec.status).toBe('ok')
    expect(runRec.silent).toBe(false)
    expect(runRec.output).toContain('Zero-repo digest ready: 2 tasks')

    await wiring.runtime.flushPendingWakes(zeroProj.slug)
    await Bun.sleep(150)

    const main2Inbox = readFileSync(main2Log, 'utf8')
    expect(main2Inbox).toContain('[Routine: Live Zero-Repo Digest (manual)]')
    expect(main2Inbox).not.toContain('[Project Thread Update]')
    expect(wiring.runtime.listPendingMainUpdates(zeroProj.slug)).toHaveLength(0)
  }, 45_000)
})
