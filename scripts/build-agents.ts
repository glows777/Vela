import { readFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, join } from 'node:path'

/** Bundle history operations only. The host supplies the installed Claude CLI. */
export async function buildAgents(outdir: string) {
  const sdk = dirname(
    createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'),
  )
  const pkg = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'))
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'claude-history.ts')],
    outdir,
    naming: 'claude-history.mjs',
    target: 'node',
    format: 'esm',
    metafile: true,
    banner: 'delete process.env.ELECTRON_RUN_AS_NODE;',
  })
  if (!built.success)
    throw new AggregateError(
      built.logs,
      'Failed to build Claude history helper',
    )
  const imports = Object.values(built.metafile!.outputs).flatMap(
    (o) => o.imports,
  )
  if (built.outputs.length !== 1 || imports.some((i) => !isBuiltin(i.path)))
    throw Error('Claude history must bundle to one standalone Node module')
  await Bun.write(
    join(outdir, 'NOTICE.txt'),
    [
      `${pkg.name}@${pkg.version}`,
      readFileSync(join(sdk, 'LICENSE.md'), 'utf8'),
    ].join('\n'),
  )
}
