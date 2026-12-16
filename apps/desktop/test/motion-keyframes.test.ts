import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { $ } from 'bun'

const ANIMATION_KEYWORDS = new Set([
  'normal',
  'reverse',
  'alternate',
  'alternate-reverse',
  'forwards',
  'backwards',
  'both',
  'infinite',
  'paused',
  'running',
  'ease',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'linear',
  'step-end',
  'step-start',
  'none',
  'initial',
  'inherit',
  'unset',
  'revert',
  'revert-layer',
])

function splitTopLevel(value: string, separator: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  let quote: string | undefined
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!
    if (char === '\\') {
      current += value.slice(i, i + 2)
      i++
      continue
    }
    if (quote) {
      current += char
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
    } else if (char === '(') {
      depth++
      current += char
    } else if (char === ')') {
      depth = Math.max(0, depth - 1)
      current += char
    } else if (depth === 0 && char === separator) {
      parts.push(current)
      current = ''
    } else current += char
  }
  parts.push(current)
  return parts
}

function unquote(name: string): string {
  return name.replace(/^(['"])(.*)\1$/, '$2')
}

function animationNames(property: string, value: string): string[] {
  const items = splitTopLevel(value, ',').map((item) => item.trim())
  if (property === 'animation-name') {
    return items
      .map(unquote)
      .filter((name) => name && !ANIMATION_KEYWORDS.has(name.toLowerCase()))
  }
  const names: string[] = []
  for (const item of items) {
    if (!item) continue
    for (const token of splitTopLevel(item, ' ')) {
      const trimmed = token.trim()
      if (!trimmed) continue
      const lower = trimmed.toLowerCase()
      if (ANIMATION_KEYWORDS.has(lower)) continue
      if (/^[+-]?(?:\d|\.\d)/.test(trimmed)) continue
      if (
        trimmed.includes('(') ||
        trimmed.includes('"') ||
        trimmed.includes("'")
      )
        continue
      names.push(unquote(trimmed))
    }
  }
  return names
}

function parseRules(css: string): {
  keyframes: string[]
  animations: Array<{ property: string; value: string }>
} {
  const keyframes: string[] = []
  const animations: Array<{ property: string; value: string }> = []
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '')
  let index = 0
  let quote: string | undefined
  while (index < source.length) {
    const char = source[index]!
    if (char === '\\') {
      index += 2
      continue
    }
    if (quote) {
      if (char === quote) quote = undefined
      index++
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      index++
      continue
    }
    if (char === '@') {
      const match =
        /^@(?:-[a-z]+-)?keyframes\s+("[^"]+"|'[^']+'|[^\s{]+)/i.exec(
          source.slice(index),
        )
      if (match) keyframes.push(unquote(match[1]!))
      index++
      continue
    }
    const match = /^animation(?:-name)?\s*:/i.exec(source.slice(index))
    if (
      match &&
      (index === 0 || /[;{}\s]/.test(source[index - 1] ?? '')) &&
      !/[A-Za-z0-9_-]/.test(source[index - 1] ?? '')
    ) {
      const start = index + match[0].length
      let end = start
      while (
        end < source.length &&
        source[end] !== ';' &&
        source[end] !== '}' &&
        source[end] !== '{'
      )
        end++
      const property = match[0].split(':')[0]!.trim().toLowerCase()
      animations.push({ property, value: source.slice(start, end).trim() })
      index = end
      continue
    }
    index++
  }
  return { keyframes, animations }
}

function builtCssFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...builtCssFiles(path))
    else if (entry.name.endsWith('.css')) files.push(path)
  }
  return files
}

test('every non-none animation in the built renderer CSS resolves to a defined @keyframes', async () => {
  const desktop = resolve(import.meta.dir, '..')
  const out = mkdtempSync(join(tmpdir(), 'vela-motion-keyframes-'))
  try {
    // Build in its own process, as Desktop packaging does. Vite installs handlers
    // that conflict with the Bun test runner.
    await $`bunx --no-install vite build --config vite.renderer.config.mjs --outDir ${out} --logLevel silent`
      .cwd(desktop)
      .quiet()
    const files = builtCssFiles(out)
    expect(files.length).toBeGreaterThan(0)
    const keyframes = new Set<string>()
    const declarations: Array<{
      file: string
      property: string
      value: string
    }> = []
    for (const file of files) {
      const parsed = parseRules(readFileSync(file, 'utf8'))
      for (const name of parsed.keyframes) keyframes.add(name)
      for (const animation of parsed.animations)
        declarations.push({ file, ...animation })
    }
    expect(keyframes.size).toBeGreaterThan(0)
    const missing: string[] = []
    let checked = 0
    for (const declaration of declarations) {
      for (const name of animationNames(
        declaration.property,
        declaration.value,
      )) {
        checked++
        if (!keyframes.has(name))
          missing.push(
            `${declaration.file}: ${declaration.property}: ${declaration.value} uses undefined keyframes "${name}"`,
          )
      }
    }
    expect(checked).toBeGreaterThan(0)
    expect(missing, missing.join('\n')).toEqual([])
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}, 30_000)
