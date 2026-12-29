import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  ProjectMemoryService,
  parseMemoryFrontmatter,
} from '../../src/main/projects/memory-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  PROJECT_MEMORY_INDEX_FILE,
  PROJECT_MEMORY_MAX_INDEX_LINES,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const DESKTOP_ROOT = resolve(import.meta.dir, '../..')

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function runBunWorker(
  scriptPath: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: DESKTOP_ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      rejectPromise(
        new Error(`Worker timed out after ${timeoutMs}ms: ${stderr}`),
      )
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ code: code ?? 1, stdout, stderr })
    })
  })
}

describe('multi-process OS concurrency stress tests', () => {
  test('6 real OS processes concurrently writing distinct notes and appending to a shared note lose 0 updates', async () => {
    const agentDir = makeTempDir('vela-mp-mem-')
    const scriptDir = makeTempDir('vela-mp-script-')
    const store = new ProjectStore({ agentDir, env: {} })
    const memory = new ProjectMemoryService({ agentDir, env: {}, store })
    const proj = await store.createProject({
      name: 'Stress Project',
      useAccountMemory: false,
    })

    const memoryServicePath = resolve(
      DESKTOP_ROOT,
      'src/main/projects/memory-service.ts',
    )
    const workerScript = join(scriptDir, 'worker.ts')
    writeFileSync(
      workerScript,
      `
import { ProjectMemoryService } from ${JSON.stringify(memoryServicePath)}

const [agentDir, slug, workerIdx, uniqueCountStr, appendCountStr] = process.argv.slice(2)
const uniqueCount = Number(uniqueCountStr)
const appendCount = Number(appendCountStr)
const service = new ProjectMemoryService({ agentDir, env: {} })
const target = { layer: 'project' as const, slug }

for (let i = 0; i < uniqueCount; i++) {
  await service.save(target, {
    name: \`Worker \${workerIdx} Note \${i}\`,
    description: \`Concurrent write from worker \${workerIdx} item \${i}\`,
    type: 'project',
    content: \`Payload worker=\${workerIdx} seq=\${i}\`,
    sourceThreadId: \`thr_w\${workerIdx}\`,
  })
}

for (let i = 0; i < appendCount; i++) {
  await service.appendNote(target, {
    name: 'Shared Log',
    description: 'Shared concurrent append target',
    type: 'project',
    addition: \`line-w\${workerIdx}-\${i}\`,
    sourceThreadId: \`thr_w\${workerIdx}\`,
  })
}
`,
    )

    const WORKERS = 6
    const UNIQUE_PER_WORKER = 8
    const APPENDS_PER_WORKER = 6

    const results = await Promise.all(
      Array.from({ length: WORKERS }, (_, idx) =>
        runBunWorker(workerScript, [
          agentDir,
          proj.slug,
          String(idx),
          String(UNIQUE_PER_WORKER),
          String(APPENDS_PER_WORKER),
        ]),
      ),
    )

    for (const res of results) {
      if (res.code !== 0) {
        throw new Error(`Worker failed (exit ${res.code}): ${res.stderr}`)
      }
    }

    const expectedTotalEntries = WORKERS * UNIQUE_PER_WORKER + 1
    const entries = await memory.listLayerEntries({
      layer: 'project',
      slug: proj.slug,
    })
    expect(entries).toHaveLength(expectedTotalEntries)

    // Verify all 36 concurrent appends survived in Shared Log
    const shared = entries.find((e) => e.name === 'Shared Log')
    expect(shared).toBeDefined()
    const sharedLines = shared!.content.split('\n').filter(Boolean)
    expect(sharedLines).toHaveLength(WORKERS * APPENDS_PER_WORKER)
    for (let w = 0; w < WORKERS; w++) {
      for (let i = 0; i < APPENDS_PER_WORKER; i++) {
        expect(sharedLines).toContain(`line-w${w}-${i}`)
      }
    }

    // Verify MEMORY.md <= 200 lines, valid, 0 lint issues, 0600 files, 0700 dirs, 0 leftover temp/lock files
    const memoryDir = store.layoutFor(proj.slug).memoryDir
    expect(statSync(memoryDir).mode & 0o777).toBe(0o700)
    const diskFiles = readdirSync(memoryDir)
    expect(
      diskFiles.filter((f) => f.includes('.tmp.') || f.endsWith('.lock')),
    ).toEqual([])

    for (const filename of diskFiles) {
      const fullPath = join(memoryDir, filename)
      const stat = statSync(fullPath)
      if (filename === 'managed' && stat.isDirectory()) {
        expect(stat.mode & 0o777).toBe(0o700)
        continue
      }
      expect(stat.mode & 0o777).toBe(0o600)
      if (filename !== PROJECT_MEMORY_INDEX_FILE) {
        const detail = await memory.readFile(
          { layer: 'project', slug: proj.slug },
          filename,
        )
        expect(detail?.entry).not.toBeNull()
        const parsed = parseMemoryFrontmatter(detail!.rawContent)
        expect(parsed.ok).toBe(true)
      }
    }

    const indexDetail = await memory.readFile(
      { layer: 'project', slug: proj.slug },
      PROJECT_MEMORY_INDEX_FILE,
    )
    expect(indexDetail).not.toBeNull()
    expect(indexDetail!.rawContent.split('\n').length).toBeLessThanOrEqual(
      PROJECT_MEMORY_MAX_INDEX_LINES,
    )
    expect(await memory.lint(proj.slug)).toEqual([])
  })

  test('6 real OS processes concurrently mutating ProjectStore threads and P2P grants lose 0 updates', async () => {
    const agentDir = makeTempDir('vela-mp-store-')
    const scriptDir = makeTempDir('vela-mp-store-script-')
    const store = new ProjectStore({ agentDir, env: {} })
    const hub = await store.createProject({ name: 'Hub' })
    const peers = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        store.createProject({ name: `Peer ${idx}` }),
      ),
    )

    const storePath = resolve(DESKTOP_ROOT, 'src/main/projects/store.ts')
    const workerScript = join(scriptDir, 'store-worker.ts')
    writeFileSync(
      workerScript,
      `
import { ProjectStore } from ${JSON.stringify(storePath)}

const [agentDir, hubSlug, peerSlug, idx] = process.argv.slice(2)
const store = new ProjectStore({ agentDir, env: {} })
const now = Date.now()
await store.upsertThread(hubSlug, {
  id: \`thr_\${idx}\`,
  title: \`Thread \${idx}\`,
  terminalAddress: \`t\${idx}\`,
  machine: null,
  engine: 'claude',
  status: 'working',
  pinned: false,
  createdAt: now,
  updatedAt: now,
})
await store.grantP2PAlwaysAllow(hubSlug, peerSlug)
`,
    )

    const results = await Promise.all(
      peers.map((peer, idx) =>
        runBunWorker(workerScript, [
          agentDir,
          hub.slug,
          peer.slug,
          String(idx),
        ]),
      ),
    )
    for (const res of results) {
      if (res.code !== 0) {
        throw new Error(`Store worker failed (exit ${res.code}): ${res.stderr}`)
      }
    }

    const threads = await store.listThreads(hub.slug)
    expect(threads).toHaveLength(6)
    const grants = await store.listP2PGrants(hub.slug)
    expect(grants).toHaveLength(6)
    expect(statSync(store.root.p2pGrantsFile).mode & 0o777).toBe(0o600)
    expect(
      readdirSync(store.root.projectsRoot).filter(
        (f) => f.includes('.tmp.') || f.endsWith('.lock'),
      ),
    ).toEqual([])
  })

  test('fresh Account Memory layer initialized by 6 concurrent OS processes preserves all MEMORY.md entries', async () => {
    const agentDir = makeTempDir('vela-mp-acct-')
    const scriptDir = makeTempDir('vela-mp-acct-script-')
    const memory = new ProjectMemoryService({ agentDir, env: {} })

    const memoryServicePath = resolve(
      DESKTOP_ROOT,
      'src/main/projects/memory-service.ts',
    )
    const workerScript = join(scriptDir, 'acct-worker.ts')
    writeFileSync(
      workerScript,
      `
import { ProjectMemoryService } from ${JSON.stringify(memoryServicePath)}

const [agentDir, workerIdx] = process.argv.slice(2)
const service = new ProjectMemoryService({ agentDir, env: {} })
await service.save(
  { layer: 'account' },
  {
    name: \`Account Note \${workerIdx}\`,
    description: \`Saved concurrently on fresh account layer by worker \${workerIdx}\`,
    type: 'user',
    content: \`Fresh layer payload \${workerIdx}\`,
  },
)
`,
    )

    const WORKERS = 6
    const results = await Promise.all(
      Array.from({ length: WORKERS }, (_, idx) =>
        runBunWorker(workerScript, [agentDir, String(idx)]),
      ),
    )
    for (const res of results) {
      if (res.code !== 0) {
        throw new Error(
          `Account worker failed (exit ${res.code}): ${res.stderr}`,
        )
      }
    }

    const entries = await memory.listLayerEntries({ layer: 'account' })
    expect(entries).toHaveLength(WORKERS)
    const indexDetail = await memory.readFile(
      { layer: 'account' },
      PROJECT_MEMORY_INDEX_FILE,
    )
    expect(indexDetail).not.toBeNull()
    for (const entry of entries) {
      expect(indexDetail!.rawContent).toContain(entry.filename)
    }
    expect(await memory.lintLayer({ layer: 'account' })).toEqual([])
  })

  test('concurrent p2pEnabled=false vs grantP2PAlwaysAllow across OS processes never leaves a stale grant', async () => {
    const agentDir = makeTempDir('vela-mp-p2p-race-')
    const scriptDir = makeTempDir('vela-mp-p2p-race-script-')
    const store = new ProjectStore({ agentDir, env: {} })
    const alpha = await store.createProject({ name: 'Alpha' })
    const peers = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        store.createProject({ name: `Target ${idx}` }),
      ),
    )

    const storePath = resolve(DESKTOP_ROOT, 'src/main/projects/store.ts')
    const granterScript = join(scriptDir, 'granter.ts')
    const disablerScript = join(scriptDir, 'disabler.ts')
    writeFileSync(
      granterScript,
      `
import { ProjectStore } from ${JSON.stringify(storePath)}
const [agentDir, alphaSlug, peerSlug] = process.argv.slice(2)
const store = new ProjectStore({ agentDir, env: {} })
try {
  await store.grantP2PAlwaysAllow(alphaSlug, peerSlug)
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error)
  if (!msg.includes('p2pEnabled is false')) throw error
}
`,
    )
    writeFileSync(
      disablerScript,
      `
import { ProjectStore } from ${JSON.stringify(storePath)}
const [agentDir, alphaSlug] = process.argv.slice(2)
const store = new ProjectStore({ agentDir, env: {} })
await store.updateProject(alphaSlug, { p2pEnabled: false })
`,
    )

    const results = await Promise.all([
      runBunWorker(disablerScript, [agentDir, alpha.slug]),
      ...peers.map((peer) =>
        runBunWorker(granterScript, [agentDir, alpha.slug, peer.slug]),
      ),
    ])
    for (const res of results) {
      if (res.code !== 0) {
        throw new Error(
          `P2P race worker failed (exit ${res.code}): ${res.stderr}`,
        )
      }
    }

    const updated = await store.getProject(alpha.slug)
    expect(updated?.p2pEnabled).toBe(false)
    expect(await store.listP2PGrants(alpha.slug)).toEqual([])
  })

  test('concurrent deleteEntry during listLayerFiles and readFile never throws unhandled ENOENT', async () => {
    const agentDir = makeTempDir('vela-mp-del-race-')
    const store = new ProjectStore({ agentDir, env: {} })
    const memory = new ProjectMemoryService({ agentDir, env: {}, store })
    const proj = await store.createProject({ name: 'Delete Race' })
    const target = { layer: 'project' as const, slug: proj.slug }

    const saved = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        memory.save(target, {
          name: `Transient ${idx}`,
          description: `Temp note ${idx}`,
          type: 'project',
          content: `Transient body ${idx}`,
        }),
      ),
    )

    await Promise.all([
      ...saved.map((entry) => memory.deleteEntry(target, entry.filename)),
      ...saved.map((entry) => memory.readFile(target, entry.filename)),
      memory.listLayerFiles(target),
      memory.listLayerFiles(target),
    ])

    expect(await memory.listLayerEntries(target)).toEqual([])
  })

  test('live OS process holding a lock past staleMs is never preempted by another OS process', async () => {
    const dir = makeTempDir('vela-mp-live-lock-')
    const scriptDir = makeTempDir('vela-mp-live-lock-script-')
    const lockPath = join(dir, '.shared.lock')
    const logPath = join(dir, 'events.log')
    const atomicFsPath = resolve(DESKTOP_ROOT, 'src/main/projects/atomic-fs.ts')
    const workerScript = join(scriptDir, 'holder.ts')
    writeFileSync(
      workerScript,
      `
import { appendFileSync } from 'node:fs'
import { withFileLock } from ${JSON.stringify(atomicFsPath)}

const [lockPath, logPath, label, holdMsStr, delayMsStr] = process.argv.slice(2)
const holdMs = Number(holdMsStr)
const delayMs = Number(delayMsStr)
if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))

await withFileLock(
  lockPath,
  async () => {
    appendFileSync(logPath, \`\${label}:enter:\${Date.now()}\\n\`)
    if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs))
    appendFileSync(logPath, \`\${label}:exit:\${Date.now()}\\n\`)
  },
  { timeoutMs: 5000, staleMs: 40 },
)
`,
    )

    const [first, second] = await Promise.all([
      runBunWorker(workerScript, [lockPath, logPath, 'w1', '180', '0']),
      runBunWorker(workerScript, [lockPath, logPath, 'w2', '20', '30']),
    ])
    expect(first.code).toBe(0)
    expect(second.code).toBe(0)

    const events = (await Bun.file(logPath).text())
      .trim()
      .split('\n')
      .map((line) => line.split(':').slice(0, 2).join(':'))
    // Either w1 ran completely before w2 or w2 ran completely before w1 — never interleaved!
    expect([
      ['w1:enter', 'w1:exit', 'w2:enter', 'w2:exit'],
      ['w2:enter', 'w2:exit', 'w1:enter', 'w1:exit'],
    ]).toContainEqual(events)
    expect(readdirSync(dir).filter((f) => f.endsWith('.lock'))).toEqual([])
  })

  test('deleteProject racing concurrent store and memory mutations across OS processes never resurrects a ghost directory', async () => {
    const agentDir = makeTempDir('vela-mp-delete-race-')
    const scriptDir = makeTempDir('vela-mp-delete-race-script-')
    const store = new ProjectStore({ agentDir, env: {} })
    const proj = await store.createProject({ name: 'Doomed', slug: 'doomed' })

    const storePath = resolve(DESKTOP_ROOT, 'src/main/projects/store.ts')
    const memPath = resolve(DESKTOP_ROOT, 'src/main/projects/memory-service.ts')
    const mutatorScript = join(scriptDir, 'mutator.ts')
    const deleterScript = join(scriptDir, 'deleter.ts')

    writeFileSync(
      mutatorScript,
      `
import { ProjectMemoryService } from ${JSON.stringify(memPath)}
import { ProjectStore } from ${JSON.stringify(storePath)}

const [agentDir, slug, idx] = process.argv.slice(2)
const store = new ProjectStore({ agentDir, env: {} })
const memory = new ProjectMemoryService({ agentDir, env: {}, store })

const allowMissing = (error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error)
  if (!msg.includes('does not exist')) throw error
}

for (let i = 0; i < 4; i++) {
  await store.writeInstructions(slug, \`inst-\${idx}-\${i}\`).catch(allowMissing)
  await store.writeActiveWork(slug, \`work-\${idx}-\${i}\`).catch(allowMissing)
  await store.upsertThread(slug, {
    id: \`thr_\${idx}_\${i}\`,
    title: \`Thread \${idx}-\${i}\`,
    terminalAddress: \`t\${idx}\`,
    machine: null,
    engine: 'claude',
    status: 'working',
    pinned: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }).catch(allowMissing)
  await memory.save(
    { layer: 'project', slug },
    {
      name: \`Note \${idx}-\${i}\`,
      description: 'Race note',
      type: 'project',
      content: \`body \${idx}-\${i}\`,
    },
  ).catch(allowMissing)
}
`,
    )

    writeFileSync(
      deleterScript,
      `
import { ProjectStore } from ${JSON.stringify(storePath)}
const [agentDir, slug] = process.argv.slice(2)
const store = new ProjectStore({ agentDir, env: {} })
await new Promise((r) => setTimeout(r, 15))
await store.deleteProject(slug)
`,
    )

    const results = await Promise.all([
      runBunWorker(deleterScript, [agentDir, proj.slug]),
      ...Array.from({ length: 4 }, (_, idx) =>
        runBunWorker(mutatorScript, [agentDir, proj.slug, String(idx)]),
      ),
    ])
    for (const res of results) {
      if (res.code !== 0) {
        throw new Error(
          `Delete race worker failed (exit ${res.code}): ${res.stderr}`,
        )
      }
    }

    // Project dir must be completely absent (never resurrected as a ghost dir) and slug immediately reusable
    expect(existsSync(store.layoutFor(proj.slug).projectDir)).toBe(false)
    expect(await store.getProject(proj.slug)).toBeNull()
    expect(
      readdirSync(store.root.projectsRoot).filter(
        (f) => f.includes('.tmp.') || f.endsWith('.lock'),
      ),
    ).toEqual([])
    const recreated = await store.createProject({
      name: 'Doomed Reborn',
      slug: proj.slug,
    })
    expect(recreated.slug).toBe(proj.slug)
  })
})
