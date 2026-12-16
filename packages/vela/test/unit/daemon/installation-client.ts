import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openReconnectSocket } from '../../../src/cli/tui-connection.ts'
import {
  currentInstallation,
  type InstallationService,
  installationUpdateHooks,
  listInstallationServices,
} from '../../../src/daemon/installation.ts'
import { registeredService } from '../../../src/daemon/installation-registry.ts'
import { ensureDaemonRunning } from '../../../src/daemon/launcher.ts'
import { isPidAlive } from '../../../src/daemon/probe.ts'
import { DAEMON_PROTOCOL_VERSION } from '../../../src/daemon/protocol.ts'
import { assertUpdateAllowed } from '../../../src/daemon/update-fence.ts'
import { readUpdate, runUpdate } from '../../../src/updates/coordinator.ts'

export const clientPath = import.meta.path

// Only modify the synthetic package built under the fixture's temporary HOME.
async function update(id: string) {
  assert.equal(
    id,
    join(homedir(), '.bun/install/global/node_modules/@glows777/vela'),
  )
  const path = join(id, 'package.json')
  const read = () => JSON.parse(readFileSync(path, 'utf8'))
  const hooks = installationUpdateHooks(id)
  const outcome = await runUpdate({
    ...hooks,
    installationId: id,
    candidateId: 'fixture-0.13.2',
    fromVersion: '0.13.1',
    targetVersion: '0.13.2',
    async verify() {
      assert.equal(read().version, '0.13.1')
    },
    async installedVersion() {
      return read().version
    },
    async install() {
      const fresh = join(homedir(), 'never-started')
      const cli = join(id, 'dist/cli/main.js')
      for (const action of ['start', 'run']) {
        const proc = Bun.spawn([process.execPath, cli, 'daemon', action], {
          env: {
            HOME: homedir(),
            VELA_DIR: fresh,
            VELA_UPDATE_TOKEN: 'inherited',
          },
          stdout: 'ignore',
          stderr: 'pipe',
        })
        try {
          await Promise.race([proc.exited, Bun.sleep(5000)])
          assert.equal(proc.exitCode, 1)
          assert.match(await proc.stderr.text(), /update in progress/)
        } finally {
          if (proc.exitCode === null) proc.kill()
          await proc.exited
        }
      }
      assert(!existsSync(join(fresh, 'vela.db')))
      await assert.rejects(
        ensureDaemonRunning({ agentDir: join(homedir(), 'second') }),
        /update in progress/,
      )
      writeFileSync(path, JSON.stringify({ ...read(), version: '0.13.2' }))
    },
    async restart(service, token, version) {
      assert.throws(
        () => assertUpdateAllowed(join(homedir(), 'second'), id, token),
        /update in progress/,
      )
      await hooks.restart(service, token, version)
      assert.throws(
        () => assertUpdateAllowed(service.agentDir, id, token),
        /update in progress/,
      )
      assert.equal(
        registeredService(service.agentDir)?.instanceId,
        service.hello?.instanceId,
      )
      assert.equal(
        registeredService(service.agentDir, true)?.owner.version,
        version,
      )
    },
  })
  assert.equal(outcome.phase, 'completed', outcome.message)
  const result = await hooks.inventory()
  for (const s of result)
    assert.equal(registeredService(s.agentDir)?.owner.version, '0.13.2')
  console.log(JSON.stringify(result))
}

