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

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Glob } from 'bun'
import ts from 'typescript'
import { z } from 'zod'

export const TEST_LINE_LIMIT = 1200

const SPEC_FILE_RE = /(?:[._](?:test|spec))\.(?:ts|tsx|js|mjs|cjs|mts|cts)$/

const SLICE_OR_ROUND_NAME_RE =
  /(?:^|[/_.-])(?:s[1-5](?:[a-d]\d?)?|e[1-4]|wave(?:-?\d+[a-z]?|-[a-c])|slice-?\d+|(?:herdr|projects|runtime|streaming-markdown)-[abc]\d+[a-z]?|a5[ab]|issue-\d+|pr-\d+|round-?\d+|post-fix|fix-regressions?|acceptance-fixes)(?=$|[/_.-])/i

const TEST_ROOT_PREFIX_RE =
  /^(?:packages\/[^/]+\/test\/|apps\/desktop\/test\/|test\/(?:unit|e2e|live)\/|scripts\/)/

const ANCHORED_SRC_LITERAL_RE =
  /^(?:\.\.\/)+src(?:\/|$)|^(?:\.\.\/)*(?:apps\/desktop\/src|packages\/vela\/src)(?:\/|$)/

const RELATIVE_SRC_LITERAL_RE =
  /^src\/(?:main|renderer|shared|bridge|styles|preload|cli|daemon|db|driver|lark|providers|runtime)(?:\/|$)/

const COMPOSED_REPO_SRC_RE =
  /^(?:\.\.\/)*(?:(?:apps\/[^/]+|packages\/[^/]+)\/)?src(?:\/|$)/

function isComposedRepoSrc(raw: string): boolean {
  const normalized = raw.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
  return COMPOSED_REPO_SRC_RE.test(normalized)
}

const FS_READ_HINT_RE = /\b(?:readFileSync|readFile|Bun\.file)\b/

const REPO_SRC_HINT_RE =
  /(?:\.\.\/)+src(?:\/|['"`])|(?:apps\/desktop\/src|packages\/vela\/src)(?:\/|['"`])|['"`]src(?:\/|['"`])/

const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises'])
const PATH_MODULES = new Set(['path', 'node:path'])
const URL_MODULES = new Set(['url', 'node:url'])

function uniqueStringArray() {
  return z
    .array(z.string().min(1))
    .refine((items) => new Set(items).size === items.length, {
      message: 'Ratchet array contains duplicate entries',
    })
}

function ceilingRecord() {
  return z.record(z.string().min(1), z.number().int().gt(TEST_LINE_LIMIT))
}

const RATCHET_SCHEMA = z
  .object({
    version: z.literal(1),
    dedicatedContractTests: uniqueStringArray(),
    legacySliceNamedTests: uniqueStringArray(),
    inFlightSliceNamedTests: uniqueStringArray().default([]),
    oversizedTestCeilings: ceilingRecord(),
    inFlightOversizedTestCeilings: ceilingRecord().default({}),
    legacyInlineStaticGuardTests: uniqueStringArray(),
    legacySourceReadTests: uniqueStringArray(),
    bunSleepCeiling: z.number().int().nonnegative().default(0),
  })
  .strict()

export type TestHygieneRatchet = z.infer<typeof RATCHET_SCHEMA>

interface ExprClass {
  isRepoBase: boolean
  isRelSrc: boolean
  isRepoSrc: boolean
}

const NONE_CLASS: ExprClass = {
  isRepoBase: false,
  isRelSrc: false,
  isRepoSrc: false,
}

interface LexicalScope {
  parent: LexicalScope | null
  declared: Set<string>
  repoBaseVars: Set<string>
  relSrcVars: Set<string>
  repoSrcVars: Set<string>
  wrappers: Map<string, WrapperReadEffect[]>
}

interface FileImports {
  fsReadFns: Set<string>
  fsNamespaces: Set<string>
  readdirFns: Set<string>
  pathJoinFns: Set<string>
  dirnameFns: Set<string>
  pathNamespaces: Set<string>
  fileUrlToPathFns: Set<string>
  hasTokensJsonImport: boolean
}

interface WrapperReadEffect {
  paramIdx: number
  triggersOnRepoSrc: boolean
  triggersOnRelSrc: boolean
}

function countLines(source: string): number {
  const newlines = source.split('\n').length - 1
  return source.endsWith('\n') ? newlines : newlines + 1
}

/** Counts actual `Bun.sleep(...)` call expressions via TS AST (ignoring comments and strings). */
export function countBunSleepCalls(
  relPath: string,
  sourceText: string,
): number {
  if (!sourceText.includes('Bun.sleep')) return 0
  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  )
  let count = 0
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Bun' &&
      node.expression.name.text === 'sleep'
    ) {
      count++
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return count
}

