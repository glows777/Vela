import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { discoverDrivers } from '../../packages/vela/src/driver/external/discovery.ts'

const roots: string[] = []
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'vela-agents-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

function install(file: string, text: string) {
  writeFileSync(`${file}.new`, text, { mode: 0o755 })
  renameSync(`${file}.new`, file)
}

test('source launchers use native CLIs, preserve channel policy and defer to explicit commands', () => {
  const dir = home()
  const bin = join(dir, '.local/bin')
  mkdirSync(bin, { recursive: true })
  const hostEnv = {
    HOME: dir,
    PATH: './project-bin',
    ELECTRON_RUN_AS_NODE: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'fixture',
    CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '4',
  }
  const drivers = discoverDrivers({}, hostEnv)
  const claude = join(bin, 'claude')
  install(claude, '#!/bin/sh\nexit 1\n')
  const local = drivers.launch('claude-code', false)
  expect(local.command).toBe(claude)
  expect(local.args).toEqual([])
  expect(local.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  install(claude, '#!/bin/sh\nexit 2\n')
  expect(drivers.launch('claude-code', false).identity).not.toBe(local.identity)
  const native = join(bin, 'codex')
  const node = join(bin, 'node')
  install(native, '#!/usr/bin/env node\n')
  install(node, '#!/bin/sh\nexit 1\n')
  const direct = drivers.launch('codex', false)
  expect(direct.command).toBe(native)
  expect(direct.args).toEqual([])
  expect(direct.env.PATH).toBe(bin)
  expect(direct.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  install(node, '#!/bin/sh\nexit 2\n')
  const replaced = drivers.launch('codex', false)
  expect(replaced.identity).not.toBe(direct.identity)
  install(native, '#!/usr/bin/env node\n// new\n')
  expect(drivers.launch('codex', false).identity).not.toBe(replaced.identity)
  expect(
    discoverDrivers({}, { ...hostEnv, CODEX_PATH: native }).launch(
      'codex',
      false,
    ).command,
  ).toBe(native)
  for (const command of ['codex-acp', join(bin, 'codex-acp.mjs')]) {
    expect(() =>
      discoverDrivers({ drivers: { codex: { command } } }, hostEnv).launch(
        'codex',
        false,
      ),
    ).toThrow('native codex executable')
  }
  const channel = drivers.launch('claude-code', true)
  expect(channel.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
  expect(channel.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBeUndefined()
  expect(channel.args).toEqual([])
  const shim = join(dir, 'node_modules/.bin/claude-agent-acp')
  const owner = {
    command: node,
    args: [shim],
    env: { CLAUDE_CODE_EXECUTABLE: claude },
  }
  const managed = (
    config: typeof owner | { command: string; args: string[] },
  ) =>
    discoverDrivers({ drivers: { 'claude-code': config } }, hostEnv).launch(
      'claude-code',
      false,
    )
  expect(managed(owner)).toMatchObject({ command: claude, args: [] })
  expect(owner.args).toEqual([shim])
  for (const invalid of [
    { command: node, args: [shim] },
    { ...owner, args: [shim, 'extra'] },
    { ...owner, command: shim, args: [] },
    { ...owner, command: 'bun' },
    { ...owner, args: ['--hide-claude-auth'] },
    { ...owner, env: { CLAUDE_CODE_EXECUTABLE: shim } },
  ])
    expect(() => managed(invalid)).toThrow('native claude')
  const alias = join(bin, 'alias')
  install(join(bin, 'claude-agent-acp'), '#!/bin/sh\nexit 1\n')
  symlinkSync(join(bin, 'claude-agent-acp'), alias)
  expect(() => managed({ command: alias, args: [] })).toThrow('native claude')
  expect(() =>
    managed({
      ...owner,
      env: { CLAUDE_CODE_EXECUTABLE: join(bin, 'missing') },
    }),
  ).toThrow('not found')

  const override = discoverDrivers(
    { drivers: { codex: { command: 'custom-codex', args: ['--custom'] } } },
    hostEnv,
  )
  expect(() => override.launch('codex', false)).toThrow(/configured/)
  install(join(bin, 'custom-codex'), '#!/bin/sh\nexit 0\n')
  expect(
    override.launch('codex', false).env.ELECTRON_RUN_AS_NODE,
  ).toBeUndefined()
  const custom = discoverDrivers(
    {
      drivers: {
        codex: {
          command: 'custom-codex',
          args: ['adapter.mjs'],
          env: { ELECTRON_RUN_AS_NODE: '1' },
        },
      },
    },
    { HOME: dir },
  )
  expect(custom.launch('codex', false).env.ELECTRON_RUN_AS_NODE).toBe('1')
  expect(override.launch('codex', false)).toMatchObject({
    command: join(bin, 'custom-codex'),
    args: ['--custom'],
  })
})

test('a GUI daemon discovers NVM installs, refreshes replacements and retries failed probes without running other agents', async () => {
  const dir = home()
  const bin = join(dir, '.nvm/versions/node/v24.1.0/bin')
  const pi = join(bin, 'pi')
  const marker = join(dir, 'unexpected')
  const rt = createRuntime({
    agentDir: dir,
    hostEnv: { HOME: dir, PATH: '/usr/bin:/bin', ELECTRON_RUN_AS_NODE: '1' },
  })
  const status = async () =>
    (await rt.drivers.list()).find((item) => item.id === 'pi')
  try {
    const original = await status()
    mkdirSync(bin, { recursive: true })
    for (const file of [
      join(dir, '.zshrc'),
      join(bin, 'claude'),
      join(bin, 'codex'),
    ])
      install(file, `#!/bin/sh\ntouch "${marker}"\n`)
    install(pi, '#!/usr/bin/env missing-fixture-runtime\n')
    expect(await status()).toMatchObject({
      available: false,
      reason: expect.stringContaining('interpreter'),
    })
    symlinkSync(Bun.which('node')!, join(bin, 'node'))
    const script = (model: string) => `#!/usr/bin/env node
if (process.env.ELECTRON_RUN_AS_NODE) process.exit(2)
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {type,id}=JSON.parse(line)
  const data=type==='get_available_models'?{models:[{provider:'fixture',id:'${model}'}]}:{levels:['off']}
  const error=require('node:fs').existsSync('denied')?'Authentication required: fixture-secret':undefined
  console.log(JSON.stringify({type:'response',id,command:type,success:!error,data,error}))
})`
    install(pi, script('a'))
    expect(await status()).toMatchObject({ available: true })
    expect((await rt.drivers.models('pi')).models[0]?.id).toBe('fixture/a')
    expect((await rt.drivers.models('pi')).source).toBe('cache')
    install(pi, script('b'))
    expect((await rt.drivers.models('pi')).models[0]?.id).toBe('fixture/b')
    writeFileSync(join(dir, 'denied'), '')
    install(join(bin, 'node'), `#!/bin/sh\nexec "${Bun.which('node')}" "$@"\n`)
    await expect(rt.drivers.models('pi')).rejects.toThrow(
      /^Authentication required\. Check pi credentials.*retry\.$/,
    )
    unlinkSync(join(dir, 'denied'))
    expect((await rt.drivers.models('pi')).source).toBe('live')
    unlinkSync(pi)
    expect(await status()).toEqual(original)
    expect(existsSync(marker)).toBe(false)
  } finally {
    await rt.dispose()
  }
}, 20_000)

test('removing pi preserves steering and the next turn resumes through the replacement with Project controls', async () => {
  const dir = home()
  const pi = join(dir, 'pi')
  const log = join(dir, 'turns.jsonl')
  const fixture = join(import.meta.dir, '../fixtures/driver-turns.mjs')
  const launcher = (file: string) => `#!/bin/sh
test -z "$ELECTRON_RUN_AS_NODE" || exit 1
exec "${process.execPath}" "${fixture}" pi "${file}" "$@"`
  install(pi, launcher(log))
  const rt = createRuntime({
    agentDir: dir,
    hostEnv: { HOME: dir, PATH: dir, ELECTRON_RUN_AS_NODE: '1' },
  })
  try {
    const project = await rt.projects.create({
      name: 'Local',
      cwd: dir,
      defaultDriver: 'pi',
    })
    const id = project.hubSessionId!
    const started = new Promise<void>((resolve) =>
      rt.events.subscribeDeltas((e) => {
        if (e.type === 'text_delta' && e.delta === '🌱') resolve()
      }),
    )
    await rt.prompt(id, { text: 'hold' })
    await started
    const native = (await rt.sessions.get(id))!.externalSessionId
    unlinkSync(pi)
    await rt.drivers.list()
    await rt.steer(id, 'adjust')
    await rt.waitForIdle(id)
    expect(readFileSync(log, 'utf8')).toContain('"type":"steer"')
    const replacement = join(dir, 'resumed.jsonl')
    install(pi, launcher(replacement))
    await rt.prompt(id, { text: 'bridge-silence' })
    await rt.waitForIdle(id)
    expect((await rt.sessions.get(id))!.externalSessionId).toBe(native)
    const rows = readFileSync(replacement, 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row))
    expect(rows[0].args).toContain('--session')
    expect(rows.find((row) => row.bridge)?.bridge.tools).toContain(
      'session_start',
    )
  } finally {
    await rt.dispose()
  }
}, 20_000)

test('only the official one-argument Node shim with an explicit Codex path migrates in memory', () => {
  const dir = home()
  const native = join(dir, 'native codex')
  const shim = join(dir, 'node_modules', '.bin', 'codex-acp')
  install(native, '#!/bin/sh\nexit 1\n')
  const env = { CODEX_PATH: native, CODEX_HOME: dir, ELECTRON_RUN_AS_NODE: '1' }
  const original = { command: join(dir, 'node'), args: [shim], env }
  const config = structuredClone(original)
  const discover = (codex: typeof original) =>
    discoverDrivers({ drivers: { codex } }, { HOME: dir, PATH: dir })
  const drivers = discover(config)
  const launch = drivers.launch('codex', false)
  expect(launch.command).toBe(native)
  expect(launch.args).toEqual([])
  expect(launch.env.CODEX_HOME).toBe(dir)
  expect(launch.env.CODEX_PATH).toBe(native)
  expect(launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  expect(config).toEqual(original)
  install(native, '#!/bin/sh\nexit 2\n')
  expect(drivers.launch('codex', false).identity).not.toBe(launch.identity)
  unlinkSync(native)
  expect(() => drivers.launch('codex', false)).toThrow('configured')
  for (const wrapper of [
    { ...original, args: [shim, '--custom'] },
    { ...original, args: [join(dir, 'custom', 'codex-acp')] },
    { ...original, command: 'bun' },
    { ...original, env: { ...env, CODEX_PATH: '' } },
    { ...original, env: { ...env, CODEX_PATH: shim } },
  ])
    expect(() => discover(wrapper).launch('codex', false)).toThrow(
      'native codex executable',
    )
})