async function desktopUpdate(specJson: string) {
  const spec = JSON.parse(specJson) as {
    mode:
      | 'upgrade'
      | 'mismatch'
      | 'tampered'
      | 'invalid-protocol'
      | 'recover-crash'
      | 'recover-resume'
    root: string
    resources: string
    manifestRel: string
    daemonRel: string
    candidate: string
    runningDir: string
    stoppedDir?: string
    coreVersion: string
    targetAppVersion: string
    targetProtocol: number
  }
  const parent = dirname(spec.root)
  const manifestPath = (dir: string) => join(dir, spec.manifestRel)
  const readManifest = (dir = spec.root) =>
    JSON.parse(readFileSync(manifestPath(dir), 'utf8')) as {
      version: string
      coreVersion: string
    }
  const before = registeredService(spec.runningDir)!
  assert.ok(before, 'expected registered running service before update')
  const stage = mkdtempSync(join(parent, '.vela-update-'))
  const previous = join(stage, 'previous')
  const staged = join(stage, 'candidate')
  if (spec.mode !== 'recover-resume') renameSync(spec.candidate, staged)
  let moved = false
  let expectedDaemon = readFileSync(
    join(spec.mode === 'recover-resume' ? spec.root : staged, spec.daemonRel),
    'utf8',
  )
  const hooks = installationUpdateHooks(spec.resources)
  let completed = false
  const isTargetInstalled = async () =>
    existsSync(spec.root) &&
    readManifest().version === spec.targetAppVersion &&
    readManifest().coreVersion === spec.coreVersion &&
    readFileSync(join(spec.root, spec.daemonRel), 'utf8') === expectedDaemon
  const rollback = async () => {
    if (!moved) return
    if (existsSync(spec.root)) {
      if (!(await isTargetInstalled())) throw new Error('Desktop changed')
      renameSync(spec.root, staged)
    }
    renameSync(previous, spec.root)
    moved = false
  }
  const plan = {
    ...hooks,
    installationId: spec.resources,
    candidateId: `sha256:${spec.mode.startsWith('recover-') ? 'recover' : spec.mode}:${spec.targetAppVersion}:${spec.targetProtocol}`,
    fromVersion: spec.coreVersion,
    targetVersion: spec.coreVersion,
    targetProtocolVersion: spec.targetProtocol,
    readyMs: 5000,
    async verify() {
      assert.equal(readManifest().coreVersion, spec.coreVersion)
      assert.ok(lstatSync(staged).isDirectory())
    },
    async installedVersion() {
      return readManifest().coreVersion
    },
    isTargetInstalled,
    async install() {
      renameSync(spec.root, previous)
      moved = true
      renameSync(staged, spec.root)
      if (spec.mode === 'tampered') {
        writeFileSync(
          join(spec.root, spec.daemonRel),
          `${expectedDaemon}\n// tampered\n`,
        )
      }
    },
    rollback,
  }
  try {
    if (spec.mode === 'invalid-protocol') {
      const opDb = join(homedir(), '.local/state/vela/updates/operations.db')
      const beforeReceipt = existsSync(opDb)
        ? readUpdate(spec.resources)
        : undefined
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        await assert.rejects(
          runUpdate({ ...plan, targetProtocolVersion: bad }),
          /Invalid target daemon protocol/,
        )
      }
      assert.deepEqual(
        existsSync(opDb) ? readUpdate(spec.resources) : undefined,
        beforeReceipt,
      )
      expectedDaemon = ''
      renameSync(staged, spec.candidate)
      console.log(JSON.stringify({ ok: true }))
      return
    }
    if (spec.mode === 'recover-crash') {
      await runUpdate({
        ...plan,
        async commit() {
          // Exit abruptly after N+1 replacement started, wrote .pending, and passed ready().
          rmSync(stage, { recursive: true, force: true })
          process.exit(44)
        },
      })
      throw new Error('Expected simulated helper crash before commit')
    }
    if (spec.mode === 'recover-resume') {
      const recovered = await runUpdate(plan)
      assert.equal(recovered.phase, 'completed', recovered.message)
      completed = true
      const after = registeredService(spec.runningDir)!
      console.log(
        JSON.stringify({
          phase: recovered.phase,
          protocolVersion: after.protocolVersion,
          fingerprintChanged:
            after.owner.fingerprint !== before.owner.fingerprint,
          pendingExists: Boolean(registeredService(spec.runningDir, true)),
        }),
      )
      return
    }
    let spawnedPid: number | undefined
    const outcome = await runUpdate({
      ...plan,
      async restart(service, token, version, protocolVersion) {
        try {
          await hooks.restart(service, token, version, protocolVersion)
        } catch (error) {
          const ownerFile = join(service.agentDir, 'daemon.owner')
          if (existsSync(ownerFile)) {
            const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as {
              pid?: number
            }
            if (owner.pid) spawnedPid = owner.pid
          }
          throw error
        }
      },
    })
    completed = outcome.phase === 'completed'
    const afterRunning = registeredService(spec.runningDir)!
    const afterStopped = spec.stoppedDir
      ? registeredService(spec.stoppedDir)
      : undefined
    const db = new DatabaseSync(
      join(homedir(), '.local/state/vela/updates/operations.db'),
    )
    const fences = (
      db
        .prepare('SELECT count(*) AS n FROM fences WHERE installation=?')
        .get(spec.resources) as { n: number }
    ).n
    db.close()
    if (completed || !moved) rmSync(stage, { recursive: true, force: true })
    else {
      if (existsSync(staged)) renameSync(staged, spec.candidate)
    }
    let oldClientRejected = false
    if (completed) {
      try {
        await ensureDaemonRunning({
          agentDir: spec.stoppedDir ?? spec.runningDir,
        })
      } catch (error) {
        oldClientRejected = /Incompatible daemon protocol/.test(String(error))
      }
    }
    console.log(
      JSON.stringify({
        phase: outcome.phase,
        message: outcome.message,
        intervention: outcome.intervention,
        receiptPhase: readUpdate(spec.resources)?.phase,
        fences,
        stageExists: existsSync(stage),
        runningProtocol: afterRunning.protocolVersion,
        runningFingerprintChanged:
          afterRunning.owner.fingerprint !== before.owner.fingerprint,
        runningInstanceChanged: afterRunning.instanceId !== before.instanceId,
        pendingExists: Boolean(registeredService(spec.runningDir, true)),
        stoppedProtocol: afterStopped?.protocolVersion,
        stoppedFingerprintMatches:
          afterStopped?.owner.fingerprint === afterRunning.owner.fingerprint,
        stoppedInstanceId: afterStopped?.instanceId,
        spawnedAlive: spawnedPid ? isPidAlive(spawnedPid) : false,
        oldClientRejected,
        installedAppVersion: existsSync(manifestPath(spec.root))
          ? readManifest().version
          : undefined,
        fromProtocol: DAEMON_PROTOCOL_VERSION,
      }),
    )
  } finally {
    if (completed || !moved || spec.mode === 'invalid-protocol') {
      rmSync(stage, { recursive: true, force: true })
    } else if (spec.mode === 'tampered') {
      rmSync(spec.root, { recursive: true, force: true })
      if (existsSync(previous)) renameSync(previous, spec.root)
      rmSync(stage, { recursive: true, force: true })
    }
  }
}

// Always run as a child with its own HOME, including for inventory reads.
if (import.meta.main) {
  assert.match(
    homedir(),
    /^\/(?:private\/)?tmp\/(?:vt-[a-zA-Z0-9]{6}\/tmp\/)?v-owner-[a-zA-Z0-9]{6}$/,
  )

  const [action, id] = process.argv.slice(2)
  if (action === 'desktop-update') {
    await desktopUpdate(id!)
    process.exit(0)
  }
  if (currentInstallation() || !id)
    throw new Error('Expected an independent SDK client and an install ID.')
  if (action === 'inventory') {
    const services: InstallationService[] = await listInstallationServices(id)
    console.log(JSON.stringify(services))
  } else if (action === 'update') {
    await update(id)
  } else if (action === 'start') {
    const hello = await ensureDaemonRunning({
      daemonCommand: { command: 'must-never-be-spawned', args: ['--bad-arg'] },
    })
    const runtime = await openReconnectSocket(hello.agentDir, process.env)(
      false,
      () => {},
    )
    await runtime.dispose()
    console.log(hello.appVersion)
  } else throw new Error('Unexpected fixture action')
}