export function isSliceOrRoundNamedSpec(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  if (!SPEC_FILE_RE.test(normalized)) return false
  const stripped = normalized.replace(TEST_ROOT_PREFIX_RE, '')
  return SLICE_OR_ROUND_NAME_RE.test(stripped)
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

function createScope(parent: LexicalScope | null): LexicalScope {
  return {
    parent,
    declared: new Set(),
    repoBaseVars: new Set(),
    relSrcVars: new Set(),
    repoSrcVars: new Set(),
    wrappers: new Map(),
  }
}

function bindInScope(
  scope: LexicalScope,
  name: ts.BindingName,
  cls: ExprClass,
): void {
  if (ts.isIdentifier(name)) {
    const id = name.text
    scope.declared.add(id)
    scope.wrappers.delete(id)
    if (cls.isRepoBase) scope.repoBaseVars.add(id)
    else scope.repoBaseVars.delete(id)
    if (cls.isRelSrc) scope.relSrcVars.add(id)
    else scope.relSrcVars.delete(id)
    if (cls.isRepoSrc) scope.repoSrcVars.add(id)
    else scope.repoSrcVars.delete(id)
    return
  }
  for (const elem of name.elements) {
    if (ts.isBindingElement(elem)) bindInScope(scope, elem.name, cls)
  }
}

function setWrapperInScope(
  scope: LexicalScope,
  name: string,
  effects: WrapperReadEffect[],
): void {
  scope.declared.add(name)
  if (effects.length > 0) scope.wrappers.set(name, effects)
  else scope.wrappers.delete(name)
}

function lookupWrapperInScope(
  scope: LexicalScope | null,
  name: string,
): WrapperReadEffect[] | undefined {
  let cur = scope
  while (cur) {
    if (cur.wrappers.has(name)) return cur.wrappers.get(name)
    if (cur.declared.has(name)) return undefined
    cur = cur.parent
  }
  return undefined
}

function lookupInScope(scope: LexicalScope | null, name: string): ExprClass {
  let cur = scope
  while (cur) {
    if (cur.declared.has(name)) {
      return {
        isRepoBase: cur.repoBaseVars.has(name),
        isRelSrc: cur.relSrcVars.has(name),
        isRepoSrc: cur.repoSrcVars.has(name),
      }
    }
    cur = cur.parent
  }
  return NONE_CLASS
}

function collectImports(sf: ts.SourceFile): FileImports {
  const imports: FileImports = {
    fsReadFns: new Set(['readFileSync', 'readFile']),
    fsNamespaces: new Set(['fs', 'fsp', 'fsPromises']),
    readdirFns: new Set(['readdirSync', 'readdir']),
    pathJoinFns: new Set(['join', 'resolve']),
    dirnameFns: new Set(['dirname']),
    pathNamespaces: new Set(['path']),
    fileUrlToPathFns: new Set(['fileURLToPath']),
    hasTokensJsonImport: false,
  }
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !isStringLit(stmt.moduleSpecifier)) {
      continue
    }
    const spec = stmt.moduleSpecifier.text
    if (spec.includes('tokens.json')) imports.hasTokensJsonImport = true
    const clause = stmt.importClause
    if (!clause) continue
    if (FS_MODULES.has(spec)) {
      if (clause.name) imports.fsNamespaces.add(clause.name.text)
      const bindings = clause.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) {
        imports.fsNamespaces.add(bindings.name.text)
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const orig = (el.propertyName ?? el.name).text
          const local = el.name.text
          if (orig === 'readFileSync' || orig === 'readFile') {
            imports.fsReadFns.add(local)
          } else if (orig === 'readdirSync' || orig === 'readdir') {
            imports.readdirFns.add(local)
          } else if (orig === 'promises') {
            imports.fsNamespaces.add(local)
          }
        }
      }
    } else if (PATH_MODULES.has(spec)) {
      if (clause.name) imports.pathNamespaces.add(clause.name.text)
      const bindings = clause.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) {
        imports.pathNamespaces.add(bindings.name.text)
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const orig = (el.propertyName ?? el.name).text
          const local = el.name.text
          if (orig === 'join' || orig === 'resolve') {
            imports.pathJoinFns.add(local)
          } else if (orig === 'dirname') {
            imports.dirnameFns.add(local)
          }
        }
      }
    } else if (URL_MODULES.has(spec)) {
      const bindings = clause.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const orig = (el.propertyName ?? el.name).text
          if (orig === 'fileURLToPath') {
            imports.fileUrlToPathFns.add(el.name.text)
          }
        }
      }
    }
  }
  return imports
}

function isDirectFsReadCallee(
  expr: ts.Expression,
  imports: FileImports,
  sf: ts.SourceFile,
): boolean {
  if (ts.isIdentifier(expr)) return imports.fsReadFns.has(expr.text)
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text
    const obj = expr.expression.getText(sf)
    if (obj === 'Bun' && prop === 'file') return true
    if (prop === 'readFileSync' || prop === 'readFile') {
      if (imports.fsNamespaces.has(obj)) return true
      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === 'promises' &&
        imports.fsNamespaces.has(expr.expression.expression.getText(sf))
      ) {
        return true
      }
    }
  }
  return false
}

