import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ResourceDiagnostic } from '../skills/loader.ts'
import { type PromptTemplate, parseTemplate } from './template-definition.ts'

export type { PromptTemplate } from './template-definition.ts'

/**
 * Loads templates from `.md` files in the given directories (not recursive) or given `.md` files, like pi
 * (`core/prompt-templates.ts`). Missing paths are skipped. A later template with the same name is dropped.
 */
export function loadPromptTemplates(paths: readonly string[]): {
  templates: PromptTemplate[]
  diagnostics: ResourceDiagnostic[]
} {
  const templates = new Map<string, PromptTemplate>()
  const diagnostics: ResourceDiagnostic[] = []
  const add = (filePath: string) => {
    const result = loadTemplate(filePath)
    if ('message' in result) return diagnostics.push(result)
    const existing = templates.get(result.name)
    if (existing)
      return diagnostics.push({
        message: `prompt template name "${result.name}" is already used by ${existing.filePath}; skipped`,
        path: filePath,
      })
    templates.set(result.name, result)
  }
  for (const entry of paths) {
    const path = resolve(entry)
    if (!existsSync(path)) continue
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        const file = join(path, name)
        if (name.endsWith('.md') && isFile(file)) add(file)
      }
    } else if (path.endsWith('.md')) add(path)
  }
  return { templates: [...templates.values()], diagnostics }
}

/** Read only named files under the canonical owner prompt directory. Keep a permitted symlink's command name. */
export function loadOwnerPromptTemplates(
  directory: string,
  names: readonly string[],
): PromptTemplate[] {
  if (!names.length) return []
  let root: string
  try {
    root = realpathSync(directory)
  } catch {
    return []
  }
  const templates: PromptTemplate[] = []
  for (const name of names) {
    try {
      const file = realpathSync(join(root, `${name}.md`))
      const path = relative(root, file)
      if (
        !path ||
        path === '..' ||
        path.startsWith(`..${sep}`) ||
        isAbsolute(path) ||
        !isFile(file)
      )
        continue
      const template = loadTemplate(file, name)
      if (!('message' in template)) templates.push(template)
    } catch {
      // Missing files and dangling links contribute no template.
    }
  }
  return templates
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function loadTemplate(
  filePath: string,
  name = basename(filePath, '.md'),
): PromptTemplate | ResourceDiagnostic {
  try {
    return parseTemplate(name, filePath, readFileSync(filePath, 'utf-8'))
  } catch (error) {
    return { message: (error as Error).message, path: filePath }
  }
}

/** Splits arguments like a shell: whitespace separates, single or double quotes group (same as pi). */
export function parseCommandArgs(text: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: string | null = null
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") quote = char
    else if (/\s/.test(char)) {
      if (current) {
        args.push(current)
        current = ''
      }
    } else current += char
  }
  if (current) args.push(current)
  return args
}

/**
 * Replaces placeholders like pi: `$1` `$2` …, `$@` / `$ARGUMENTS` (all args), `${N:-default}`,
 * `${@:-default}`, `${@:N}` (from the Nth on), `${@:N:L}` (L args from the Nth). Values are not substituted again.
 */
export function substituteArgs(content: string, args: string[]): string {
  const all = args.join(' ')
  return content.replace(
    /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, defaultTarget, defaultValue, sliceStart, sliceLength, simple) => {
      if (defaultTarget) {
        const value =
          defaultTarget === '@' || defaultTarget === 'ARGUMENTS'
            ? all
            : args[Number.parseInt(defaultTarget, 10) - 1]
        return value ? value : defaultValue
      }
      if (sliceStart) {
        const start = Math.max(Number.parseInt(sliceStart, 10) - 1, 0)
        return (
          sliceLength
            ? args.slice(start, start + Number.parseInt(sliceLength, 10))
            : args.slice(start)
        ).join(' ')
      }
      if (simple === 'ARGUMENTS' || simple === '@') return all
      return args[Number.parseInt(simple, 10) - 1] ?? ''
    },
  )
}

/** `/<name> args` → the template's body with args substituted; undefined when no template has that name. */
export function expandPromptTemplate(
  text: string,
  templates: readonly PromptTemplate[],
): string | undefined {
  if (!text.startsWith('/')) return
  const space = text.search(/\s/)
  const name = space === -1 ? text.slice(1) : text.slice(1, space)
  const template = templates.find((t) => t.name === name)
  if (!template) return
  const args = space === -1 ? '' : text.slice(space + 1)
  return substituteArgs(template.content, parseCommandArgs(args))
}
