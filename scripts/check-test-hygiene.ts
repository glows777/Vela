/**
 * Test hygiene ratchet mechanized into `bun run quality`:
 * 1. Domain-named test files only: reject new slice/wave/review-round/ticket-named spec files.
 * 2. Bounded test file sizes: new test/support `.ts`/`.tsx` files must stay <= 1,200 lines;
 *    grandfathered oversized files may not grow past their pinned ceilings.
 * 3. No redundant inline static guardrails (`<=800`-line or `design/tokens.json` scans)
 *    duplicated inside unit tests when `scripts/quality-check.ts` and `apps/desktop/scripts/check.ts`
 *    already enforce them repo-wide.
 * 4. No raw production `src/` source-text grepping inside behavioral tests outside dedicated
 *    architectural contract suites and the grandfathered legacy allowlist.
 *
 * Legacy grandfathered entries live in `scripts/test-hygiene-ratchet.json` and only shrink.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Glob } from 'bun'
import ts from 'typescript'
import { z } from 'zod'

export const TEST_LINE_LIMIT = 1200

const TEST_ROOTS = [
  { dir: 'packages/vela/test', includeSupport: true },
  { dir: 'apps/desktop/test', includeSupport: true },
  { dir: 'test', includeSupport: true },
  { dir: 'scripts', includeSupport: false },
] as const

const SPEC_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/

const SLICE_OR_ROUND_NAME_RE =
  /(?:^|[/-])(?:s[1-5][a-z0-9]*|e[1-4]|wave-?[a-z0-9]+|slice-?\d+|herdr-[abc]\d+[a-z]?|a[1-9][a-z]?|issue-\d+|pr-\d+)(?=[-._])|(?:^|[/-])(?:round-?\d+|post-fix|fix-regressions?|acceptance-fixes|slice\d+)(?=[-._])/i

const REPO_SRC_PATH_RE =
  /(?:^|\/)(?:\.\.\/)+src\/|(?:^|\/)(?:apps\/desktop\/src|packages\/vela\/src)\/|^src\/(?:main|renderer|shared|bridge|styles|preload|cli|daemon|db|driver|lark|providers|runtime)(?:\/|$)/

const FS_READ_HINT_RE = /\b(?:readFileSync|readFile|Bun\.file)\b/

const REPO_SRC_HINT_RE =
  /(?:\.\.\/)+src\/|(?:apps\/desktop\/src|packages\/vela\/src)\/|['"`]src\/(?:main|renderer|shared|bridge|styles|preload|cli|daemon|db|driver|lark|providers|runtime)(?:\/|['"`])/

const RATCHET_SCHEMA = z.object({
  version: z.literal(1),
  dedicatedContractTests: z.array(z.string()),
  legacySliceNamedTests: z.array(z.string()),
  inFlightSliceNamedTests: z.array(z.string()).default([]),
  oversizedTestCeilings: z.record(z.string(), z.number().int().positive()),
  legacyInlineStaticGuardTests: z.array(z.string()),
  legacySourceReadTests: z.array(z.string()),
})

export type TestHygieneRatchet = z.infer<typeof RATCHET_SCHEMA>

function countLines(source: string): number {
  const newlines = source.split('\n').length - 1
  return source.endsWith('\n') ? newlines : newlines + 1
}

export function isSliceOrRoundNamedSpec(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  if (!SPEC_FILE_RE.test(normalized)) return false
  return SLICE_OR_ROUND_NAME_RE.test(normalized)
}

function isStringLit(
  node: ts.Node,
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
}

function isDynamicImport(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword
  )
}

function isDirectFsRead(callee: string): boolean {
  return (
    callee === 'readFileSync' ||
    callee === 'readFile' ||
    callee === 'fs.readFileSync' ||
    callee === 'fs.readFile' ||
    callee === 'Bun.file'
  )
}

function isPathHelperCall(callee: string): boolean {
  return (
    callee === 'resolve' ||
    callee === 'join' ||
    callee === 'path.resolve' ||
    callee === 'path.join' ||
    callee === 'readdirSync' ||
    callee === 'fs.readdirSync'
  )
}

function markBindingIdentifiers(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text)
    return
  }
  for (const elem of name.elements) {
    if (ts.isBindingElement(elem)) markBindingIdentifiers(elem.name, out)
  }
}

function exprIsRepoSrcPath(
  node: ts.Node,
  srcVars: ReadonlySet<string>,
  sf: ts.SourceFile,
): boolean {
  if (isDynamicImport(node)) return false
  if (isStringLit(node)) return REPO_SRC_PATH_RE.test(node.text)
  if (ts.isIdentifier(node)) return srcVars.has(node.text)
  if (
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return exprIsRepoSrcPath(node.expression, srcVars, sf)
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.some((el) => exprIsRepoSrcPath(el, srcVars, sf))
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText(sf)
    if (isPathHelperCall(callee)) {
      return node.arguments.some((arg) => exprIsRepoSrcPath(arg, srcVars, sf))
    }
    if (
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === 'map' ||
        node.expression.name.text === 'filter' ||
        node.expression.name.text === 'flatMap')
    ) {
      return exprIsRepoSrcPath(node.expression.expression, srcVars, sf)
    }
    return false
  }
  if (ts.isNewExpression(node) && node.expression.getText(sf) === 'URL') {
    return (node.arguments ?? []).some((arg) =>
      exprIsRepoSrcPath(arg, srcVars, sf),
    )
  }
  if (ts.isTemplateExpression(node)) {
    if (node.head.text.includes('\n')) return false
    if (REPO_SRC_PATH_RE.test(node.head.text)) return true
    return node.templateSpans.some(
      (span) =>
        !span.literal.text.includes('\n') &&
        (exprIsRepoSrcPath(span.expression, srcVars, sf) ||
          REPO_SRC_PATH_RE.test(span.literal.text)),
    )
  }
  return false
}

function collectReadWrappers(sf: ts.SourceFile): Map<string, Set<number>> {
  const wrappers = new Map<string, Set<number>>()
  const register = (fnName: string, fn: ts.FunctionLikeDeclaration) => {
    if (!fn.body) return
    const params = new Map<string, number>()
    fn.parameters.forEach((param, idx) => {
      if (ts.isIdentifier(param.name)) params.set(param.name.text, idx)
    })
    if (params.size === 0) return
    const hitIndices = new Set<number>()
    const scan = (child: ts.Node) => {
      if (
        ts.isCallExpression(child) &&
        isDirectFsRead(child.expression.getText(sf)) &&
        child.arguments[0]
      ) {
        const walkIds = (argNode: ts.Node) => {
          if (ts.isIdentifier(argNode)) {
            const idx = params.get(argNode.text)
            if (idx !== undefined) hitIndices.add(idx)
          }
          ts.forEachChild(argNode, walkIds)
        }
        walkIds(child.arguments[0])
      }
      ts.forEachChild(child, scan)
    }
    scan(fn.body)
    if (hitIndices.size > 0) wrappers.set(fnName, hitIndices)
  }
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      register(node.name.text, node)
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      register(node.name.text, node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return wrappers
}

export function analyzeTestSource(
  relPath: string,
  sourceText: string,
): { inlineStaticGuard: boolean; readsRepoSrc: boolean } {
  if (!FS_READ_HINT_RE.test(sourceText) || !REPO_SRC_HINT_RE.test(sourceText)) {
    return { inlineStaticGuard: false, readsRepoSrc: false }
  }
  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  )
  const readWrappers = collectReadWrappers(sf)
  const srcVars = new Set<string>()
  const fsReadArgs: ts.Expression[] = []
  let hasLineCapAssertion = false
  let hasLineSplitCount = false
  let hasLessThanAssertion = false
  let hasTokensJson = false
  let hasCssVarScan = false

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (
        node.moduleSpecifier &&
        isStringLit(node.moduleSpecifier) &&
        node.moduleSpecifier.text.includes('tokens.json')
      ) {
        hasTokensJson = true
      }
      return
    }
    if (isDynamicImport(node)) return
    if (isStringLit(node) && node.text.includes('tokens.json')) {
      hasTokensJson = true
    }
    if (ts.isRegularExpressionLiteral(node) && /var\\?\(/.test(node.text)) {
      hasCssVarScan = true
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'length' &&
      ts.isCallExpression(node.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === 'split' &&
      node.expression.arguments.length === 1 &&
      isStringLit(node.expression.arguments[0]!) &&
      node.expression.arguments[0]!.text === '\n'
    ) {
      hasLineSplitCount = true
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf)
      if (isDirectFsRead(callee) && node.arguments[0]) {
        fsReadArgs.push(node.arguments[0])
      } else {
        const paramIdxs = readWrappers.get(callee)
        if (paramIdxs) {
          for (const idx of paramIdxs) {
            if (node.arguments[idx]) fsReadArgs.push(node.arguments[idx]!)
          }
        }
      }
      if (
        callee.endsWith('.toBeLessThanOrEqual') ||
        callee.endsWith('.toBeLessThan')
      ) {
        hasLessThanAssertion = true
        if (
          callee.endsWith('.toBeLessThanOrEqual') &&
          node.arguments.length === 1 &&
          node.arguments[0]!.getText(sf) === '800'
        ) {
          hasLineCapAssertion = true
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  for (let pass = 0; pass < 4; pass++) {
    const propagate = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        isDynamicImport(node)
      ) {
        return
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        exprIsRepoSrcPath(node.initializer, srcVars, sf)
      ) {
        markBindingIdentifiers(node.name, srcVars)
      }
      if (
        ts.isForOfStatement(node) &&
        exprIsRepoSrcPath(node.expression, srcVars, sf) &&
        ts.isVariableDeclarationList(node.initializer)
      ) {
        for (const decl of node.initializer.declarations) {
          markBindingIdentifiers(decl.name, srcVars)
        }
      }
      ts.forEachChild(node, propagate)
    }
    propagate(sf)
  }

  const readsRepoSrc = fsReadArgs.some((arg) =>
    exprIsRepoSrcPath(arg, srcVars, sf),
  )
  const inlineLineLimitCheck =
    readsRepoSrc &&
    (hasLineCapAssertion || (hasLineSplitCount && hasLessThanAssertion))
  const inlineTokenScan = readsRepoSrc && hasTokensJson && hasCssVarScan

  return {
    inlineStaticGuard: inlineLineLimitCheck || inlineTokenScan,
    readsRepoSrc,
  }
}

function loadRatchet(root: string): TestHygieneRatchet {
  const ratchetPath = join(root, 'scripts/test-hygiene-ratchet.json')
  if (!existsSync(ratchetPath)) {
    throw new Error(`Missing test hygiene ratchet manifest at ${ratchetPath}`)
  }
  const raw = JSON.parse(readFileSync(ratchetPath, 'utf8')) as unknown
  return RATCHET_SCHEMA.parse(raw)
}

export async function checkTestHygiene(
  root: string,
  ratchetOverride?: TestHygieneRatchet,
): Promise<string[]> {
  const ratchet = ratchetOverride ?? loadRatchet(root)
  const contractTests = new Set(ratchet.dedicatedContractTests)
  const allowedSliceNames = new Set([
    ...ratchet.legacySliceNamedTests,
    ...ratchet.inFlightSliceNamedTests,
  ])
  const allowedInlineStatic = new Set(ratchet.legacyInlineStaticGuardTests)
  const allowedSourceReads = new Set(ratchet.legacySourceReadTests)
  const errors: string[] = []

  for (const { dir, includeSupport } of TEST_ROOTS) {
    const absBase = join(root, dir)
    if (!existsSync(absBase)) continue
    for await (const file of new Glob('**/*.{ts,tsx,mts,cts}').scan(absBase)) {
      if (file.endsWith('.d.ts')) continue
      const rel = `${dir}/${file}`.replaceAll('\\', '/')
      const isSpec = SPEC_FILE_RE.test(rel)
      if (!includeSupport && !isSpec) continue

      const sourceText = readFileSync(join(absBase, file), 'utf8')
      const lines = countLines(sourceText)
      const ceiling = ratchet.oversizedTestCeilings[rel] ?? TEST_LINE_LIMIT
      if (lines > ceiling) {
        errors.push(
          ceiling === TEST_LINE_LIMIT
            ? `${rel}: ${lines} lines exceeds the ${TEST_LINE_LIMIT}-line test file limit (split by domain or extract shared fixtures)`
            : `${rel}: ${lines} lines exceeds its grandfathered ceiling of ${ceiling} (ceilings only come down)`,
        )
      }

      if (!isSpec) continue

      if (isSliceOrRoundNamedSpec(rel) && !allowedSliceNames.has(rel)) {
        errors.push(
          `${rel}: test filename uses a PR slice/wave/review-round/ticket label; name tests by domain module and extend existing domain suites`,
        )
      }

      if (contractTests.has(rel)) continue

      const { inlineStaticGuard, readsRepoSrc } = analyzeTestSource(
        rel,
        sourceText,
      )
      if (inlineStaticGuard) {
        if (!allowedInlineStatic.has(rel)) {
          errors.push(
            `${rel}: duplicates global static guardrails (<=800 lines or tokens.json scan); rely on scripts/quality-check.ts and apps/desktop/scripts/check.ts`,
          )
        }
      } else if (readsRepoSrc && !allowedSourceReads.has(rel)) {
        errors.push(
          `${rel}: reads production src/ files as raw text inside a behavioral test; assert exported behavior, rendered output, or runtime state instead`,
        )
      }
    }
  }

  return errors.sort()
}

if (import.meta.main) {
  const failures = await checkTestHygiene(resolve(import.meta.dir, '..'))
  if (failures.length > 0) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  } else {
    console.log('test hygiene: ok')
  }
}
