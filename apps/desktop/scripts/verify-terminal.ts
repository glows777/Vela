/** Run with Bun against a packaged Vela.app or extracted Linux directory. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright'
import { version } from '../../../packages/vela/package.json'

assert(process.argv[2], 'Pass the root directory of a packaged app')
const root = realpathSync(process.argv[2])
const mac = process.platform === 'darwin'
const executablePath = join(root, mac ? 'Contents/MacOS/Vela' : 'Vela')
const cli = join(
  root,
  mac ? 'Contents/Resources' : 'resources',
  'app.asar.unpacked/.vite/build/cli.mjs',
)
const home = realpathSync(mkdtempSync(join(tmpdir(), 'Vela terminal ')))
const agentDir = join(home, 'data')
const bin = join(home, '.local/bin')
const launcher = join(bin, 'vela')
const env = {
  HOME: home,
  VELA_TEST_ROOT: home,
  VELA_DIR: agentDir,
  VELA_MODEL: 'mock',
  VELA_OFFLINE: '1',
  VELA_HERDR_SOCKET: 'off',
  VELA_OPEN_ARTIFACTS: 'off',
  VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1',
  PATH: bin,
  TERM: 'xterm-256color',
  LANG: 'en_US.UTF-8',
}
const display: Record<string, string> = {}
for (const key of [
  'DISPLAY',
  'XAUTHORITY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
]) {
  const value = process.env[key]
  if (value) display[key] = value
}
function run(args: string[], input = '', code = 0) {
  const installed = existsSync(launcher)
  const child = spawnSync(
    installed ? launcher : executablePath,
    installed ? args : [cli, ...args],
    {
      cwd: home,
      input,
      encoding: 'utf8',
      timeout: 20000,
      env: installed ? env : { ...env, ELECTRON_RUN_AS_NODE: '1' },
    },
  )
  if (child.error) throw child.error
  assert.equal(
    child.status,
    code,
    `${args.join(' ')}: ${child.stderr.slice(-1200)}`,
  )
  return child
}

async function interactive() {
  let output = ''
  let sent = false
  const child = Bun.spawn([launcher, '--session', 'terminal-test'], {
    cwd: home,
    env,
    timeout: 20000,
    terminal: {
      cols: 100,
      rows: 30,
      data(tty, bytes) {
        output += new TextDecoder().decode(bytes)
        if (!sent && output.includes('piped prompt')) {
          sent = true
          tty.write('\x04')
        }
      },
    },
  })
  try {
    assert.equal(await child.exited, 0, output.slice(-500))
    assert.match(output, /piped prompt/)
  } finally {
    child.terminal?.close()
  }
}

try {
  assert.equal(run(['--version']).stdout.trim(), version)
  assert.match(run(['--help']).stdout, /Usage:/)
  run(['--unknown-option'], '', 2)
  run(['@missing.txt'], '', 1)
  assert(!existsSync(join(agentDir, 'vela.db')))
  assert(
    !existsSync(
      join(
        root,
        mac ? 'Contents/Resources' : 'resources',
        'app.asar.unpacked/.vite/build/daemon.mjs',
      ),
    ),
    'Packaged app must not ship retired daemon.mjs',
  )
  const first = run(['-p', '--session', 'terminal-test'], 'piped prompt')
  assert.match(first.stdout, /Vela demo model/)
  assert(!existsSync(join(agentDir, 'daemon.pid')))
  assert.match(run(['daemon', 'status'], '', 2).stderr, /retired/i)
  const foreign = '#!/bin/sh\necho independent\n'
  mkdirSync(bin, { recursive: true })
  writeFileSync(launcher, foreign, { mode: 0o755 })
  const profile = join(home, 'profile')
  mkdirSync(profile, { recursive: true })
  writeFileSync(
    join(profile, 'desktop-preferences.json'),
    JSON.stringify({ locale: 'en' }),
  )
  const desktop = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`],
    env: { ...env, ...display },
    chromiumSandbox: true,
    timeout: 30000,
  })
  try {
    const page = await desktop.firstWindow({ timeout: 30000 })
    page.setDefaultTimeout(12000)
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true })
    await page.getByRole('button', { name: /^Settings/ }).click()
    await button('Integrations').click()
    await page.getByText('Terminal launcher', { exact: true }).waitFor()
    assert.equal(
      (await page.evaluate(() => window.vela.settings())).folder,
      agentDir,
    )
    assert.equal(run(['--version']).stdout.trim(), 'independent')
    assert.equal(readFileSync(launcher, 'utf8'), foreign)
    assert.equal(await button('Install launcher').count(), 0)
    rmSync(launcher)
    await button('Refresh').click()
    await button('Install launcher').click()
    await button('Remove launcher').waitFor()
    assert.equal(run(['--version']).stdout.trim(), version)
    assert.match(run(['lark', '--help']).stdout, /vela lark/)
    const json = run([
      '--mode',
      'json',
      '--session',
      'terminal-test',
      'second prompt',
    ]).stdout
    assert(
      json
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .some((e) => e.type === 'run_finished'),
    )
    run(['--export', 'terminal-test', 'history.jsonl'])
    const history = readFileSync(join(home, 'history.jsonl'), 'utf8')
    assert.match(history, /piped prompt/)
    assert.match(history, /second prompt/)
    writeFileSync(
      join(home, 'my extension.ts'),
      `import {z} from 'zod'
      import {type ExtensionAPI, silentLogger} from '@glows777/vela/extension-api'
      export default (api: ExtensionAPI) => {
        silentLogger.debug('test')
        api.registerCommand('ping',{handler:async (_,ctx)=>ctx.notify(z.string().parse('pong'))})
      }`,
    )
    assert.match(run(['-p', '-e', 'my extension.ts', '/ping']).stderr, /pong/)
    await interactive()
    assert(!existsSync(join(agentDir, 'daemon.pid')))
    await button('Remove launcher').click()
    await button('Install launcher').waitFor()
    assert(!existsSync(launcher))
    assert(!existsSync(join(home, '.vela', 'vela.db')))
  } finally {
    await desktop.close()
  }
  console.log('Packaged CLI and Desktop terminal integration passed.')
} finally {
  rmSync(home, { recursive: true, force: true })
}
