import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Both unpacked Desktop entry points can run the daemon. Keep pi's --extension a real file. */
export function agentAsset(file: 'runtime-control.mjs' | 'claude-history.mjs') {
  const module = fileURLToPath(import.meta.url)
  const dir = dirname(module)
  if (['daemon.mjs', 'cli.mjs'].includes(basename(module)))
    return join(dir, 'agents', file)
  if (file === 'runtime-control.mjs') return resolve(dir, '../../../pi', file)
  if (module.endsWith('.ts'))
    return resolve(dir, '../../../../../scripts/claude-history.ts')
  return resolve(dir, '../../agents', file)
}
