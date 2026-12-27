/**
 * Argument parsers for nested resource subcommands (`memory`, `library`, `message`).
 */

import {
  assertNonEmpty,
  assertValidSlug,
  commonBase,
  isHelpFlag,
  parseBoundedInt,
  parseEnum,
  rejectExtraPositionals,
  rejectInlineValue,
  scanArgs,
  takeValue,
} from './args-scan.ts'
import { getProjectSubcommandHelp } from './help.ts'
import {
  LIBRARY_MAX_READ_CHUNK_BYTES,
  LIBRARY_MIN_READ_CHUNK_BYTES,
  PROJECT_LIBRARY_SORT_DIRS,
  PROJECT_LIBRARY_SORTS,
  PROJECT_LIBRARY_TYPES,
  PROJECT_MEMORY_LAYERS,
  PROJECT_MEMORY_TYPES,
  type ProjectCommand,
  type ProjectLibraryCommand,
  type ProjectLibrarySortDir,
  type ProjectLibrarySortField,
  type ProjectLibraryTypeFilter,
  type ProjectMemoryCommand,
  type ProjectMemoryLayer,
  type ProjectMemoryType,
  type ProjectMessageCommand,
} from './types.ts'

export interface ParsedResourceArgs {
  help?: string
  agentDir?: string
  command?: ProjectCommand
}