function isPathJoinCallee(
  expr: ts.Expression,
  imports: FileImports,
  sf: ts.SourceFile,
): boolean {
  if (ts.isIdentifier(expr)) return imports.pathJoinFns.has(expr.text)
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text
    return (
      (prop === 'join' || prop === 'resolve') &&
      imports.pathNamespaces.has(expr.expression.getText(sf))
    )
  }
  return false
}

function isDirnameCallee(
  expr: ts.Expression,
  imports: FileImports,
  sf: ts.SourceFile,
): boolean {
  if (ts.isIdentifier(expr)) return imports.dirnameFns.has(expr.text)
  if (ts.isPropertyAccessExpression(expr)) {
    return (
      expr.name.text === 'dirname' &&
      imports.pathNamespaces.has(expr.expression.getText(sf))
    )
  }
  return false
}

function isReaddirCallee(
  expr: ts.Expression,
  imports: FileImports,
  sf: ts.SourceFile,
): boolean {
  if (ts.isIdentifier(expr)) return imports.readdirFns.has(expr.text)
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text
    const obj = expr.expression.getText(sf)
    if (prop === 'readdirSync' || prop === 'readdir') {
      if (imports.fsNamespaces.has(obj)) return true
      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === 'promises' &&
        imports.fsNamespaces.has(expr.expression.expression.getText(sf))
      ) {
        return true
      }
    }
  }
  return false
}

function isRepoBaseMetaExpr(node: ts.Expression, sf: ts.SourceFile): boolean {
  if (ts.isIdentifier(node)) return node.text === '__dirname'
  const text = node.getText(sf)
  return (
    text === 'import.meta.dir' ||
    text === 'import.meta.dirname' ||
    text === 'import.meta.url' ||
    text === 'process.cwd()'
  )
}

function classifyLiteral(text: string): ExprClass {
  if (ANCHORED_SRC_LITERAL_RE.test(text)) {
    return { isRepoBase: false, isRelSrc: true, isRepoSrc: true }
  }
  if (RELATIVE_SRC_LITERAL_RE.test(text)) {
    return { isRepoBase: false, isRelSrc: true, isRepoSrc: false }
  }
  return NONE_CLASS
}

