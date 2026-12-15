import { existsSync } from 'node:fs'
import type { DocsPaths } from '../../shared/docs-paths.ts'
import { type ContextFile, renderContextFiles } from './context-files.ts'
import type { PromptContext, SectionRender } from './system-prompt.ts'

export * from './system-prompt.ts'
export type { DocsPaths }

export interface PromptModelInfo {
  id: string
  name?: string
  provider: string
}

// Discovery appends tool schemas to requests. Its snippets and guidelines arrive in the
// tool_search result, so loading a tool does not rewrite the system prompt.
function promptTools(ctx: PromptContext) {
  return (ctx.activeTools ?? []).filter(
    (tool) =>
      tool.exposure !== 'deferred' &&
      (tool.name !== 'tool_search' || ctx.deferredToolSummary),
  )
}

function defaultPreamble(ctx: PromptContext): string {
  const names = new Set(promptTools(ctx).map((tool) => tool.name))
  const capabilities: string[] = []
  if (names.has('read')) capabilities.push('inspect files')
  else if (names.has('grep')) capabilities.push('search file contents')
  else if (names.has('find') || names.has('ls'))
    capabilities.push('locate files')
  if (names.has('bash')) capabilities.push('run shell commands')
  if (names.has('edit') || names.has('write')) capabilities.push('modify files')
  if (!capabilities.length) return 'You are Vela, an AI assistant.'
  return `You are Vela, an AI assistant for code and project work. You can ${new Intl.ListFormat('en').format(capabilities)}.`
}

/**
 * The untagged first section: the default intro, or the prompt that replaces it (SYSTEM.md,
 * `--system-prompt`, the SDK's `systemPrompt`, or a before_agent_start handler).
 */
export function preamble(systemPrompt?: string): SectionRender {
  return (ctx) =>
    ctx.systemPromptOverride ?? systemPrompt ?? defaultPreamble(ctx)
}

/** `<tools>`: one line per active tool that has a `promptSnippet`, like pi. */
export function toolList(): SectionRender {
  return (ctx) => {
    const lines = promptTools(ctx)
      .filter((tool) => tool.promptSnippet)
      .map((tool) => `- ${tool.name}: ${tool.promptSnippet}`)
    return lines.length ? lines.join('\n') : '(none)'
  }
}

/** `<deferred_tools>`: what `tool_search` can load (the deferred tool lines from the registry). */
export function deferredTools(): SectionRender {
  return (ctx) => {
    if (!ctx.deferredToolSummary) return null
    // Without tool_search the model cannot load them, so the list would only describe an unreachable tool
    if (!(ctx.activeTools ?? []).some((tool) => tool.name === 'tool_search'))
      return null
    return [
      'These tools are available but not loaded. Call tool_search with keywords or tool names to load the ones you need:',
      ctx.deferredToolSummary,
    ].join('\n')
  }
}

/** Rules that hold in every session (aligned with pi); tool-specific ones come from the active tools. */
const STANDING_RULES: readonly string[] = [
  'Be concise in your responses.',
  'Show file paths clearly when working with files.',
]

/**
 * `<rules>`: what the active tools say about themselves (pi's `promptGuidelines`), then the standing
 * rules. A rule is only written for a tool the model can actually call.
 */
export function rules(): SectionRender {
  return (ctx) => {
    const lines: string[] = []
    const seen = new Set<string>()
    const add = (rule: string) => {
      const text = rule.trim()
      if (!text || seen.has(text)) return
      seen.add(text)
      lines.push(`- ${text}`)
    }
    const tools = promptTools(ctx)
    const names = new Set(tools.map((tool) => tool.name))
    if (
      names.has('bash') &&
      !['grep', 'find', 'ls'].some((name) => names.has(name))
    ) {
      add('Use bash for file operations like ls, rg, find.')
    }
    for (const tool of tools) {
      for (const guideline of tool.promptGuidelines ?? []) add(guideline)
    }
    for (const rule of STANDING_RULES) add(rule)
    return lines.join('\n')
  }
}

/**
 * The folders to point `<docs>` at, keeping only those that exist. Without a `docs` folder there is
 * nothing to read, so the section stays off (a source checkout that was never built has no docs).
 */
export function resolveDocs(
  paths: DocsPaths | false | undefined,
): DocsPaths | undefined {
  if (typeof paths !== 'object' || !paths.docs) return undefined
  if (!existsSync(paths.docs)) return undefined
  return {
    ...(paths.readme && existsSync(paths.readme)
      ? { readme: paths.readme }
      : {}),
    docs: paths.docs,
    ...(paths.examples && existsSync(paths.examples)
      ? { examples: paths.examples }
      : {}),
  }
}

/**
 * `<docs>` (pi's docs section): where Vela's own documentation lives. It is read only when the user asks
 * about Vela itself, so naming the paths costs a few lines and no tool calls.
 */
export function docs(paths: DocsPaths | undefined): SectionRender {
  return paths
    ? () =>
        [
          "Vela's own documentation (read only when the user asks about the harness itself, its SDK, extensions, tools, settings or CLI):",
          ...(paths.readme ? [`- Main documentation: ${paths.readme}`] : []),
          `- Additional docs: ${paths.docs}`,
          ...(paths.examples
            ? [`- Examples: ${paths.examples} (extensions, SDK usage)`]
            : []),
          '- Resolve docs/... under Additional docs and examples/... under Examples, not the current working directory',
          '- Before changing Vela itself, read the relevant docs in full and follow their cross-references',
        ].join('\n')
    : () => null
}

/** Text appended from `--append-system-prompt` / `APPEND_SYSTEM.md` / the SDK's appendSystemPrompt (pi's `<addendum>`). */
export function addendum(text: string | undefined): SectionRender {
  return () => text || null
}

/** AGENTS.md / CLAUDE.md files (pi's `<project_context>`). */
export function projectContext(files: readonly ContextFile[]): SectionRender {
  return () => renderContextFiles(files)
}

/** `<model>`: model identity (aligned with pi's `renderModel`). */
export function modelIdentity(
  model: PromptModelInfo | undefined,
): SectionRender {
  return () => {
    if (!model?.id || !model.provider) return null
    const name = model.name || model.id
    const details =
      name === model.id
        ? `provider: ${model.provider}`
        : `id: ${model.id}, provider: ${model.provider}`
    return `You are powered by the model ${name} (${details}).`
  }
}

/** `<cwd>` (like pi). */
export function workingDirectory(cwd: string): SectionRender {
  return () => cwd.replace(/\\/g, '/')
}

/** Sections written by extensions in before_agent_start, each under its own tag (memory → `<memory>`). */
export function extensionSections(): SectionRender {
  return (ctx: PromptContext) => ctx.extensionSections ?? null
}
