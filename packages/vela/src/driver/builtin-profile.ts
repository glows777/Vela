import type { SessionRecord } from '../runtime/domain.ts'
import { parseBuiltinExtensionEntry } from './config/extension-discovery.ts'

const sessionGroups = [
  'background',
  'todo',
  'memory',
  'web',
  'automation',
  'collaboration',
]

export const BUILTIN_NATIVE_EXTENSIONS = new Set([
  'search',
  ...sessionGroups,
  'mcp',
  'lark',
])

/** Unset groups stay selectable by tool name. Explicitly disabled groups are not loaded. */
export function resolveBuiltinProfile(options: {
  projectId: string | null
  hasChannelBinding: boolean
  kind: SessionRecord['kind']
  host: ReadonlyMap<string, boolean>
  projectExtensions: readonly string[]
  extraExtensions: readonly string[]
  noExtensions: boolean
}) {
  const groups = new Map<string, boolean>()
  if (options.noExtensions) {
    // Keep former core search and runtime controls available to explicit --tools lists.
    for (const name of BUILTIN_NATIVE_EXTENSIONS) {
      if (
        name !== 'search' &&
        name !== 'automation' &&
        name !== 'collaboration'
      )
        groups.set(name, false)
    }
  } else {
    if (options.projectId || options.hasChannelBinding) {
      for (const name of sessionGroups) groups.set(name, true)
    }
    for (const [name, enabled] of options.host) groups.set(name, enabled)
  }
  for (const raw of [
    ...(options.noExtensions ? [] : options.projectExtensions),
    ...options.extraExtensions,
  ]) {
    const entry = parseBuiltinExtensionEntry(raw)
    if (entry) groups.set(entry.name, !entry.disabled)
  }
  const hub = Boolean(options.projectId) && options.kind === 'hub'
  const collaboration = new Set(['send_file'])
  if (!hub) collaboration.add('wait_for_input')
  if (hub || options.hasChannelBinding) collaboration.add('skip_reply')
  if (options.projectId) {
    collaboration.add('session_list').add('session_read').add('session_message')
    if (hub) collaboration.add('session_start').add('session_forward')
  }
  return { groups, collaboration, hub }
}