function classifyExpr(
  node: ts.Expression,
  scope: LexicalScope,
  imports: FileImports,
  sf: ts.SourceFile,
): ExprClass {
  if (isDynamicImport(node)) return NONE_CLASS
  if (
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isAwaitExpression(node)
  ) {
    return classifyExpr(node.expression, scope, imports, sf)
  }
  if (isRepoBaseMetaExpr(node, sf)) {
    return { isRepoBase: true, isRelSrc: false, isRepoSrc: false }
  }
  if (ts.isIdentifier(node)) return lookupInScope(scope, node.text)
  if (isStringLit(node)) return classifyLiteral(node.text)

  if (ts.isTemplateExpression(node)) {
    if (node.head.text.includes('\n')) return NONE_CLASS
    let isRepoBase = false
    let isRelSrc = false
    let isRepoSrc = false
    let raw = node.head.text
    let tailAfterBase = ''
    let sawLeadingBase = false
    for (let i = 0; i < node.templateSpans.length; i++) {
      const span = node.templateSpans[i]!
      if (span.literal.text.includes('\n')) return NONE_CLASS
      const sub = classifyExpr(span.expression, scope, imports, sf)
      if (i === 0 && node.head.text === '' && sub.isRepoBase) {
        sawLeadingBase = true
        tailAfterBase = span.literal.text
      } else if (sawLeadingBase) {
        tailAfterBase += `x${span.literal.text}`
      }
      isRepoBase ||= sub.isRepoBase
      isRelSrc ||= sub.isRelSrc
      isRepoSrc ||= sub.isRepoSrc
      raw += `x${span.literal.text}`
    }
    const litCls = classifyLiteral(raw)
    if (
      isRepoBase &&
      (isRelSrc || (sawLeadingBase && isComposedRepoSrc(tailAfterBase)))
    ) {
      return { isRepoBase: true, isRelSrc: true, isRepoSrc: true }
    }
    return {
      isRepoBase,
      isRelSrc: isRelSrc || litCls.isRelSrc,
      isRepoSrc: isRepoSrc || litCls.isRepoSrc,
    }
  }

  if (ts.isArrayLiteralExpression(node)) {
    let isRepoBase = false
    let isRelSrc = false
    let isRepoSrc = false
    for (const elem of node.elements) {
      const inner = ts.isSpreadElement(elem) ? elem.expression : elem
      const sub = classifyExpr(inner, scope, imports, sf)
      isRepoBase ||= sub.isRepoBase
      isRelSrc ||= sub.isRelSrc
      isRepoSrc ||= sub.isRepoSrc
    }
    return { isRepoBase, isRelSrc, isRepoSrc }
  }

  if (
    ts.isNewExpression(node) &&
    node.expression.getText(sf) === 'URL' &&
    node.arguments &&
    node.arguments.length >= 1
  ) {
    const first = classifyExpr(node.arguments[0]!, scope, imports, sf)
    const base = node.arguments[1]
      ? classifyExpr(node.arguments[1], scope, imports, sf)
      : NONE_CLASS
    const hasSrc =
      first.isRepoSrc ||
      first.isRelSrc ||
      (isStringLit(node.arguments[0]!) &&
        isComposedRepoSrc(node.arguments[0]!.text))
    if (base.isRepoBase && hasSrc) {
      return { isRepoBase: true, isRelSrc: true, isRepoSrc: true }
    }
    if (base.isRepoBase) {
      return { isRepoBase: true, isRelSrc: false, isRepoSrc: false }
    }
    return first
  }

  if (ts.isCallExpression(node)) {
    if (
      ts.isIdentifier(node.expression) &&
      imports.fileUrlToPathFns.has(node.expression.text) &&
      node.arguments[0]
    ) {
      return classifyExpr(node.arguments[0], scope, imports, sf)
    }
    if (isDirnameCallee(node.expression, imports, sf) && node.arguments[0]) {
      const argCls = classifyExpr(node.arguments[0], scope, imports, sf)
      if (argCls.isRepoBase || argCls.isRepoSrc) {
        return { isRepoBase: true, isRelSrc: false, isRepoSrc: false }
      }
      return NONE_CLASS
    }
    if (isReaddirCallee(node.expression, imports, sf) && node.arguments[0]) {
      return classifyExpr(node.arguments[0], scope, imports, sf)
    }
    if (isPathJoinCallee(node.expression, imports, sf)) {
      return classifyPathJoin(node.arguments, scope, imports, sf)
    }
    if (ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      const receiver = classifyExpr(
        node.expression.expression,
        scope,
        imports,
        sf,
      )
      if (method === 'filter' || method === 'slice' || method === 'concat') {
        if (method === 'concat') {
          let isRelSrc = receiver.isRelSrc
          let isRepoSrc = receiver.isRepoSrc
          for (const arg of node.arguments) {
            const sub = classifyExpr(arg, scope, imports, sf)
            isRelSrc ||= sub.isRelSrc
            isRepoSrc ||= sub.isRepoSrc
          }
          return { isRepoBase: false, isRelSrc, isRepoSrc }
        }
        return receiver
      }
      if (
        (method === 'map' || method === 'flatMap') &&
        node.arguments[0] &&
        (ts.isArrowFunction(node.arguments[0]) ||
          ts.isFunctionExpression(node.arguments[0]))
      ) {
        const cb = node.arguments[0]
        const cbScope = createScope(scope)
        const firstParam = cb.parameters[0]
        if (firstParam) bindInScope(cbScope, firstParam.name, receiver)
        if (!ts.isBlock(cb.body)) {
          return classifyExpr(cb.body, cbScope, imports, sf)
        }
        for (const stmt of cb.body.statements) {
          if (ts.isReturnStatement(stmt) && stmt.expression) {
            return classifyExpr(stmt.expression, cbScope, imports, sf)
          }
        }
        return receiver
      }
    }
  }

  return NONE_CLASS
}

function classifyPathJoin(
  args: ts.NodeArray<ts.Expression>,
  scope: LexicalScope,
  imports: FileImports,
  sf: ts.SourceFile,
): ExprClass {
  if (args.length === 0) return NONE_CLASS
  const argClasses = args.map((arg) => classifyExpr(arg, scope, imports, sf))
  const first = argClasses[0]!
  const firstArg = args[0]!

  if (first.isRepoSrc) {
    return { isRepoBase: false, isRelSrc: true, isRepoSrc: true }
  }

  const firstIsLiteral = isStringLit(firstArg)
  const anchoredToRepo = first.isRepoBase
  const anchoredToNonRepo =
    !anchoredToRepo && !firstIsLiteral && !first.isRelSrc && !first.isRepoSrc

  if (anchoredToNonRepo) {
    return NONE_CLASS
  }

  const stringSegments: string[] = []
  let anyTailRelSrc = false
  let anyTailRepoSrc = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const cls = argClasses[i]!
    if (isStringLit(arg)) {
      stringSegments.push(arg.text.replace(/^\/+|\/+$/g, ''))
    }
    if (i > 0) {
      anyTailRelSrc ||= cls.isRelSrc
      anyTailRepoSrc ||= cls.isRepoSrc
    }
  }

  const composed = stringSegments.filter(Boolean).join('/')
  const composedIsAnchoredSrc = ANCHORED_SRC_LITERAL_RE.test(composed)
  const composedIsRelSrc = RELATIVE_SRC_LITERAL_RE.test(composed)
  const composedHasSrc = isComposedRepoSrc(composed)

  if (anchoredToRepo) {
    if (
      anyTailRepoSrc ||
      anyTailRelSrc ||
      composedIsAnchoredSrc ||
      composedIsRelSrc ||
      composedHasSrc
    ) {
      return { isRepoBase: true, isRelSrc: true, isRepoSrc: true }
    }
    return { isRepoBase: true, isRelSrc: false, isRepoSrc: false }
  }

  if (
    composedIsAnchoredSrc ||
    composedIsRelSrc ||
    first.isRelSrc ||
    anyTailRelSrc ||
    anyTailRepoSrc
  ) {
    return {
      isRepoBase: false,
      isRelSrc: true,
      isRepoSrc: false,
    }
  }
  return NONE_CLASS
}

