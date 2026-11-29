import { readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function fileMtimeToken(path: string): string {
  try {
    const st = statSync(path)
    return `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return '-'
  }
}

function dirEntriesToken(
  dirPath: string,
  nestedFile?: string,
  extFilter?: string,
): string {
  let dirStat: ReturnType<typeof statSync>
  try {
    dirStat = statSync(dirPath)
    if (!dirStat.isDirectory()) return '-'
  } catch {
    return '-'
  }
  const parts: string[] = [`d:${Math.trunc(dirStat.mtimeMs)}`]
  try {
    const names = readdirSync(dirPath).sort()
    for (const name of names) {
      if (name.startsWith('.')) continue
      const full = join(dirPath, name)
      if (nestedFile) {
        parts.push(`${name}=${fileMtimeToken(join(full, nestedFile))}`)
      } else if (!extFilter || name.endsWith(extFilter)) {
        parts.push(`${name}=${fileMtimeToken(full)}`)
      }
    }
  } catch {}
  return parts.join(',')
}

/**
 * Computes a lightweight stat fingerprint over local workspace & owner resource files
 * (`AGENTS.md`, `CLAUDE.md`, `SYSTEM.md`, `APPEND_SYSTEM.md`, `.vela/config.json`, skills, and prompt templates)
 * so resident daemon turns immediately reflect on-disk edits without invalidating unchanged prompt caches.
 */
export function computeLocalResourceSignature(
  agentDir: string,
  cwd: string,
): string {
  const resolvedAgentDir = resolve(agentDir)
  const resolvedCwd = resolve(cwd)
  const tokens: string[] = [
    `ag:${fileMtimeToken(join(resolvedAgentDir, 'AGENTS.md'))}`,
    `ac:${fileMtimeToken(join(resolvedAgentDir, 'CLAUDE.md'))}`,
    `as:${fileMtimeToken(join(resolvedAgentDir, 'SYSTEM.md'))}`,
    `aa:${fileMtimeToken(join(resolvedAgentDir, 'APPEND_SYSTEM.md'))}`,
    `ap:${dirEntriesToken(join(resolvedAgentDir, 'prompts'), undefined, '.md')}`,
    `ak:${dirEntriesToken(join(resolvedAgentDir, 'skills'), 'SKILL.md')}`,
  ]

  let cur = resolvedCwd
  for (let depth = 0; depth < 32; depth++) {
    tokens.push(
      `ca:${cur}:${fileMtimeToken(join(cur, 'AGENTS.md'))}:${fileMtimeToken(join(cur, 'CLAUDE.md'))}:${fileMtimeToken(join(cur, '.vela', 'AGENTS.md'))}:${fileMtimeToken(join(cur, '.vela', 'CLAUDE.md'))}`,
    )
    if (fileMtimeToken(join(cur, '.git')) !== '-') break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  tokens.push(
    `pc:${fileMtimeToken(join(resolvedCwd, '.vela', 'config.json'))}`,
    `ps:${fileMtimeToken(join(resolvedCwd, '.vela', 'SYSTEM.md'))}`,
    `pa:${fileMtimeToken(join(resolvedCwd, '.vela', 'APPEND_SYSTEM.md'))}`,
    `pp:${dirEntriesToken(join(resolvedCwd, '.vela', 'prompts'), undefined, '.md')}`,
    `pk1:${dirEntriesToken(join(resolvedCwd, '.vela', 'skills'), 'SKILL.md')}`,
    `pk2:${dirEntriesToken(join(resolvedCwd, '.skills'), 'SKILL.md')}`,
    `pk3:${dirEntriesToken(join(resolvedCwd, '.agents', 'skills'), 'SKILL.md')}`,
  )
  return tokens.join('|')
}
