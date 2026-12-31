import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { Glob } from 'bun'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { BUILTIN_PROVIDERS } from '../packages/vela/src/providers/models-config.ts'
import { renderPackageReadme } from './build.ts'

const RETIRED_IDENTIFIERS = [
  /\bsessionStorage\b/,
  /\bSessionStorage\b/,
  /\bfileSessionStorage\b/,
  /\bmemorySessionStorage\b/,
  /@glows777\/vela-(?:core|channels|lark|mcp|rag)\b/,
  /packages\/(?:core|channels)\//,
] as const

const RETIRED_BEHAVIOR_CLAIMS = [
  /pre-existing [`']?\.dream\/[`']? directory is imported/i,
  /one-time read-only [`']?\.dream\/[`']? import/i,
  /automatically flattened into ~\/\.vela\/config\.json/i,
] as const

const RETIRED_OPERATIONAL_PATTERNS = [
  { label: 'vela serve', pattern: /\bvela serve\b/ },
  { label: '--mode rpc', pattern: /--mode rpc\b/ },
  { label: 'createChannelVela', pattern: /\bcreateChannelVela\b/ },
  { label: 'startChannels(', pattern: /\bstartChannels\s*\(/ },
  { label: 'createVela(', pattern: /\bcreateVela\s*\(/ },
  { label: 'lark() factory', pattern: /`lark\(\)`|\blark\s*\(\{/ },
  {
    label: '@glows777/vela/legacy-desktop',
    pattern: /@glows777\/vela\/legacy-desktop|\blegacy-desktop\b/,
  },
  {
    label: 'retired channel_* tool',
    pattern:
      /\bchannel_(?:start_topic|list_topics|read_topic|message_topic|message_group|forward_to_topic|skip_reply|wait_for_input|send_file|subscriptions|routines|followups)\b/,
  },
  { label: 'session.ui', pattern: /\bsession\.ui\b/ },
  {
    label: 'top-level "local" config',
    pattern: /top-level\s+["'`]local["'`]/i,
  },
] as const

const RETIREMENT_NOTICE_RE =
  /\b(?:retired|removed|replaced|replaces|instead of|migration|upgrading|removed in v0\.9|legacy channel gateway|exit(?:s|ing)?\s+(?:with\s+)?code\s+2|fail(?:s|ing)?\s+fast)\b/i

const MACOS_TAR_SUBJECT =
  '(?:`?(?:\\bVela-[^\\s`]+-)?\\bmacos-arm64\\.tar\\.gz`?|\\bmacOS\\s+(?:`?\\.?tar\\.gz`?|tar(?:\\.gz)?)(?:\\s+archive)?)'

const MACOS_TAR_UPDATER_ONLY_PATTERNS = [
  new RegExp(
    `${MACOS_TAR_SUBJECT}(?:\\s+archive)?\\s+is\\s+(?:(?:only\\s+)?used\\s+(?:only\\s+)?by|(?:only\\s+)?for)\\s+the\\s+(?:in-app\\s+)?updater\\b`,
    'i',
  ),
  new RegExp(
    `${MACOS_TAR_SUBJECT}[^.\\n]*\\b(?:is\\s+(?:only\\s+(?:used\\s+by|for)|used\\s+only\\s+by)\\s+the\\s+(?:in-app\\s+)?updater|updater-only|for\\s+updates\\s+only)\\b`,
    'i',
  ),
] as const

const MACOS_DMG_ONLY_INSTALL_PATTERNS = [
  {
    label: 'unconditional DMG download instruction',
    pattern: /\bdownload\s+(?:the|a)\s+`?\.?dmg`?\b/i,
  },
  {
    label: 'unconditional "before opening a/the DMG" instruction',
    pattern: /\bbefore\s+opening\s+(?:the|a)\s+`?\.?dmg`?\b/i,
  },
] as const

const README_MACOS_DMG_ONLY_RE =
  /\bmacOS\s+Apple\s+Silicon\s+`?\.dmg`?\s+and\s+Linux\b/i

function splitTopLevelOr(expr: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: "'" | '"' | null = null
  let start = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth++
      continue
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && ch === '|' && expr[i + 1] === '|') {
      parts.push(expr.slice(start, i).trim())
      i++
      start = i + 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts
}

function parseBinaryFlagLiteral(raw: string): '0' | '1' | null {
  const match = /^(?:'([01])'|"([01])"|([01]))$/.exec(raw.trim())
  if (!match) return null
  return (match[1] ?? match[2] ?? match[3]) as '0' | '1'
}

function stripOuterParens(expr: string): string {
  let trimmed = expr.trim()
  while (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    let depth = 0
    let quote: "'" | '"' | null = null
    let wrapsWhole = true
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!
      if (quote) {
        if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0 && i < trimmed.length - 1) {
          wrapsWhole = false
          break
        }
      }
    }
    if (!wrapsWhole || depth !== 0) break
    trimmed = trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/**
 * Resolves the `desktop-v*` tag-push default of `env.VELA_DESKTOP_INCLUDE_DMG`
 * from `.github/workflows/release-desktop.yml`, returning `null` if missing or unrecognized.
 */
export function parseDesktopReleaseIncludeDmgDefault(
  workflowYaml: string,
): '0' | '1' | null {
  let parsed: unknown
  try {
    parsed = parseYaml(workflowYaml)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const env = (parsed as { env?: unknown }).env
  if (!env || typeof env !== 'object') return null
  const raw = (env as Record<string, unknown>).VELA_DESKTOP_INCLUDE_DMG
  if (raw === 0 || raw === '0') return '0'
  if (raw === 1 || raw === '1') return '1'
  if (typeof raw !== 'string') return null
  const exprMatch = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(raw.trim())
  if (!exprMatch?.[1]) return null
  const expr = stripOuterParens(exprMatch[1])
  const direct = parseBinaryFlagLiteral(expr)
  if (direct) return direct

  const branches = splitTopLevelOr(expr)
  if (branches.length >= 2) {
    const first = stripOuterParens(branches[0]!)
    const rest = stripOuterParens(branches.slice(1).join(' || '))
    if (
      /^github\.event_name\s*==\s*['"]workflow_dispatch['"]\s*&&\s*[\s\S]+$/.test(
        first,
      )
    ) {
      return parseBinaryFlagLiteral(rest)
    }
    const pushBranchMatch =
      /^github\.event_name\s*(?:==\s*['"]push['"]|!=\s*['"]workflow_dispatch['"])\s*&&\s*(['"][01]['"]|[01])$/.exec(
        first,
      )
    if (pushBranchMatch?.[1]) {
      return parseBinaryFlagLiteral(pushBranchMatch[1])
    }
  }
  return null
}

function extractMarkdownSectionAtLevel(doc: string, heading: string): string {
  const headingMatch = /^(#{1,6})\s+/.exec(heading.trim())
  if (!headingMatch) return ''
  const level = headingMatch[1]!.length
  const normalized = heading.trim()
  const lines = doc.replaceAll('\r\n', '\n').split('\n')
  let inFence = false
  let startIdx = -1
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (/^```/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (!inFence && trimmed === normalized) {
      startIdx = i
      break
    }
  }
  if (startIdx === -1) return ''
  const endRe = new RegExp(`^#{1,${level}}\\s+`)
  inFence = false
  let endIdx = lines.length
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!
    if (/^```/.test(line.trim())) {
      inFence = !inFence
      continue
    }
    if (!inFence && endRe.test(line)) {
      endIdx = i
      break
    }
  }
  return lines.slice(startIdx, endIdx).join('\n')
}

function extractInterfaceKeys(
  publicApi: string,
  interfaceName: string,
): Set<string> {
  const keys = new Set<string>()
  const marker = `  interface ${interfaceName}\n`
  const start = publicApi.indexOf(marker)
  if (start === -1) return keys
  const rest = publicApi.slice(start + marker.length)
  for (const line of rest.split('\n')) {
    if (!line.startsWith('    ')) break
    const match = /^\s{4}(?:readonly\s+)?([A-Za-z0-9_]+)\??:/.exec(line)
    if (match?.[1]) keys.add(match[1])
  }
  return keys
}

function extractMarkdownSection(doc: string, heading: string): string {
  const start = doc.indexOf(heading)
  if (start === -1) return ''
  const nextHeading = doc.indexOf('\n## ', start + heading.length)
  return nextHeading === -1 ? doc.slice(start) : doc.slice(start, nextHeading)
}

function extractSdkTableOptions(sdkDoc: string): string[] {
  const sectionMarker = '## createRuntime options\n'
  const start = sdkDoc.indexOf(sectionMarker)
  if (start === -1) return []
  const nextHeading = sdkDoc.indexOf('\n## ', start + sectionMarker.length)
  const section =
    nextHeading === -1 ? sdkDoc.slice(start) : sdkDoc.slice(start, nextHeading)
  const options: string[] = []
  for (const line of section.split('\n')) {
    if (!line.startsWith('| `')) continue
    const match = /^\|\s*`([^`]+)`\s*\|/.exec(line)
    if (match?.[1]) options.push(match[1])
  }
  return options
}

/** The section starting at `heading`, up to the next `## [` heading, or '' when there is none. */
function extractSection(changelog: string, heading: string): string {
  const start = changelog.indexOf(heading)
  if (start === -1) return ''
  const nextRelease = changelog.indexOf('\n## [', start + heading.length)
  return nextRelease === -1
    ? changelog.slice(start)
    : changelog.slice(start, nextRelease)
}

function extractUnreleasedSection(changelog: string): string {
  return extractSection(changelog, '## [Unreleased]')
}

function sectionBody(section: string, heading: string): string {
  return section.replace(heading, '').trim()
}

function unwrapTypeNode(node: ts.TypeNode): ts.TypeNode {
  let current = node
  while (ts.isParenthesizedTypeNode(current)) {
    current = current.type
  }
  return current
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text
  if (ts.isNoSubstitutionTemplateLiteral(name)) return name.text
  return null
}

function getStringLiteralValue(expr: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expr)
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return unwrapped.text
  }
  return null
}

function extractObjectLiteralEventType(expr: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expr)
  if (!ts.isObjectLiteralExpression(unwrapped)) return null
  for (const prop of unwrapped.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    if (getPropertyNameText(prop.name) !== 'type') continue
    return getStringLiteralValue(prop.initializer)
  }
  return null
}

function objectLiteralAssignsProperty(
  obj: ts.ObjectLiteralExpression,
  propName: string,
): boolean {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      getPropertyNameText(prop.name) === propName
    ) {
      return true
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return true
    }
    if (ts.isSpreadAssignment(prop)) {
      let spreadFound = false
      const visitSpread = (node: ts.Node) => {
        if (spreadFound) return
        if (ts.isObjectLiteralExpression(node)) {
          if (objectLiteralAssignsProperty(node, propName)) {
            spreadFound = true
          }
          return
        }
        ts.forEachChild(node, visitSpread)
      }
      visitSpread(prop.expression)
      if (spreadFound) return true
    }
  }
  return false
}

/**
 * Extracts every discriminated union `type` string literal from `export type VelaEvent = ...`
 * in `packages/vela/src/driver/agent/events.ts`.
 */
export function extractDeclaredVelaEventTypes(
  eventsSource: string,
): Set<string> {
  const declared = new Set<string>()
  const sf = ts.createSourceFile(
    'events.ts',
    eventsSource,
    ts.ScriptTarget.Latest,
    true,
  )
  const collectType = (typeNode: ts.TypeNode) => {
    const unwrapped = unwrapTypeNode(typeNode)
    if (ts.isUnionTypeNode(unwrapped)) {
      for (const member of unwrapped.types) collectType(member)
      return
    }
    if (!ts.isTypeLiteralNode(unwrapped)) return
    for (const member of unwrapped.members) {
      if (!ts.isPropertySignature(member) || !member.type) continue
      if (getPropertyNameText(member.name) !== 'type') continue
      const propType = unwrapTypeNode(member.type)
      if (
        ts.isLiteralTypeNode(propType) &&
        (ts.isStringLiteral(propType.literal) ||
          ts.isNoSubstitutionTemplateLiteral(propType.literal))
      ) {
        declared.add(propType.literal.text)
      }
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === 'VelaEvent') {
      collectType(node.type)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return declared
}

function getExtensionEmitterArgIndices(call: ts.CallExpression): number[] {
  const callee = call.expression
  if (ts.isIdentifier(callee)) {
    if (
      callee.text === 'emit' ||
      callee.text === 'onEmit' ||
      callee.text === 'emitEvent' ||
      callee.text === 'onEvent'
    ) {
      return [0]
    }
    return []
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const prop = callee.name.text
    if (prop === 'emit' || prop === 'onEmit' || prop === 'emitEvent') {
      return [0]
    }
    if (prop === 'providerStreamEvent') {
      return [1, 0]
    }
    // `extensionRunner.notify(event, session)` takes 2 arguments; exclude 1-arg UI/OAuth `notify(event)`.
    if (prop === 'notify' && call.arguments.length >= 2) {
      return [0]
    }
    // `this.onEvent?.(...)` (e.g. ContextManager) emits VelaEvents; `request.onEvent(...)` / `run.onEvent(...)` emit RuntimeEventPayload.
    if (prop === 'onEvent') {
      const receiver = callee.expression
      if (
        receiver.kind === ts.SyntaxKind.ThisKeyword ||
        (ts.isPropertyAccessExpression(receiver) &&
          receiver.expression.kind === ts.SyntaxKind.ThisKeyword &&
          receiver.name.text === 'deps')
      ) {
        return [0]
      }
    }
  }
  return []
}

const EXCLUDED_PRODUCER_FILES = new Set([
  'packages/vela/src/driver/agent/events.ts',
  'packages/vela/src/driver/extensions/events.ts',
  'packages/vela/src/runtime/events.ts',
])

/**
 * Scans `packages/vela/src/**` (excluding type declarations, comments, `testing/`, and
 * `RuntimeEvent` bus writers) via TypeScript AST to find every extension notification event
 * type constructed and emitted to runtime extension handlers.
 */
export async function collectEmittedExtensionNotificationEvents(
  root: string,
): Promise<Set<string>> {
  const emitted = new Set<string>()
  const srcDir = join(root, 'packages/vela/src')
  if (!existsSync(srcDir)) return emitted
  for await (const rawRel of new Glob('packages/vela/src/**/*.ts').scan(root)) {
    const rel = rawRel.replaceAll('\\', '/')
    if (
      rel.startsWith('packages/vela/src/testing/') ||
      EXCLUDED_PRODUCER_FILES.has(rel)
    ) {
      continue
    }
    const abs = join(root, rel)
    const text = await readFile(abs, 'utf8')
    if (!text.includes('type')) continue
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true)
    const scopes: Map<string, string>[] = [new Map()]
    const lookupVar = (name: string): string | null => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const hit = scopes[i]!.get(name)
        if (hit !== undefined) return hit
      }
      return null
    }
    const visit = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        ts.isTypeNode(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)
      ) {
        return
      }
      const opensScope =
        ts.isBlock(node) ||
        ts.isFunctionLike(node) ||
        ts.isCaseClause(node) ||
        ts.isDefaultClause(node)
      if (opensScope) scopes.push(new Map())

      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        const eventType = extractObjectLiteralEventType(node.initializer)
        if (eventType) {
          scopes[scopes.length - 1]!.set(node.name.text, eventType)
        }
      }

      if (ts.isCallExpression(node)) {
        const argIndices = getExtensionEmitterArgIndices(node)
        for (const idx of argIndices) {
          const arg = node.arguments[idx]
          if (!arg) continue
          const direct = extractObjectLiteralEventType(arg)
          if (direct) {
            emitted.add(direct)
            continue
          }
          const unwrapped = unwrapExpression(arg)
          if (ts.isIdentifier(unwrapped)) {
            const bound = lookupVar(unwrapped.text)
            if (bound) emitted.add(bound)
          }
        }
      }

      ts.forEachChild(node, visit)
      if (opensScope) scopes.pop()
    }
    visit(sf)
  }
  return emitted
}

async function builtInDriverAttachesMessageCommittedUsage(
  root: string,
): Promise<boolean | null> {
  const driverDir = join(root, 'packages/vela/src/driver')
  if (!existsSync(driverDir)) return null
  for await (const rawRel of new Glob('packages/vela/src/driver/**/*.ts').scan(
    root,
  )) {
    const rel = rawRel.replaceAll('\\', '/')
    if (EXCLUDED_PRODUCER_FILES.has(rel)) continue
    const abs = join(root, rel)
    const text = await readFile(abs, 'utf8')
    if (!text.includes('message_committed')) continue
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true)
    let found = false
    const visit = (node: ts.Node) => {
      if (found) return
      if (
        ts.isTypeNode(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)
      ) {
        return
      }
      if (
        ts.isObjectLiteralExpression(node) &&
        extractObjectLiteralEventType(node) === 'message_committed' &&
        objectLiteralAssignsProperty(node, 'usage')
      ) {
        found = true
        return
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    if (found) return true
  }
  return false
}

function parseExtensionNotificationSection(extensionsDoc: string): {
  found: boolean
  deliveredProse: string
  deliveredEvents: string[]
  undeliveredEvents: string[]
} {
  const section = extractMarkdownSectionAtLevel(
    extensionsDoc,
    '#### Notification events',
  )
  if (!section) {
    return {
      found: false,
      deliveredProse: '',
      deliveredEvents: [],
      undeliveredEvents: [],
    }
  }
  const deliveredProseLines: string[] = []
  const deliveredEvents: string[] = []
  const undeliveredEvents: string[] = []
  let inFence = false
  let inUndeliveredSubsection = false
  for (const line of section.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = line.trim()
    if (/^```/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const subHeading = /^#{5,6}\s+(.*)$/.exec(trimmed)
    if (subHeading?.[1]) {
      inUndeliveredSubsection = /\bnot\s+(?:delivered|emitted)\b/i.test(
        subHeading[1],
      )
      continue
    }
    const tableRow = /^\|\s*`([^`]+)`\s*\|/.exec(trimmed)
    if (tableRow?.[1]) {
      if (inUndeliveredSubsection) undeliveredEvents.push(tableRow[1])
      else deliveredEvents.push(tableRow[1])
      continue
    }
    if (!inUndeliveredSubsection) {
      deliveredProseLines.push(line)
    }
  }
  return {
    found: true,
    deliveredProse: deliveredProseLines.join('\n'),
    deliveredEvents,
    undeliveredEvents,
  }
}

function stripMarkdownInline(text: string): string {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`]/g, '')
}

function checkSessionsMessageCommittedUsage(
  sessionsDoc: string,
  builtInIncludesUsage: boolean,
): string[] {
  if (builtInIncludesUsage) return []
  const errors: string[] = []
  const lines = sessionsDoc.replaceAll('\r\n', '\n').split('\n')
  const positiveUsageOnCommittedRe =
    /\bmessage_committed\b[^;\n]*\b(?:include|includes|carry|carries|contain|contains|have|has|attach|attaches|provide|provides|report|reports)\b[^;\n]*\busage\b|\busage\b[^;\n]*\b(?:on|in)\s+message_committed\b/i
  const negatedRe =
    /\b(?:do\s+not|does\s+not|don't|doesn't|never|without|omit|omits|not\s+(?:include|carry|contain|attach|provide|report))\b/i
  const externalOnlyRe =
    /\bonly\b[^;\n]*\bexternal\b|\bexternal\b[^;\n]*\bonly\b|\bexternal\s+transcript\s+imports?\b/i
  const builtInPositiveRe =
    /\bbuilt-in\b[^;\n]*\b(?:include|includes|carry|carries|contain|contains|have|has|attach|attaches|provide|provides|report|reports)\b/i

  const usageSection = extractMarkdownSectionAtLevel(sessionsDoc, '## Usage')

  for (let i = 0; i < lines.length; i++) {
    const plainLine = stripMarkdownInline(lines[i]!)
    if (!/\bmessage_committed\b/.test(plainLine)) continue
    const clauses = plainLine
      .split(/(?<=[.!?])\s+|;\s*|\s+[—–]\s+/)
      .filter(Boolean)
    for (const clause of clauses) {
      if (!/\bmessage_committed\b/.test(clause) || !/\busage\b/i.test(clause)) {
        continue
      }
      if (negatedRe.test(clause)) {
        continue
      }
      if (!positiveUsageOnCommittedRe.test(clause)) continue
      if (externalOnlyRe.test(clause) && !builtInPositiveRe.test(clause)) {
        continue
      }
      errors.push(
        `docs/sessions.md:${i + 1}: claims built-in message_committed events include per-message usage, but built-in drivers do not attach usage to message_committed (#1429)`,
      )
    }
  }

  if (usageSection) {
    const plainUsage = stripMarkdownInline(usageSection)
    const usageClauses = plainUsage
      .split(/\n+|(?<=[.!?])\s+|;\s*|\s+[—–]\s+/)
      .filter(Boolean)
    const hasExplicitNegationInUsage = usageClauses.some(
      (clause) =>
        /\bmessage_committed\b/.test(clause) &&
        /\busage\b/i.test(clause) &&
        negatedRe.test(clause),
    )
    if (
      /\bmessage_committed\b/.test(plainUsage) &&
      !hasExplicitNegationInUsage
    ) {
      errors.push(
        'docs/sessions.md: "## Usage" mentions message_committed without explicitly stating that built-in runs do not include usage on message_committed (#1429)',
      )
    }
    if (
      !/\busage_records\b/.test(plainUsage) ||
      !/\bruntime\.sessions\.inspect\b/.test(plainUsage)
    ) {
      errors.push(
        'docs/sessions.md: "## Usage" must point to working usage sources (usage_records and runtime.sessions.inspect) (#1429)',
      )
    }
  }

  return errors
}

/**
 * Enforces documentation consistency (#576, #581, #583, #591, #593, #599, #602) against
 * `public-api.txt` and current SQLite / config / Runtime SDK / CLI contracts.
 */
export async function checkDocsConsistency(root: string): Promise<string[]> {
  const errors: string[] = []

  const docFiles: string[] = []
  for await (const rel of new Glob('docs/**/*.md').scan(root)) {
    docFiles.push(join(root, rel))
  }
  docFiles.sort()

  const userFacingFiles = new Set<string>(docFiles)
  for (const extra of [
    'README.md',
    'packages/vela/README.md',
    'CONTRIBUTING.md',
    '.env.example',
    '.skills/verify-vela/SKILL.md',
    '.skills/verify-vela/core.md',
    '.skills/verify-vela/journeys.md',
  ]) {
    const abs = join(root, extra)
    if (existsSync(abs)) userFacingFiles.add(abs)
  }
  for await (const rel of new Glob('.skills/verify-vela/scripts/*.ts').scan(
    root,
  )) {
    userFacingFiles.add(join(root, rel))
  }
  for await (const rel of new Glob('examples/**/*').scan(root)) {
    userFacingFiles.add(join(root, rel))
  }

  for (const file of [...userFacingFiles].sort()) {
    const rel = relative(root, file).replaceAll('\\', '/')
    const text = await readFile(file, 'utf8')
    const lines = text.split('\n')
    const isDoc = rel.startsWith('docs/')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (isDoc) {
        for (const pattern of RETIRED_IDENTIFIERS) {
          if (pattern.test(line)) {
            errors.push(
              `${rel}:${i + 1}: references retired API or package matching ${pattern.source}`,
            )
          }
        }
        for (const pattern of RETIRED_BEHAVIOR_CLAIMS) {
          if (pattern.test(line)) {
            errors.push(
              `${rel}:${i + 1}: claims removed automatic legacy migration (${pattern.source})`,
            )
          }
        }
      }
      const clauses = line
        .split(/(?<=[.!?;])\s+|\s*\|\s*|\b(?:now that|since|whereas|while)\s+/i)
        .filter(Boolean)
      const isRetiredTableRow =
        line.trimStart().startsWith('|') &&
        RETIREMENT_NOTICE_RE.test(clauses[0] ?? '')
      if (!isRetiredTableRow) {
        for (const clause of clauses) {
          if (RETIREMENT_NOTICE_RE.test(clause)) continue
          for (const { label, pattern } of RETIRED_OPERATIONAL_PATTERNS) {
            if (pattern.test(clause)) {
              errors.push(
                `${rel}:${i + 1}: contains non-retirement operational reference to retired "${label}" (#599/#602)`,
              )
            }
          }
        }
      }
    }
  }

  const publicApiPath = join(root, 'packages/vela/api/public-api.txt')
  const sdkDocPath = join(root, 'docs/sdk.md')
  if (existsSync(publicApiPath) && existsSync(sdkDocPath)) {
    const [publicApi, sdkDoc] = await Promise.all([
      readFile(publicApiPath, 'utf8'),
      readFile(sdkDocPath, 'utf8'),
    ])
    const runtimeOptionKeys = extractInterfaceKeys(
      publicApi,
      'CreateRuntimeOptions',
    )
    const documentedOptions = extractSdkTableOptions(sdkDoc)
    const documentedSet = new Set(documentedOptions)
    if (documentedOptions.length === 0) {
      errors.push('docs/sdk.md: missing "## createRuntime options" table')
    } else {
      for (const opt of documentedOptions) {
        if (!runtimeOptionKeys.has(opt)) {
          errors.push(
            `docs/sdk.md: documented createRuntime option "${opt}" is absent from CreateRuntimeOptions in packages/vela/api/public-api.txt (#576)`,
          )
        }
      }
      for (const opt of runtimeOptionKeys) {
        if (!documentedSet.has(opt)) {
          errors.push(
            `docs/sdk.md: public CreateRuntimeOptions property "${opt}" is missing from "## createRuntime options" table (#576)`,
          )
        }
      }
    }
    const runtimeSnapshot = join(root, 'packages/vela/api/public-api-r-z.txt')
    const velaRuntimeKeys = extractInterfaceKeys(
      existsSync(runtimeSnapshot)
        ? await readFile(runtimeSnapshot, 'utf8')
        : publicApi,
      'VelaRuntime',
    )
    const runtimeSection = extractMarkdownSection(
      sdkDoc,
      '## connectRuntime() and VelaRuntime\n',
    )
    if (velaRuntimeKeys.size > 0 && runtimeSection) {
      for (const member of velaRuntimeKeys) {
        if (!new RegExp(`\\b${member}\\b`).test(runtimeSection)) {
          errors.push(
            `docs/sdk.md: public VelaRuntime member "${member}" is missing from "## connectRuntime() and VelaRuntime" (#359)`,
          )
        }
      }
    }
  }

  const settingsDoc = await readFile(join(root, 'docs/settings.md'), 'utf8')
  const upgradingDoc = await readFile(join(root, 'docs/upgrading.md'), 'utf8')
  const sessionsDoc = await readFile(join(root, 'docs/sessions.md'), 'utf8')
  const changelogDoc = await readFile(join(root, 'CHANGELOG.md'), 'utf8')
  const unreleased = extractUnreleasedSection(changelogDoc)
  const unreleasedBody = sectionBody(unreleased, '## [Unreleased]')
  // #648: stamping 0.9.0 moves the v0.9 storage contract into `## [0.9.0]` and leaves only the
  // entries deferred to 0.9.1 under `[Unreleased]`. The #583 changelog checks follow the contract
  // to its stamped section once it exists; before that they read `[Unreleased]` as before.
  const released090 = extractSection(changelogDoc, '## [0.9.0]')
  const storageChangelogSections: readonly (readonly [string, string])[] =
    sectionBody(released090, '## [0.9.0]').length > 0
      ? [['CHANGELOG.md [0.9.0]', released090] as const]
      : unreleasedBody.length > 0
        ? [['CHANGELOG.md [Unreleased]', unreleased] as const]
        : []

  const trustLines = upgradingDoc
    .split('\n')
    .filter((line) => line.includes('trusted_paths'))
  if (
    trustLines.length === 0 ||
    !trustLines.some(
      (line) =>
        (line.includes('$VELA_DIR/vela.db') ||
          line.includes('~/.vela/vela.db')) &&
        line.includes('env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>') &&
        line.includes('env:<encodedName>:<posixCwd>') &&
        !line.includes('<dataDir>/vela.db'),
    )
  ) {
    errors.push(
      'docs/upgrading.md: trusted_paths entry must document $VELA_DIR/vela.db (~/.vela/vela.db) and both container trust keys (env:<encodedOwnerDataDir>:<encodedName>:<posixCwd> and env:<encodedName>:<posixCwd>) rather than <dataDir>/vela.db (#581)',
    )
  }
  if (
    !settingsDoc.includes(
      'env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>',
    ) ||
    !settingsDoc.includes('env:<encodedName>:<posixCwd>')
  ) {
    errors.push(
      'docs/settings.md: must document both container trust key formats env:<encodedOwnerDataDir>:<encodedName>:<posixCwd> and env:<encodedName>:<posixCwd> (#581)',
    )
  }

  for (const [label, content] of [
    ['docs/settings.md', settingsDoc],
    ['docs/upgrading.md', upgradingDoc],
    ['docs/sessions.md', sessionsDoc],
    ...storageChangelogSections,
  ] as const) {
    if (
      !content.includes('$VELA_DIR/vela.db') &&
      !content.includes('~/.vela/vela.db')
    ) {
      errors.push(
        `${label}: must document $VELA_DIR/vela.db (~/.vela/vela.db) for CLI SQLite storage (#583)`,
      )
    }
  }
  for (const [label, content] of [
    ['docs/upgrading.md', upgradingDoc],
    ['docs/sessions.md', sessionsDoc],
    ...storageChangelogSections,
  ] as const) {
    if (
      !content.includes('createRuntime({ agentDir })') ||
      !content.includes('<agentDir>/vela.db')
    ) {
      errors.push(
        `${label}: must distinguish SDK createRuntime({ agentDir }) storage at <agentDir>/vela.db (#583)`,
      )
    }
  }
  for (const pattern of RETIRED_BEHAVIOR_CLAIMS) {
    if (pattern.test(unreleased)) {
      errors.push(
        `CHANGELOG.md [Unreleased]: claims removed automatic legacy migration (${pattern.source})`,
      )
    }
  }

  const runtimeSdkPath = join(root, 'packages/vela/src/runtime-sdk.ts')
  const runtimeSdk = existsSync(runtimeSdkPath)
    ? await readFile(runtimeSdkPath, 'utf8')
    : undefined
  const sdkDefaultsHostEnvEmpty =
    runtimeSdk === undefined ||
    /const hostEnv = options\.hostEnv \?\? \{\}/.test(runtimeSdk)
  const sdkDocText = existsSync(sdkDocPath)
    ? await readFile(sdkDocPath, 'utf8')
    : ''
  const claimsDefaultProcessEnv = (text: string) =>
    /hostEnv`?[^\n.]*\bdefaults?\s+to\s+`?process\.env`?/i.test(text) ||
    /\bdefaults?\s+`?hostEnv`?\s+to\s+`?process\.env`?/i.test(text) ||
    /`?hostEnv`?[^\n.]*\binherits?\s+`?process\.env`?/i.test(text) ||
    /\binherits?\s+`?process\.env`?[^\n.]*`?hostEnv`?/i.test(text) ||
    /\bdefaults?\s+to\s+inheriting\s+`?process\.env`?/i.test(text)
  const statesDefaultEmptyObject = (text: string) =>
    /`?hostEnv`?\s+(?:defaults?|defaulting)\s+to\s+`?\{\}`?/i.test(text)

  if (claimsDefaultProcessEnv(unreleased)) {
    errors.push(
      'CHANGELOG.md [Unreleased]: falsely claims createRuntime() defaults hostEnv to process.env (it defaults to {}) (#593)',
    )
  }
  if (claimsDefaultProcessEnv(sdkDocText)) {
    errors.push(
      'docs/sdk.md: falsely claims createRuntime() defaults hostEnv to process.env (it defaults to {}) (#593)',
    )
  }
  if (sdkDefaultsHostEnvEmpty) {
    if (sdkDocText && !statesDefaultEmptyObject(sdkDocText)) {
      errors.push(
        'docs/sdk.md: must document that createRuntime() hostEnv defaults to {} (#593)',
      )
    }
    if (
      /\bhostEnv\b/.test(unreleased) &&
      !statesDefaultEmptyObject(unreleased)
    ) {
      errors.push(
        'CHANGELOG.md [Unreleased]: must agree with docs/sdk.md and runtime-sdk.ts that createRuntime() hostEnv defaults to {} (#593)',
      )
    }
  }

  const rootReadmePath = join(root, 'README.md')
  const pkgManifestPath = join(root, 'packages/vela/package.json')
  const pkgReadmePath = join(root, 'packages/vela/README.md')
  let rootReadme: string | undefined
  if (existsSync(rootReadmePath)) {
    rootReadme = await readFile(rootReadmePath, 'utf8')
    if (/\bknowledge base\b/i.test(rootReadme)) {
      errors.push('README.md: references removed built-in knowledge base (rag)')
    }
  }
  if (existsSync(pkgManifestPath)) {
    if (!existsSync(pkgReadmePath)) {
      errors.push(
        'packages/vela/README.md: missing tracked package README (run `bun run build`)',
      )
    } else if (rootReadme !== undefined) {
      const pkgReadme = await readFile(pkgReadmePath, 'utf8')
      if (pkgReadme !== renderPackageReadme(rootReadme)) {
        errors.push(
          'packages/vela/README.md: out of sync with root README.md (run `bun run build`)',
        )
      }
    }
  }
  const contributingPath = join(root, 'CONTRIBUTING.md')
  if (existsSync(contributingPath)) {
    const contributing = await readFile(contributingPath, 'utf8')
    if (/\ball six\b/i.test(contributing)) {
      errors.push(
        'CONTRIBUTING.md: references retired multi-package ("all six") workspace',
      )
    }
  }

  // #1415: when release-desktop.yml defaults tag pushes to VELA_DESKTOP_INCLUDE_DMG=0
  // (.tar.gz-only), first-install docs must describe installing Vela.app from macos-arm64.tar.gz
  // and must not claim the macOS .tar.gz archive is updater-only.
  const releaseDesktopWorkflowPath = join(
    root,
    '.github/workflows/release-desktop.yml',
  )
  if (existsSync(releaseDesktopWorkflowPath)) {
    const workflowText = await readFile(releaseDesktopWorkflowPath, 'utf8')
    const includeDmgDefault = parseDesktopReleaseIncludeDmgDefault(workflowText)
    if (includeDmgDefault === null) {
      errors.push(
        '.github/workflows/release-desktop.yml: unable to determine VELA_DESKTOP_INCLUDE_DMG tag-push default (#1415)',
      )
    } else if (includeDmgDefault === '0') {
      const macInstallDocs = [
        {
          rel: 'docs/desktop.md',
          heading: '## Download and updates',
        },
        {
          rel: 'docs/index.md',
          heading: '## Run Vela Desktop',
        },
        {
          rel: 'docs/upgrading.md',
          heading: '### Personal Mac installation',
        },
      ] as const

      for (const { rel, heading } of macInstallDocs) {
        const abs = join(root, rel)
        if (!existsSync(abs)) {
          errors.push(
            `${rel}: missing Desktop first-install doc while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
          )
          continue
        }
        const docText = await readFile(abs, 'utf8')
        const lines = docText.replaceAll('\r\n', '\n').split('\n')
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!
          if (
            MACOS_TAR_UPDATER_ONLY_PATTERNS.some((pattern) =>
              pattern.test(line),
            )
          ) {
            errors.push(
              `${rel}:${i + 1}: claims macOS .tar.gz archive is updater-only while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
            )
          }
        }
        const section = extractMarkdownSectionAtLevel(docText, heading)
        if (!section) {
          errors.push(
            `${rel}: missing "${heading}" section for macOS first-install guidance while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
          )
          continue
        }
        const macOnlySection = section
          .replace(/^\s*-\s+\*\*Linux\b[^\n]*$/gim, '')
          .replace(/\bOn\s+x64\s+Linux\b[^.\n]*\.?/gi, '')
        for (const { label, pattern } of MACOS_DMG_ONLY_INSTALL_PATTERNS) {
          if (pattern.test(macOnlySection)) {
            errors.push(
              `${rel}: "${heading}" contains ${label} while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
            )
          }
        }
        if (!/\bmacos-arm64\.tar\.gz\b/.test(macOnlySection)) {
          errors.push(
            `${rel}: "${heading}" must document first-install from macos-arm64.tar.gz while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
          )
        }
        if (
          !/\bextract(?:ing|s)?\b/i.test(macOnlySection) ||
          !/\bVela\.app\b/.test(macOnlySection) ||
          !/(?:\/Applications\b|\bApplications\s+folder\b)/i.test(
            macOnlySection,
          )
        ) {
          errors.push(
            `${rel}: "${heading}" must explain extracting Vela.app and moving/copying it to /Applications while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
          )
        }
      }

      if (rootReadme !== undefined) {
        const readmeLines = rootReadme.replaceAll('\r\n', '\n').split('\n')
        for (let i = 0; i < readmeLines.length; i++) {
          const line = readmeLines[i]!
          if (
            MACOS_TAR_UPDATER_ONLY_PATTERNS.some((pattern) =>
              pattern.test(line),
            )
          ) {
            errors.push(
              `README.md:${i + 1}: claims macOS .tar.gz archive is updater-only while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
            )
          }
          if (README_MACOS_DMG_ONLY_RE.test(line)) {
            errors.push(
              `README.md:${i + 1}: describes macOS Desktop releases as .dmg-only while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
            )
          }
        }
        if (
          /\bVela Desktop\b/.test(rootReadme) &&
          !/\bmacos-arm64\.tar\.gz\b/.test(rootReadme)
        ) {
          errors.push(
            `README.md: must document macos-arm64.tar.gz for macOS Desktop releases while release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to '0' (#1415)`,
          )
        }
      }
    }
  }

  const envExamplePath = join(root, '.env.example')
  const modelsDocPath = join(root, 'docs/models.md')
  const modelsDocText = existsSync(modelsDocPath)
    ? await readFile(modelsDocPath, 'utf8')
    : undefined
  if (existsSync(envExamplePath)) {
    const envExample = await readFile(envExamplePath, 'utf8')
    for (const [label, pattern] of [
      ['OPENAI_API_MODEL_NAME', /\bOPENAI_API_MODEL_NAME\b/],
      ['rpc mode', /\brpc\s+mode\b/i],
      ['built-in extension lark', /\bbuilt-in\s+extension\s+lark\b/i],
      [
        'RAG knowledge base / EMBEDDING_MODEL',
        /\bEMBEDDING_MODEL(?:_KEY|_BASE_URL)?\b|\bRAG\s+knowledge\s+base\b/i,
      ],
    ] as const) {
      if (pattern.test(envExample)) {
        errors.push(
          `.env.example: references retired ${label} configuration (#609)`,
        )
      }
    }
    const envLines = envExample.split('\n')
    for (const [providerName, provider] of Object.entries(BUILTIN_PROVIDERS)) {
      const envKeyRe = new RegExp(`^#?\\s*${provider.envKey}=`)
      const keyIndex = envLines.findIndex((line) => envKeyRe.test(line))
      if (keyIndex === -1) continue
      const comments: string[] = []
      for (let i = keyIndex - 1; i >= 0; i--) {
        const prev = envLines[i]!.trim()
        if (!prev.startsWith('#') || /^#?\s*[A-Z0-9_]+=/.test(prev)) break
        comments.unshift(prev)
      }
      const match = /\bdefaults\s+to\s+([A-Za-z0-9._/-]+)/i.exec(
        comments.join(' '),
      )
      if (match?.[1] && match[1] !== provider.defaultModel) {
        errors.push(
          `.env.example: ${provider.envKey} comment states default "${match[1]}" but built-in ${providerName} defaults to "${provider.defaultModel}" (#618)`,
        )
      }
    }
  }
  if (modelsDocText !== undefined) {
    const defaultLine =
      /^\s*5\.\s+The default model of the first built-in provider[^\n]*$/m.exec(
        modelsDocText,
      )?.[0] ?? ''
    for (const [providerName, provider] of Object.entries(BUILTIN_PROVIDERS)) {
      const entryRe = new RegExp(
        `\`${providerName}\`\\s*\\(\`([^\`]+)\`\\)`,
        'g',
      )
      const matches = [...defaultLine.matchAll(entryRe)].map((m) => m[1]!)
      if (
        matches.length === 0 ||
        matches.some((modelId) => modelId !== provider.defaultModel)
      ) {
        errors.push(
          `docs/models.md: must list built-in ${providerName} default model "${provider.defaultModel}" (#618)`,
        )
      }
    }
  }

  for await (const rel of new Glob('packages/vela/src/**/*.ts').scan(root)) {
    const abs = join(root, rel)
    const text = await readFile(abs, 'utf8')
    if (!/\bcreateVela\b|\bVelaSession\b/.test(text)) continue
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true)
    const inspectString = (raw: string, pos: number) => {
      if (RETIREMENT_NOTICE_RE.test(raw)) return
      if (/\bcreateVela\s*\(|\bVelaSession\b/.test(raw)) {
        const { line } = sf.getLineAndCharacterOfPosition(pos)
        errors.push(
          `${rel.replaceAll('\\', '/')}:${line + 1}: runtime string references retired createVela()/VelaSession (#606)`,
        )
      }
    }
    const visit = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        ts.isLiteralTypeNode(node)
      ) {
        return
      }
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node)
      ) {
        inspectString(node.text, node.getStart(sf))
      } else if (ts.isTemplateExpression(node)) {
        const combined = [
          node.head.text,
          ...node.templateSpans.map((s) => s.literal.text),
        ].join('<expr>')
        inspectString(combined, node.getStart(sf))
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  // #1429: Verify docs/sessions.md does not claim built-in message_committed events include
  // usage unless a built-in driver actually attaches usage, and verify every event documented
  // as delivered in docs/extensions.md#notification-events has a real runtime producer.
  const builtInMessageCommittedUsage =
    (await builtInDriverAttachesMessageCommittedUsage(root)) ?? false
  errors.push(
    ...checkSessionsMessageCommittedUsage(
      sessionsDoc,
      builtInMessageCommittedUsage,
    ),
  )

  const extensionsDocPath = join(root, 'docs/extensions.md')
  const driverEventsPath = join(
    root,
    'packages/vela/src/driver/agent/events.ts',
  )
  if (existsSync(extensionsDocPath) && existsSync(driverEventsPath)) {
    const [extensionsDoc, driverEventsSource, emittedExtensionEvents] =
      await Promise.all([
        readFile(extensionsDocPath, 'utf8'),
        readFile(driverEventsPath, 'utf8'),
        collectEmittedExtensionNotificationEvents(root),
      ])
    const declaredVelaEvents = extractDeclaredVelaEventTypes(driverEventsSource)
    const parsedNotifications = parseExtensionNotificationSection(extensionsDoc)
    if (!parsedNotifications.found) {
      errors.push(
        'docs/extensions.md: missing "#### Notification events" section (#1429)',
      )
    } else {
      const unemittedDeclared = [...declaredVelaEvents]
        .filter((name) => !emittedExtensionEvents.has(name))
        .sort()
      const plainDeliveredProse = stripMarkdownInline(
        parsedNotifications.deliveredProse,
      )
      const deliveredSentences = plainDeliveredProse
        .split(/\n+|(?<=[.!?])\s+/)
        .filter(Boolean)
      const claimsEveryVelaEventDelivered = deliveredSentences.some(
        (sentence) =>
          /\bevery\b[\s\S]*\bVelaEvent\b[\s\S]*\bdelivered\b/i.test(sentence),
      )
      if (claimsEveryVelaEventDelivered && unemittedDeclared.length > 0) {
        errors.push(
          `docs/extensions.md: "#### Notification events" claims every VelaEvent is delivered, but built-in runs do not emit ${unemittedDeclared.join(', ')} (#1429)`,
        )
      }
      if (parsedNotifications.deliveredEvents.length === 0) {
        errors.push(
          'docs/extensions.md: "#### Notification events" must list runtime-delivered notification events (#1429)',
        )
      }
      const deliveredSet = new Set(parsedNotifications.deliveredEvents)
      const undeliveredSet = new Set(parsedNotifications.undeliveredEvents)
      for (const eventName of parsedNotifications.deliveredEvents) {
        if (!emittedExtensionEvents.has(eventName)) {
          errors.push(
            `docs/extensions.md: notification event "${eventName}" is documented as delivered in "#### Notification events" but has no runtime extension-notification emitter in packages/vela/src/ (#1429)`,
          )
        }
      }
      for (const eventName of parsedNotifications.undeliveredEvents) {
        if (emittedExtensionEvents.has(eventName)) {
          errors.push(
            `docs/extensions.md: notification event "${eventName}" is listed as not delivered in "#### Notification events" but packages/vela/src/ emits it (#1429)`,
          )
        }
      }
      for (const eventName of [...declaredVelaEvents].sort()) {
        if (!deliveredSet.has(eventName) && !undeliveredSet.has(eventName)) {
          errors.push(
            `docs/extensions.md: declared VelaEvent "${eventName}" is missing from "#### Notification events" (#1429)`,
          )
        }
      }
    }
  }

  return errors
}

if (import.meta.main) {
  const failures = await checkDocsConsistency(join(import.meta.dir, '..'))
  if (failures.length > 0) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  } else {
    console.log('docs consistency: ok')
  }
}