interface ScanState {
  readsRepoSrc: boolean
  inlineStaticGuard: boolean
  hasTokensJson: boolean
}

interface BlockSignals {
  readsRepoSrc: boolean
  hasLineCapAssertion: boolean
  hasLineSplitCount: boolean
  hasLessThanAssertion: boolean
  hasCssVarScan: boolean
}

function emptySignals(): BlockSignals {
  return {
    readsRepoSrc: false,
    hasLineCapAssertion: false,
    hasLineSplitCount: false,
    hasLessThanAssertion: false,
    hasCssVarScan: false,
  }
}

function mergeSignals(target: BlockSignals, child: BlockSignals): void {
  target.readsRepoSrc ||= child.readsRepoSrc
  target.hasLineCapAssertion ||= child.hasLineCapAssertion
  target.hasLineSplitCount ||= child.hasLineSplitCount
  target.hasLessThanAssertion ||= child.hasLessThanAssertion
  target.hasCssVarScan ||= child.hasCssVarScan
}

function isDirectRepoSrcReadArg(
  arg: ts.Expression,
  scope: LexicalScope,
  imports: FileImports,
  sf: ts.SourceFile,
): boolean {
  const cls = classifyExpr(arg, scope, imports, sf)
  if (cls.isRepoSrc) return true
  if (isStringLit(arg) && cls.isRelSrc) return true
  return false
}

function analyzeFunctionWrapper(
  fn: ts.FunctionLikeDeclaration,
  outerScope: LexicalScope,
  imports: FileImports,
  sf: ts.SourceFile,
): WrapperReadEffect[] {
  if (!fn.body) return []
  const effects: WrapperReadEffect[] = []
  fn.parameters.forEach((param, idx) => {
    if (!ts.isIdentifier(param.name)) return
    const runProbe = (seed: ExprClass): boolean => {
      const fnScope = createScope(outerScope)
      for (const p of fn.parameters) bindInScope(fnScope, p.name, NONE_CLASS)
      bindInScope(fnScope, param.name, seed)
      const signals = emptySignals()
      const state: ScanState = {
        readsRepoSrc: false,
        inlineStaticGuard: false,
        hasTokensJson: imports.hasTokensJsonImport,
      }
      walkNode(fn.body!, fnScope, imports, sf, signals, state)
      return signals.readsRepoSrc
    }
    const triggersOnRepoSrc = runProbe({
      isRepoBase: false,
      isRelSrc: true,
      isRepoSrc: true,
    })
    const triggersOnRelSrc = runProbe({
      isRepoBase: false,
      isRelSrc: true,
      isRepoSrc: false,
    })
    if (triggersOnRepoSrc || triggersOnRelSrc) {
      effects.push({ paramIdx: idx, triggersOnRepoSrc, triggersOnRelSrc })
    }
  })
  return effects
}

