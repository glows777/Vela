import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Desktop emits real files beside daemon.mjs. Never let Vite inline pi's --extension. */
export function agentAsset(
  file: 'runtime-control.mjs' | 'claude-agent-acp.mjs' | 'codex-acp.mjs',
) {
  const dir = dirname(fileURLToPath(import.meta.url))
  if (import.meta.url.endsWith('/daemon.mjs')) return join(dir, 'agents', file)
  if (file === 'runtime-control.mjs') return resolve(dir, '../../../pi', file)
  return resolve(dir, '../../../dist/agents', file)
}
