import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openReconnectSocket } from '../../../src/cli/tui-connection.ts'
import {
  currentInstallation,
  type InstallationService,
  installationUpdateHooks,
  listInstallationServices,
} from '../../../src/daemon/installation.ts'
import { registeredService } from '../../../src/daemon/installation-registry.ts'
import { ensureDaemonRunning } from '../../../src/daemon/launcher.ts'
import { assertUpdateAllowed } from '../../../src/daemon/update-fence.ts'
import { runUpdate } from '../../../src/updates/coordinator.ts'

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

// Always run as a child with its own HOME, including for inventory reads.
if (import.meta.main) {
  assert.match(
    homedir(),
    /^\/(?:private\/)?tmp\/(?:vt-[a-zA-Z0-9]{6}\/tmp\/)?v-owner-[a-zA-Z0-9]{6}$/,
  )

  const [action, id] = process.argv.slice(2)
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