function recordStaticSignals(
  node: ts.Node,
  sf: ts.SourceFile,
  signals: BlockSignals,
  state: ScanState,
): void {
  if (isStringLit(node) && node.text.includes('tokens.json')) {
    state.hasTokensJson = true
  }
  if (ts.isRegularExpressionLiteral(node) && /var\\?\(/.test(node.text)) {
    signals.hasCssVarScan = true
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
    signals.hasLineSplitCount = true
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText(sf)
    if (
      callee.endsWith('.toBeLessThanOrEqual') ||
      callee.endsWith('.toBeLessThan')
    ) {
      signals.hasLessThanAssertion = true
      if (
        callee.endsWith('.toBeLessThanOrEqual') &&
        node.arguments.length === 1 &&
        node.arguments[0]!.getText(sf) === '800'
      ) {
        signals.hasLineCapAssertion = true
      }
    }
  }
}

function walkNode(
  node: ts.Node,
  scope: LexicalScope,
  imports: FileImports,
  sf: ts.SourceFile,
  signals: BlockSignals,
  state: ScanState,
): void {
  if (
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node) ||
    isDynamicImport(node)
  ) {
    return
  }

  recordStaticSignals(node, sf, signals, state)

  if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
    const childScope = createScope(scope)
    ts.forEachChild(node, (child) =>
      walkNode(child, childScope, imports, sf, signals, state),
    )
    return
  }

  if (ts.isForOfStatement(node)) {
    const childScope = createScope(scope)
    const iterCls = classifyExpr(node.expression, scope, imports, sf)
    if (ts.isVariableDeclarationList(node.initializer)) {
      for (const decl of node.initializer.declarations) {
        bindInScope(childScope, decl.name, iterCls)
      }
    }
    walkNode(node.expression, scope, imports, sf, signals, state)
    walkNode(node.statement, childScope, imports, sf, signals, state)
    return
  }

  if (ts.isVariableDeclaration(node)) {
    const cls = node.initializer
      ? classifyExpr(node.initializer, scope, imports, sf)
      : NONE_CLASS
    bindInScope(scope, node.name, cls)
    if (
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      const effects = analyzeFunctionWrapper(
        node.initializer,
        scope,
        imports,
        sf,
      )
      setWrapperInScope(scope, node.name.text, effects)
    }
    if (node.initializer) {
      walkNode(node.initializer, scope, imports, sf, signals, state)
    }
    return
  }

  if (ts.isFunctionDeclaration(node) && node.name) {
    const effects = analyzeFunctionWrapper(node, scope, imports, sf)
    setWrapperInScope(scope, node.name.text, effects)
    if (node.body) {
      const fnScope = createScope(scope)
      for (const p of node.parameters) bindInScope(fnScope, p.name, NONE_CLASS)
      walkNode(node.body, fnScope, imports, sf, signals, state)
    }
    return
  }

  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const fnScope = createScope(scope)
    for (const p of node.parameters) bindInScope(fnScope, p.name, NONE_CLASS)
    const isTestCallback =
      ts.isCallExpression(node.parent) &&
      ts.isIdentifier(node.parent.expression) &&
      (node.parent.expression.text === 'test' ||
        node.parent.expression.text === 'it')
    if (isTestCallback) {
      const localSignals = emptySignals()
      walkNode(node.body, fnScope, imports, sf, localSignals, state)
      if (localSignals.readsRepoSrc) {
        state.readsRepoSrc = true
        const inlineLine =
          localSignals.hasLineCapAssertion ||
          (localSignals.hasLineSplitCount && localSignals.hasLessThanAssertion)
        const inlineTok = state.hasTokensJson && localSignals.hasCssVarScan
        if (inlineLine || inlineTok) state.inlineStaticGuard = true
      }
      return
    }
    walkNode(node.body, fnScope, imports, sf, signals, state)
    return
  }

  if (ts.isCallExpression(node)) {
    if (
      isDirectFsReadCallee(node.expression, imports, sf) &&
      node.arguments[0]
    ) {
      if (isDirectRepoSrcReadArg(node.arguments[0], scope, imports, sf)) {
        signals.readsRepoSrc = true
        state.readsRepoSrc = true
      }
    } else if (ts.isIdentifier(node.expression)) {
      const effects = lookupWrapperInScope(scope, node.expression.text)
      if (effects) {
        for (const eff of effects) {
          const arg = node.arguments[eff.paramIdx]
          if (!arg) continue
          const argCls = classifyExpr(arg, scope, imports, sf)
          if (
            (eff.triggersOnRepoSrc &&
              (argCls.isRepoSrc || (isStringLit(arg) && argCls.isRelSrc))) ||
            (eff.triggersOnRelSrc && argCls.isRelSrc)
          ) {
            signals.readsRepoSrc = true
            state.readsRepoSrc = true
          }
        }
      }
    }
  }

  ts.forEachChild(node, (child) =>
    walkNode(child, scope, imports, sf, signals, state),
  )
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
  const imports = collectImports(sf)
  const rootScope = createScope(null)
  const rootSignals = emptySignals()
  const state: ScanState = {
    readsRepoSrc: false,
    inlineStaticGuard: false,
    hasTokensJson: imports.hasTokensJsonImport,
  }

  // First register top-level constants and helper wrappers so hoisted function calls work.
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const cls = decl.initializer
          ? classifyExpr(decl.initializer, rootScope, imports, sf)
          : NONE_CLASS
        bindInScope(rootScope, decl.name, cls)
      }
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        const effects = analyzeFunctionWrapper(stmt, rootScope, imports, sf)
        setWrapperInScope(rootScope, stmt.name.text, effects)
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) ||
              ts.isFunctionExpression(decl.initializer))
          ) {
            const effects = analyzeFunctionWrapper(
              decl.initializer,
              rootScope,
              imports,
              sf,
            )
            setWrapperInScope(rootScope, decl.name.text, effects)
          }
        }
      }
    }
  }

  for (const stmt of sf.statements) {
    const stmtSignals = emptySignals()
    walkNode(stmt, rootScope, imports, sf, stmtSignals, state)
    mergeSignals(rootSignals, stmtSignals)
  }

  if (rootSignals.readsRepoSrc) {
    const inlineLine =
      rootSignals.hasLineCapAssertion ||
      (rootSignals.hasLineSplitCount && rootSignals.hasLessThanAssertion)
    const inlineTok = state.hasTokensJson && rootSignals.hasCssVarScan
    if (inlineLine || inlineTok) state.inlineStaticGuard = true
  }

  return {
    inlineStaticGuard: state.inlineStaticGuard,
    readsRepoSrc: state.readsRepoSrc,
  }
}

