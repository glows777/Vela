import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectSessionIdFor } from '../../src/main/projects/session-bundle.ts'

function readTokenFromMcpJsonFile(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      token?: string
      mcpServers?: {
        vela_project?: { headers?: { Authorization?: string } }
      }
    }
    if (typeof parsed.token === 'string' && parsed.token.trim()) {
      return parsed.token.trim()
    }
    const auth = parsed.mcpServers?.vela_project?.headers?.Authorization?.trim()
    if (auth?.startsWith('Bearer ')) {
      return auth.slice('Bearer '.length).trim()
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Extracts the live minted `vpt_*` token for a launched or woken Project session:
 * - Codex / remote SSH / legacy launches expose `env.VELA_PROJECT_TOKEN`.
 * - Projects v3 local non-Codex launches (`claude`, `agy`, `pi`, `vela`) keep
 *   the token strictly inside the `0700` session bundle (`mcp-config.json` / `mcp_config.json`).
 */
export function readProjectSessionToken(input: {
  env?: Record<string, string | undefined>
  argv?: readonly string[]
  agentDir?: string
  sessionBundle?: {
    claudeMcpConfigFile?: string
    mcpConfigFile?: string
    agyPluginDir?: string
  }
}): string | undefined {
  const fromEnv = input.env?.VELA_PROJECT_TOKEN?.trim()
  if (fromEnv) return fromEnv

  if (input.sessionBundle?.claudeMcpConfigFile) {
    const tok = readTokenFromMcpJsonFile(
      input.sessionBundle.claudeMcpConfigFile,
    )
    if (tok) return tok
  }
  if (input.sessionBundle?.mcpConfigFile) {
    const tok = readTokenFromMcpJsonFile(input.sessionBundle.mcpConfigFile)
    if (tok) return tok
  }
  if (input.sessionBundle?.agyPluginDir) {
    const tok = readTokenFromMcpJsonFile(
      join(input.sessionBundle.agyPluginDir, 'mcp_config.json'),
    )
    if (tok) return tok
  }

  if (input.argv) {
    const idx = input.argv.indexOf('--mcp-config')
    if (idx >= 0 && input.argv[idx + 1]) {
      const tok = readTokenFromMcpJsonFile(input.argv[idx + 1]!)
      if (tok) return tok
    }
  }

  const slug = input.env?.VELA_PROJECT_SLUG?.trim()
  const threadId = input.env?.VELA_THREAD_ID?.trim()
  if (input.agentDir && slug && threadId) {
    const dir = join(
      input.agentDir,
      'projects-sessions',
      projectSessionIdFor(slug, threadId),
    )
    return (
      readTokenFromMcpJsonFile(join(dir, 'claude-mcp.json')) ??
      readTokenFromMcpJsonFile(join(dir, 'mcp-config.json')) ??
      readTokenFromMcpJsonFile(
        join(dir, '.agents', 'plugins', 'vela-project', 'mcp_config.json'),
      )
    )
  }

  return undefined
}
