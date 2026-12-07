import type { OwnerEnvironmentInput } from '../../shared/bridge.ts'

export type EnvEditorDraft = {
  editingExisting: boolean
  name: string
  image: string
  network: 'on' | 'off' | 'restricted'
  allowText: string
  envText: string
  skills: string[]
  mcp: string[]
  prompts: string[]
}

function parseEnvLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) {
      throw new Error(`Env passthrough must use KEY=VALUE format: "${trimmed}"`)
    }
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1)
    if (!key) throw new Error(`Missing env variable name in "${trimmed}"`)
    out[key] = value
  }
  return out
}

export function buildEnvironmentDefinition(
  draft: EnvEditorDraft,
): OwnerEnvironmentInput {
  const allow =
    draft.network === 'restricted'
      ? draft.allowText
          .split(/[\s,]+/)
          .map((item) => item.trim())
          .filter(Boolean)
      : []
  const env = parseEnvLines(draft.envText)
  return {
    type: 'docker',
    image: draft.image.trim(),
    network: draft.network,
    ...(allow.length > 0 ? { allow } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(draft.skills.length > 0 ? { skills: draft.skills } : {}),
    ...(draft.mcp.length > 0 ? { mcp: draft.mcp } : {}),
    ...(draft.prompts.length > 0 ? { prompts: draft.prompts } : {}),
  }
}
