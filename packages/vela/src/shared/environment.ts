import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

type Checkout = { id: string; revision: string }
declare const __VELA_CHECKOUT__: Checkout | null

export type EntryEnvironment = {
  name: 'Vela' | 'Vela Dev' | 'Vela Test'
  agentDir: string
  root: string
  build?: string
}

// Set by executable entries only. Embedding the SDK does not change its caller's environment.
export let entryEnvironment: EntryEnvironment | undefined

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

// Vite embeds the same checkout identity as the source CLI, never the developer's path.
export function checkoutBuild(path: string, tree = 'src'): Checkout {
  const root = realpathSync(path)
  const hash = createHash('sha256')
  const core = join(root, 'packages/vela', tree)
  const files = readdirSync(core, { recursive: true, encoding: 'utf8' })
    .filter(
      (file) =>
        file.endsWith(tree === 'src' ? '.ts' : '.js') &&
        !file.endsWith('.d.ts'),
    )
    .sort()
  for (const file of files)
    hash.update(file).update(readFileSync(join(core, file)))
  for (const file of ['bun.lock', 'apps/desktop/vite.cli.config.mjs']) {
    hash.update(readFileSync(join(root, file)))
  }
  return { id: digest(root), revision: hash.digest('hex').slice(0, 16) }
}

// Only local dist builds have this stamp. Shipping dist alone cannot opt an
// installed executable into Dev, even when launched from a checkout.
export function builtCheckout(root: string) {
  const built = checkoutBuild(root, 'dist')
  const stamp = join(root, 'packages/vela/.cache/dev-build.json')
  if (existsSync(stamp)) {
    const { source, output } = JSON.parse(readFileSync(stamp, 'utf8'))
    if (built.revision === output) return { ...built, revision: source }
  }
  return built
}

function checkout() {
  if (typeof __VELA_CHECKOUT__ !== 'undefined') return __VELA_CHECKOUT__
  const module = fileURLToPath(import.meta.url)
  const root = resolve(dirname(module), '../../../..')
  if (
    module.startsWith(join(root, 'packages/vela') + sep) &&
    existsSync(join(root, 'packages/vela/src/cli/main.ts'))
  ) {
    if (module.endsWith('.ts')) return checkoutBuild(root)
    return builtCheckout(root)
  }
  return null
}

function inside(root: string, path: string) {
  return path === root || path.startsWith(root + sep)
}

// Resolve existing ancestors too. A dangling link is not a missing directory.
function physical(path: string): string {
  const full = resolve(path)
  if (lstatSync(full, { throwIfNoEntry: false })) return realpathSync(full)
  const parent = dirname(full)
  if (parent === full) throw Error(`Cannot resolve Vela directory: ${path}`)
  return join(physical(parent), basename(full))
}

// From HOME the project layer would otherwise load Prod as a trusted workspace.
export function isReleaseProject(cwd: string) {
  return Boolean(
    entryEnvironment &&
      entryEnvironment.name !== 'Vela' &&
      physical(join(cwd, '.vela')) === physical(join(homedir(), '.vela')),
  )
}

export function isolatedPath(root: string, value: string) {
  const path = physical(value)
  if (!inside(root, path) || inside(physical(join(homedir(), '.vela')), path))
    throw Error(
      `Path outside isolated Vela directory ${root}: ${value}. Clear inherited overrides.`,
    )
  return path
}

function temporary(path: string) {
  return process.platform === 'win32'
    ? /\\Temp\\/i.test(path)
    : /^\/(?:private\/)?(?:tmp|var\/(?:tmp|folders))\/./.test(path)
}

export function assertPrivateFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)))
    throw Error(
      `Refusing linked Vela state at ${path}. Use a private directory.`,
    )
}

// Publish the binding atomically so concurrent processes never observe a partially written marker.
export function recordEnvironment() {
  const entry = entryEnvironment
  if (
    !entry ||
    (entry.name === 'Vela' &&
      entry.agentDir === physical(join(homedir(), '.vela')))
  )
    return
  const marker = join(entry.agentDir, '.vela-environment')
  assertPrivateFile(marker)
  if (existsSync(marker)) {
    if (readFileSync(marker, 'utf8') !== entry.name)
      throw Error('Vela environment changed during launch. Check VELA_DIR.')
    return
  }
  const staging = join(
    entry.agentDir,
    `.vela-environment.${process.pid}.${randomUUID()}.tmp`,
  )
  try {
    writeFileSync(staging, entry.name, { mode: 0o600, flag: 'wx' })
    renameSync(staging, marker)
  } finally {
    try {
      unlinkSync(staging)
    } catch {}
  }
  if (readFileSync(marker, 'utf8') !== entry.name)
    throw Error('Vela environment changed during launch. Check VELA_DIR.')
}