export function parseMemoryArgs(tokens: readonly string[]): ParsedResourceArgs {
  const action = tokens[0]
  if (!action) {
    throw new Error(
      'Missing memory sub-action: expected list, read, search, save, add, delete, or lint',
    )
  }
  if (isHelpFlag(action)) {
    return { help: getProjectSubcommandHelp('memory') }
  }
  const rest = tokens.slice(1)
  let layer: ProjectMemoryLayer | undefined
  let includeAccount: boolean | undefined
  let touchReadAt = false
  let topK: number | undefined
  let name: string | undefined
  let type: ProjectMemoryType | undefined
  let content: string | undefined
  let file: string | undefined
  let description: string | undefined
  let filename: string | undefined
  let sourceThreadId: string | undefined
  const sources: string[] = []

  const allowAccountToggle =
    action === 'list' || action === 'search' || action === 'lint'

  const state = scanArgs(rest, `project memory ${action}`, (flag, s) => {
    if (flag === '--layer') {
      layer = parseEnum(flag, takeValue(s, flag), PROJECT_MEMORY_LAYERS)
      return true
    }
    if (allowAccountToggle && flag === '--include-account') {
      rejectInlineValue(s, flag)
      includeAccount = true
      return true
    }
    if (allowAccountToggle && flag === '--no-account') {
      rejectInlineValue(s, flag)
      includeAccount = false
      return true
    }
    if (action === 'read' && flag === '--touch') {
      rejectInlineValue(s, flag)
      touchReadAt = true
      return true
    }
    if (action === 'search' && (flag === '--top-k' || flag === '--limit')) {
      topK = parseBoundedInt(flag, takeValue(s, flag), 1, 50)
      return true
    }
    if ((action === 'save' || action === 'add') && flag === '--name') {
      name = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if ((action === 'save' || action === 'add') && flag === '--description') {
      description = takeValue(s, flag)
      return true
    }
    if ((action === 'save' || action === 'add') && flag === '--type') {
      type = parseEnum(flag, takeValue(s, flag), PROJECT_MEMORY_TYPES)
      return true
    }
    if (
      (action === 'save' || action === 'add') &&
      (flag === '--source-thread' || flag === '--thread')
    ) {
      sourceThreadId = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (action === 'save' && flag === '--content') {
      content = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (action === 'save' && flag === '--file') {
      file = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (action === 'save' && flag === '--filename') {
      filename = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (action === 'save' && flag === '--source') {
      sources.push(assertNonEmpty(takeValue(s, flag), flag))
      return true
    }
    return false
  })

  if (state.common.help) return { help: getProjectSubcommandHelp('memory') }
  const base = commonBase(state.common)
  let command: ProjectMemoryCommand

  switch (action) {
    case 'list':
      rejectExtraPositionals(state.positionals, 0, 'memory list')
      command = {
        subcommand: 'memory',
        action: 'list',
        ...base,
        ...(layer ? { layer } : {}),
        ...(includeAccount !== undefined ? { includeAccount } : {}),
      }
      break
    case 'read': {
      rejectExtraPositionals(state.positionals, 1, 'memory read')
      const targetFile = state.positionals[0]?.trim()
      if (!targetFile) {
        throw new Error('vela project memory read requires <file>')
      }
      command = {
        subcommand: 'memory',
        action: 'read',
        ...base,
        filename: targetFile,
        ...(layer ? { layer } : {}),
        ...(touchReadAt ? { touchReadAt: true } : {}),
      }
      break
    }
    case 'search': {
      const query = state.positionals.join(' ').trim()
      if (!query) throw new Error('vela project memory search requires <query>')
      command = {
        subcommand: 'memory',
        action: 'search',
        ...base,
        query,
        ...(topK !== undefined ? { topK } : {}),
        ...(layer ? { layer } : {}),
        ...(includeAccount !== undefined ? { includeAccount } : {}),
      }
      break
    }
    case 'save': {
      rejectExtraPositionals(state.positionals, 0, 'memory save')
      if (!name) {
        throw new Error('vela project memory save requires --name <name>')
      }
      if (content !== undefined && file !== undefined) {
        throw new Error('Use only one of --content and --file with memory save')
      }
      command = {
        subcommand: 'memory',
        action: 'save',
        ...base,
        name,
        ...(type ? { type } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(file !== undefined ? { file } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(filename !== undefined ? { filename } : {}),
        ...(sourceThreadId !== undefined ? { sourceThreadId } : {}),
        ...(sources.length > 0 ? { sources } : {}),
        ...(layer ? { layer } : {}),
      }
      break
    }
    case 'add': {
      const note = state.positionals.join(' ').trim()
      command = {
        subcommand: 'memory',
        action: 'add',
        ...base,
        ...(note ? { text: note } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(type ? { type } : {}),
        ...(sourceThreadId !== undefined ? { sourceThreadId } : {}),
        ...(layer ? { layer } : {}),
      }
      break
    }
    case 'delete': {
      rejectExtraPositionals(state.positionals, 1, 'memory delete')
      const targetFile = state.positionals[0]?.trim()
      if (!targetFile) {
        throw new Error('vela project memory delete requires <file>')
      }
      command = {
        subcommand: 'memory',
        action: 'delete',
        ...base,
        filename: targetFile,
        ...(layer ? { layer } : {}),
      }
      break
    }
    case 'lint':
      rejectExtraPositionals(state.positionals, 0, 'memory lint')
      command = {
        subcommand: 'memory',
        action: 'lint',
        ...base,
        ...(layer ? { layer } : {}),
        ...(includeAccount !== undefined ? { includeAccount } : {}),
      }
      break
    default:
      throw new Error(
        `Unknown memory sub-action "${action}": expected list, read, search, save, add, delete, or lint`,
      )
  }
  return { agentDir: state.common.agentDir, command }
}

export function parseLibraryArgs(
  tokens: readonly string[],
): ParsedResourceArgs {
  const action = tokens[0]
  if (!action) {
    throw new Error(
      'Missing library sub-action: expected list, read, or register-artifact',
    )
  }
  if (isHelpFlag(action)) {
    return { help: getProjectSubcommandHelp('library') }
  }
  const rest = tokens.slice(1)
  let type: ProjectLibraryTypeFilter | undefined
  let sortBy: ProjectLibrarySortField | undefined
  let sortDir: ProjectLibrarySortDir | undefined
  let includeLinkedContents: boolean | undefined
  let maxDepth: number | undefined
  let offset: number | undefined
  let maxBytes: number | undefined
  let linkedFolderId: string | undefined
  let title: string | undefined
  let description: string | undefined
  let sourceThreadTitle: string | undefined
  let content: string | undefined
  let file: string | undefined
  let sourcePath: string | undefined
  let relativePathOverride: string | undefined
  let base64 = false
  let sourceThreadId: string | undefined
  let overwrite: boolean | undefined

  const state = scanArgs(rest, `project library ${action}`, (flag, s) => {
    if (action === 'list') {
      if (flag === '--type') {
        type = parseEnum(flag, takeValue(s, flag), PROJECT_LIBRARY_TYPES)
        return true
      }
      if (flag === '--sort' || flag === '--sort-by') {
        const raw = takeValue(s, flag)
        const normalized = raw === 'modified' ? 'modifiedAt' : raw
        sortBy = parseEnum(flag, normalized, PROJECT_LIBRARY_SORTS)
        return true
      }
      if (flag === '--dir' || flag === '--sort-dir') {
        sortDir = parseEnum(flag, takeValue(s, flag), PROJECT_LIBRARY_SORT_DIRS)
        return true
      }
      if (flag === '--max-depth') {
        maxDepth = parseBoundedInt(flag, takeValue(s, flag), 1, 32)
        return true
      }
      if (flag === '--no-linked-contents') {
        rejectInlineValue(s, flag)
        includeLinkedContents = false
        return true
      }
      return false
    }
    if (action === 'read') {
      if (flag === '--offset') {
        offset = parseBoundedInt(
          flag,
          takeValue(s, flag),
          0,
          Number.MAX_SAFE_INTEGER,
        )
        return true
      }
      if (flag === '--max-bytes') {
        maxBytes = parseBoundedInt(
          flag,
          takeValue(s, flag),
          LIBRARY_MIN_READ_CHUNK_BYTES,
          LIBRARY_MAX_READ_CHUNK_BYTES,
        )
        return true
      }
      if (flag === '--linked-folder') {
        linkedFolderId = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      return false
    }
    if (action === 'register-artifact') {
      if (flag === '--title') {
        title = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      if (flag === '--description') {
        description = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      if (flag === '--thread-title') {
        sourceThreadTitle = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      if (flag === '--content') {
        content = takeValue(s, flag)
        return true
      }
      if (flag === '--file') {
        file = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      if (flag === '--source-path') {
        sourcePath = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      if (flag === '--as') {
        relativePathOverride = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      if (flag === '--base64') {
        rejectInlineValue(s, flag)
        base64 = true
        return true
      }
      if (flag === '--thread' || flag === '--source-thread') {
        sourceThreadId = assertNonEmpty(takeValue(s, flag), flag)
        return true
      }
      if (flag === '--no-overwrite') {
        rejectInlineValue(s, flag)
        overwrite = false
        return true
      }
      return false
    }
    return false
  })

  if (state.common.help) return { help: getProjectSubcommandHelp('library') }
  const base = commonBase(state.common)
  let command: ProjectLibraryCommand

  switch (action) {
    case 'list':
      rejectExtraPositionals(state.positionals, 0, 'library list')
      command = {
        subcommand: 'library',
        action: 'list',
        ...base,
        ...(type ? { type } : {}),
        ...(sortBy ? { sortBy } : {}),
        ...(sortDir ? { sortDir } : {}),
        ...(includeLinkedContents !== undefined
          ? { includeLinkedContents }
          : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
      }
      break
    case 'read': {
      rejectExtraPositionals(state.positionals, 1, 'library read')
      const targetPath = state.positionals[0]?.trim()
      if (!targetPath) {
        throw new Error('vela project library read requires <path>')
      }
      command = {
        subcommand: 'library',
        action: 'read',
        ...base,
        targetPath,
        ...(offset !== undefined ? { offset } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(linkedFolderId !== undefined ? { linkedFolderId } : {}),
      }
      break
    }
    case 'register-artifact': {
      rejectExtraPositionals(state.positionals, 1, 'library register-artifact')
      const targetPath = state.positionals[0]?.trim()
      if (!targetPath) {
        throw new Error(
          'vela project library register-artifact requires <path>',
        )
      }
      const sourceCount = [content, file, sourcePath].filter(
        (v) => v !== undefined,
      ).length
      if (sourceCount > 1) {
        throw new Error(
          'Use at most one of --content, --file, or --source-path with register-artifact',
        )
      }
      command = {
        subcommand: 'library',
        action: 'register-artifact',
        ...base,
        targetPath,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(sourceThreadTitle !== undefined ? { sourceThreadTitle } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(file !== undefined ? { file } : {}),
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        ...(relativePathOverride !== undefined ? { relativePathOverride } : {}),
        ...(base64 ? { base64: true } : {}),
        ...(sourceThreadId !== undefined ? { sourceThreadId } : {}),
        ...(overwrite !== undefined ? { overwrite } : {}),
      }
      break
    }
    default:
      throw new Error(
        `Unknown library sub-action "${action}": expected list, read, or register-artifact`,
      )
  }
  return { agentDir: state.common.agentDir, command }
}

export function parseMessageArgs(
  tokens: readonly string[],
): ParsedResourceArgs {
  const action = tokens[0]
  if (!action) {
    throw new Error(
      'Missing message sub-action: expected notify, ask, reply, pending, or grants',
    )
  }
  if (isHelpFlag(action)) {
    return { help: getProjectSubcommandHelp('message') }
  }
  const rest = tokens.slice(1)
  let timeoutMs: number | undefined
  let correlationId: string | undefined
  let hop: number | undefined

  const state = scanArgs(rest, `project message ${action}`, (flag, s) => {
    if (action === 'ask' && flag === '--timeout') {
      timeoutMs = parseBoundedInt(flag, takeValue(s, flag), 50, 600_000)
      return true
    }
    if (
      (action === 'notify' || action === 'ask' || action === 'reply') &&
      flag === '--correlation-id'
    ) {
      correlationId = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if ((action === 'notify' || action === 'ask') && flag === '--hop') {
      hop = parseBoundedInt(flag, takeValue(s, flag), 1, 32)
      return true
    }
    return false
  })

  if (state.common.help) return { help: getProjectSubcommandHelp('message') }
  const base = commonBase(state.common)
  let command: ProjectMessageCommand

  switch (action) {
    case 'notify': {
      const targetRaw = state.positionals[0]?.trim()
      if (!targetRaw) {
        throw new Error(
          'vela project message notify requires <targetSlug> <message>',
        )
      }
      const targetSlug = assertValidSlug(targetRaw, 'target project')
      const body = state.positionals.slice(1).join(' ').trim()
      command = {
        subcommand: 'message',
        action: 'notify',
        ...base,
        targetSlug,
        ...(body ? { body } : {}),
        ...(correlationId ? { correlationId } : {}),
        ...(hop !== undefined ? { hop } : {}),
      }
      break
    }
    case 'ask': {
      const targetRaw = state.positionals[0]?.trim()
      if (!targetRaw) {
        throw new Error(
          'vela project message ask requires <targetSlug> <message>',
        )
      }
      const targetSlug = assertValidSlug(targetRaw, 'target project')
      const body = state.positionals.slice(1).join(' ').trim()
      command = {
        subcommand: 'message',
        action: 'ask',
        ...base,
        targetSlug,
        ...(body ? { body } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(correlationId ? { correlationId } : {}),
        ...(hop !== undefined ? { hop } : {}),
      }
      break
    }
    case 'reply': {
      const corrId = correlationId ?? state.positionals[0]?.trim()
      if (!corrId) {
        throw new Error(
          'vela project message reply requires <correlationId> <message> (or --correlation-id <id> <message>)',
        )
      }
      const bodyTokens =
        correlationId !== undefined
          ? state.positionals
          : state.positionals.slice(1)
      const body = bodyTokens.join(' ').trim()
      command = {
        subcommand: 'message',
        action: 'reply',
        ...base,
        correlationId: corrId,
        ...(body ? { body } : {}),
      }
      break
    }
    case 'pending':
      rejectExtraPositionals(state.positionals, 0, 'message pending')
      command = { subcommand: 'message', action: 'pending', ...base }
      break
    case 'grants':
      rejectExtraPositionals(state.positionals, 0, 'message grants')
      command = { subcommand: 'message', action: 'grants', ...base }
      break
    default:
      throw new Error(
        `Unknown message sub-action "${action}": expected notify, ask, reply, pending, or grants`,
      )
  }
  return { agentDir: state.common.agentDir, command }
}
