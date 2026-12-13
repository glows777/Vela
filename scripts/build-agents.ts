import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const historySdk = dirname(require.resolve('@anthropic-ai/claude-agent-sdk'))
const adapters = [
  require.resolve('@agentclientprotocol/claude-agent-acp/package.json'),
]

function notices() {
  const sections = new Map<string, string>()
  function visit(path: string) {
    const pkg = JSON.parse(readFileSync(path, 'utf8'))
    const id = `${pkg.name}@${pkg.version}`
    if (sections.has(id)) return
    const dir = dirname(path)
    const files = readdirSync(dir).filter((name) =>
      /^(license|(?:thirdparty)?notices?)(\..*)?$/i.test(name),
    )
    if (!files.length) throw Error(`Missing license for ${id}`)
    sections.set(
      id,
      [id, ...files.map((file) => readFileSync(join(dir, file), 'utf8'))].join(
        '\n',
      ),
    )
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const child = createRequire(path)
        .resolve.paths(name)
        ?.map((base) => join(base, name, 'package.json'))
        .find(existsSync)
      if (!child) throw Error(`Missing build dependency ${name} of ${id}`)
      visit(realpathSync(child))
    }
  }
  visit(join(historySdk, 'package.json'))
  for (const manifest of adapters) visit(manifest)
  return [...sections.values()].join('\n\n')
}

/** Ship only standalone Node entry points. Vela supplies the native CLI paths. */
export async function buildAgents(outdir: string) {
  const entries = adapters.map((manifest) => {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    const [name, entry] = Object.entries<string>(pkg.bin)[0]!
    return { name, entrypoint: join(dirname(manifest), entry) }
  })
  entries.push({
    name: 'claude-history',
    entrypoint: join(
      import.meta.dir,
      '../packages/vela/src/driver/external/claude/history.mjs',
    ),
  })
  for (const { name, entrypoint } of entries) {
    const built = await Bun.build({
      entrypoints: [entrypoint],
      outdir,
      naming: `${name}.mjs`,
      target: 'node',
      format: 'esm',
      // Desktop uses Electron's Node mode for this process only.
      banner: 'delete process.env.ELECTRON_RUN_AS_NODE;',
      metafile: true,
    })
    if (!built.success)
      throw new AggregateError(built.logs, `Failed to build ${name}`)
    const imports = Object.values(built.metafile!.outputs).flatMap(
      (o) => o.imports,
    )
    if (built.outputs.length !== 1 || imports.some((i) => !isBuiltin(i.path)))
      throw Error(`${name} must bundle to one standalone Node module`)
  }
  await Bun.write(join(outdir, 'NOTICE.txt'), notices())
}