export function selectEnvironment(
  env: NodeJS.ProcessEnv,
  override?: string,
): EntryEnvironment {
  const home = physical(homedir())
  const prod = join(home, '.vela')
  const dev = join(home, '.vela-dev')
  const source = checkout()
  const test = env.VELA_TEST_ROOT && physical(env.VELA_TEST_ROOT)
  const requested = override ?? env.VELA_DIR
  const explicit =
    requested && physical(requested.replace(/^~(?=[/\\]|$)/, () => home))
  const devRoot = source && join(dev, source.id)
  const agentDir =
    explicit ||
    (test ? physical(join(test, 'data')) : (devRoot ?? physical(prod)))
  const marker = join(agentDir, '.vela-environment')
  assertPrivateFile(marker)
  const owner = existsSync(marker) ? readFileSync(marker, 'utf8') : undefined
  if (!test && !source) {
    if (inside(dev, agentDir) || (owner && owner !== 'Vela'))
      throw Error(
        `Reserved Vela development or test directory: ${agentDir}. Clear VELA_DIR.`,
      )
    entryEnvironment = { name: 'Vela', agentDir, root: agentDir }
    return entryEnvironment
  }
  if (
    test &&
    (!temporary(test) || !inside(test, home) || !lstatSync(test).isDirectory())
  )
    throw Error(
      'VELA_TEST_ROOT must contain a disposable HOME in a temporary directory.',
    )
  const root = test || devRoot!
  const name = test ? 'Vela Test' : 'Vela Dev'
  if (
    (name === 'Vela Dev' && (agentDir !== root || physical(root) !== root)) ||
    !inside(root, agentDir) ||
    (test && inside(dev, agentDir)) ||
    (owner && owner !== name) ||
    inside(physical(prod), agentDir) ||
    (override && env.VELA_DIR && physical(env.VELA_DIR) !== agentDir)
  )
    throw Error(
      `${name} cannot use ${agentDir}. Clear VELA_DIR and --agent-dir and use ${root}.`,
    )
  for (const file of [
    'auth.json.lock',
    'debug.log',
    'extensions',
    'memory',
    'projects',
    'channels',
    'vela.db-journal',
    'vela.db',
    'vela.db-shm',
    'vela.db-wal',
    'config.json',
    'auth.json',
    'lark.pid',
    'daemon.pid',
    'daemon.owner',
    'daemon.log',
    'daemon.lock',
    'vela-ipc.sock',
    'vela.sock',
    '.local',
  ])
    assertPrivateFile(join(agentDir, file))
  for (const key of [
    'VELA_DESKTOP_PREFERENCES_PATH',
    'VELA_DESKTOP_VERIFY_FIXTURES_FILE',
    'VELA_DESKTOP_LARK_DIR',
    'VELA_DESKTOP_HOME',
  ]) {
    const value = env[key]?.trim()
    if (value) {
      env[key] = isolatedPath(root, value)
      assertPrivateFile(env[key])
    }
  }
  if (test) {
    for (const key of [
      'OPENAI_API_KEY',
      'OPENAI_API_BASE_URL',
      'OPENAI_API_MODEL_NAME',
      'ANTHROPIC_API_KEY',
      'OPENROUTER_API_KEY',
      'DEEPSEEK_API_KEY',
    ])
      delete env[key]
  }
  if (!test || env.VELA_DESKTOP_LARK !== 'fake') {
    for (const key of ['LARK_APP_ID', 'LARK_APP_SECRET', 'LARK_OWNERS'])
      delete env[key]
  }
  delete env.VELA_UPDATE_TOKEN
  env.VELA_DIR = agentDir
  let build = source?.revision
  if (typeof __VELA_CHECKOUT__ !== 'undefined') {
    const dir = dirname(fileURLToPath(import.meta.url)).replace(
      /app\.asar(?=[\\/])/,
      'app.asar.unpacked',
    )
    build = `${build ?? 'release'}/${digest(readFileSync(join(dir, 'cli.mjs')))}`
  }
  entryEnvironment = { name, agentDir, root, build }
  return entryEnvironment
}