function discoverTestRoots(
  root: string,
): Array<{ dir: string; includeSupport: boolean }> {
  const roots: Array<{ dir: string; includeSupport: boolean }> = []
  const packagesDir = join(root, 'packages')
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const testDir = `packages/${entry.name}/test`
      if (existsSync(join(root, testDir))) {
        roots.push({ dir: testDir, includeSupport: true })
      }
    }
  }
  roots.push(
    { dir: 'apps/desktop/test', includeSupport: true },
    { dir: 'test', includeSupport: true },
    { dir: 'scripts', includeSupport: false },
  )
  return roots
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
  const ratchet = ratchetOverride
    ? RATCHET_SCHEMA.parse(ratchetOverride)
    : loadRatchet(root)
  const contractTests = new Set(ratchet.dedicatedContractTests)
  const legacySliceNames = new Set(ratchet.legacySliceNamedTests)
  const allowedSliceNames = new Set([
    ...ratchet.legacySliceNamedTests,
    ...ratchet.inFlightSliceNamedTests,
  ])
  const ceilings: Record<string, number> = {
    ...ratchet.inFlightOversizedTestCeilings,
    ...ratchet.oversizedTestCeilings,
  }
  const allowedInlineStatic = new Set(ratchet.legacyInlineStaticGuardTests)
  const allowedSourceReads = new Set(ratchet.legacySourceReadTests)
  const errors: string[] = []

  for (const rel of ratchet.inFlightSliceNamedTests) {
    if (legacySliceNames.has(rel)) {
      errors.push(
        `${rel}: listed in both legacySliceNamedTests and inFlightSliceNamedTests; keep each path in at most one list`,
      )
    }
  }
  for (const rel of Object.keys(ratchet.inFlightOversizedTestCeilings)) {
    if (Object.hasOwn(ratchet.oversizedTestCeilings, rel)) {
      errors.push(
        `${rel}: listed in both oversizedTestCeilings and inFlightOversizedTestCeilings; keep each path in at most one record`,
      )
    }
  }

  const seenAllFiles = new Set<string>()
  const seenSpecFiles = new Set<string>()
  const fileLines = new Map<string, number>()
  const bunSleepByFile = new Map<string, number>()
  let bunSleepTotal = 0
  const specAnalysis = new Map<
    string,
    { inlineStaticGuard: boolean; readsRepoSrc: boolean }
  >()

  for (const { dir, includeSupport } of discoverTestRoots(root)) {
    const absBase = join(root, dir)
    if (!existsSync(absBase)) continue
    for await (const file of new Glob('**/*.{ts,tsx,js,mjs,cjs,mts,cts}').scan(
      absBase,
    )) {
      if (file.endsWith('.d.ts')) continue
      const rel = `${dir}/${file}`.replaceAll('\\', '/')
      const isSpec = SPEC_FILE_RE.test(rel)
      if (!includeSupport && !isSpec) continue

      const sourceText = readFileSync(join(absBase, file), 'utf8')
      const lines = countLines(sourceText)
      seenAllFiles.add(rel)
      fileLines.set(rel, lines)
      const sleepCount = countBunSleepCalls(rel, sourceText)
      if (sleepCount > 0) {
        bunSleepTotal += sleepCount
        bunSleepByFile.set(rel, sleepCount)
      }
      const ceiling = ceilings[rel] ?? TEST_LINE_LIMIT
      if (lines > ceiling) {
        errors.push(
          ceiling === TEST_LINE_LIMIT
            ? `${rel}: ${lines} lines exceeds the ${TEST_LINE_LIMIT}-line test file limit (split by domain or extract shared fixtures)`
            : `${rel}: ${lines} lines exceeds its grandfathered ceiling of ${ceiling} (ceilings only come down)`,
        )
      }

      if (!isSpec) continue
      seenSpecFiles.add(rel)

      if (isSliceOrRoundNamedSpec(rel) && !allowedSliceNames.has(rel)) {
        errors.push(
          `${rel}: test filename uses a PR slice/wave/review-round/ticket label; name tests by domain module and extend existing domain suites`,
        )
      }

      if (contractTests.has(rel)) continue

      const analysis = analyzeTestSource(rel, sourceText)
      specAnalysis.set(rel, analysis)
      if (analysis.inlineStaticGuard) {
        if (!allowedInlineStatic.has(rel)) {
          errors.push(
            `${rel}: duplicates global static guardrails (<=800 lines or tokens.json scan); rely on scripts/quality-check.ts and apps/desktop/scripts/check.ts`,
          )
        }
      } else if (analysis.readsRepoSrc && !allowedSourceReads.has(rel)) {
        errors.push(
          `${rel}: reads production src/ files as raw text inside a behavioral test; assert exported behavior, rendered output, or runtime state instead`,
        )
      }
    }
  }

  // Strict stale-allowlist fail-closed enforcement: allowlists and ceilings only come down.
  for (const rel of ratchet.dedicatedContractTests) {
    if (!seenSpecFiles.has(rel)) {
      errors.push(
        `${rel}: stale dedicatedContractTests entry in scripts/test-hygiene-ratchet.json (file not found; remove it)`,
      )
    }
  }

  for (const [listName, entries] of [
    ['legacySliceNamedTests', ratchet.legacySliceNamedTests],
    ['inFlightSliceNamedTests', ratchet.inFlightSliceNamedTests],
  ] as const) {
    for (const rel of entries) {
      if (!seenSpecFiles.has(rel)) {
        errors.push(
          `${rel}: stale ${listName} entry in scripts/test-hygiene-ratchet.json (file not found; remove it)`,
        )
      } else if (!isSliceOrRoundNamedSpec(rel)) {
        errors.push(
          `${rel}: stale ${listName} entry in scripts/test-hygiene-ratchet.json (filename is already domain-named; remove it)`,
        )
      }
    }
  }

  for (const [recordName, record] of [
    ['oversizedTestCeilings', ratchet.oversizedTestCeilings],
    ['inFlightOversizedTestCeilings', ratchet.inFlightOversizedTestCeilings],
  ] as const) {
    for (const [rel, ceiling] of Object.entries(record)) {
      if (!seenAllFiles.has(rel)) {
        errors.push(
          `${rel}: stale ${recordName} entry in scripts/test-hygiene-ratchet.json (file not found; remove it)`,
        )
        continue
      }
      const lines = fileLines.get(rel)!
      if (lines <= TEST_LINE_LIMIT) {
        errors.push(
          `${rel}: ${lines} lines is now within the ${TEST_LINE_LIMIT}-line limit; remove from ${recordName} in scripts/test-hygiene-ratchet.json`,
        )
      } else if (lines < ceiling) {
        errors.push(
          `${rel}: ${lines} lines, ${ceiling - lines} under its ceiling of ${ceiling}; lower ${recordName} in scripts/test-hygiene-ratchet.json to ${lines}`,
        )
      }
    }
  }

  for (const rel of ratchet.legacyInlineStaticGuardTests) {
    if (!seenSpecFiles.has(rel)) {
      errors.push(
        `${rel}: stale legacyInlineStaticGuardTests entry in scripts/test-hygiene-ratchet.json (file not found; remove it)`,
      )
    } else if (contractTests.has(rel)) {
      errors.push(
        `${rel}: listed in both dedicatedContractTests and legacyInlineStaticGuardTests; remove from legacyInlineStaticGuardTests`,
      )
    } else if (!specAnalysis.get(rel)?.inlineStaticGuard) {
      errors.push(
        `${rel}: no longer duplicates inline static guardrails; remove from legacyInlineStaticGuardTests in scripts/test-hygiene-ratchet.json`,
      )
    }
  }

  for (const rel of ratchet.legacySourceReadTests) {
    if (!seenSpecFiles.has(rel)) {
      errors.push(
        `${rel}: stale legacySourceReadTests entry in scripts/test-hygiene-ratchet.json (file not found; remove it)`,
      )
    } else if (contractTests.has(rel)) {
      errors.push(
        `${rel}: listed in both dedicatedContractTests and legacySourceReadTests; remove from legacySourceReadTests`,
      )
    } else {
      const analysis = specAnalysis.get(rel)
      if (!analysis || analysis.inlineStaticGuard || !analysis.readsRepoSrc) {
        errors.push(
          `${rel}: no longer reads production src/ text; remove from legacySourceReadTests in scripts/test-hygiene-ratchet.json`,
        )
      }
    }
  }

  if (bunSleepTotal > ratchet.bunSleepCeiling) {
    const topOffenders = [...bunSleepByFile.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([path, count]) => `${path}:${count}`)
      .join(', ')
    errors.push(
      `Bun.sleep() calls across tests: ${bunSleepTotal} exceeds ceiling of ${ratchet.bunSleepCeiling} (top files: ${topOffenders}). Wait on observable conditions with deadlines instead of adding fixed Bun.sleep() calls; bunSleepCeiling in scripts/test-hygiene-ratchet.json only comes down`,
    )
  } else if (bunSleepTotal < ratchet.bunSleepCeiling) {
    errors.push(
      `Bun.sleep() calls across tests: ${bunSleepTotal}, ${ratchet.bunSleepCeiling - bunSleepTotal} under its ceiling of ${ratchet.bunSleepCeiling}; lower bunSleepCeiling in scripts/test-hygiene-ratchet.json to ${bunSleepTotal}`,
    )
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
