/**
 * AST anti-regression guardrail blocking `hc` CLI subprocess spawns in
 * Desktop `src/main/` and `src/bridge/`.
 *
 * - Layer A (zero allowlist): rejects any main/bridge TypeScript call expression
 *   that spawns `hc` / `hc.exe` via `child_process` (`execFile*`, `spawn*`,
 *   `exec*`, `promisify(...)` wrappers, or local exec/spawn helpers).
 * - Layer B (minimal justified allowlist): rejects embedded `execFile*`/`spawn*('hc', ...)`
 *   snippets in string/template literals outside the two out-of-process CLI hook/extension
 *   template files whose primary path talks directly to `HC_TERMINAL_SOCKET` / `HC_SOCKET`.
 */

import ts from 'typescript'

const CHILD_PROCESS_SPECIFIERS = new Set([
  'child_process',
  'node:child_process',
])
const ARGV_SPAWN_METHODS = new Set([
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
])
const SHELL_EXEC_METHODS = new Set(['exec', 'execSync'])
const ALL_SPAWN_METHODS = new Set([
  ...ARGV_SPAWN_METHODS,
  ...SHELL_EXEC_METHODS,
])
const WRAPPER_HELPER_RE = /^(?:run)?(?:execFile|spawn)(?:Raw|Async|Sync)?$/i
const HC_BIN_RE = /^(?:.*[/\\])?hc(?:\.exe)?$/i
const HC_SHELL_CMD_RE = /(?:^|[;&|]\s*)(?:[^\s;&|]*[/\\])?hc(?:\.exe)?(?:\s|$)/i
const EMBEDDED_HC_SPAWN_RE =
  /\b(?:execFile|execFileSync|spawn|spawnSync)\s*\(\s*['"`](?:[^'"`\r\n]*[/\\])?hc(?:\.exe)?['"`]/i

/**
 * Out-of-process external CLI script templates (never executed inside Desktop main)
 * that talk directly to `HC_TERMINAL_SOCKET` / `HC_SOCKET` first and retain `hc label`
 * strictly as a graceful fallback when the socket env var is absent or unreachable.
 */
const ALLOWED_EXTERNAL_HC_FALLBACK_TEMPLATES = new Set([
  'src/main/herdr/adapters/agy/host-context-hook-scripts.ts',
  'src/main/herdr/adapters/pi/telemetry-extension.ts',
])

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  for (;;) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isAwaitExpression(cur)
    ) {
      cur = cur.expression
      continue
    }
    return cur
  }
}

function isChildProcessModuleLoad(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr)
  if (!ts.isCallExpression(inner) || inner.arguments.length !== 1) return false
  const arg = inner.arguments[0]!
  if (!ts.isStringLiteralLike(arg) || !CHILD_PROCESS_SPECIFIERS.has(arg.text)) {
    return false
  }
  return (
    inner.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(inner.expression) && inner.expression.text === 'require')
  )
}

function getBindingPropName(el: ts.BindingElement): string | undefined {
  if (el.propertyName) {
    return ts.isIdentifier(el.propertyName) ||
      ts.isStringLiteralLike(el.propertyName)
      ? el.propertyName.text
      : undefined
  }
  return ts.isIdentifier(el.name) ? el.name.text : undefined
}

function getAccessedPropertyName(
  expr: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | undefined {
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  return ts.isStringLiteralLike(expr.argumentExpression)
    ? expr.argumentExpression.text
    : undefined
}

function resolveStaticString(
  expr: ts.Expression,
  stringConsts: ReadonlyMap<string, string>,
): string | null {
  const inner = unwrapExpr(expr)
  if (ts.isStringLiteralLike(inner)) return inner.text
  if (ts.isTemplateExpression(inner)) {
    const tail = inner.templateSpans.at(-1)?.literal.text ?? ''
    if (tail) return tail
    return null
  }
  if (ts.isIdentifier(inner)) return stringConsts.get(inner.text) ?? null
  if (ts.isCallExpression(inner) && inner.arguments.length > 0) {
    const callee = unwrapExpr(inner.expression)
    const fnName = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined
    if (fnName === 'join' || fnName === 'resolve') {
      const last = inner.arguments.at(-1)!
      return resolveStaticString(last, stringConsts)
    }
  }
  return null
}

function isPromisifyCallee(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr)
  if (ts.isIdentifier(inner)) return inner.text === 'promisify'
  return ts.isPropertyAccessExpression(inner) && inner.name.text === 'promisify'
}

/**
 * Inspects a parsed TypeScript AST under `apps/desktop/src/{main,bridge}/`
 * and appends any forbidden `hc` CLI subprocess spawn errors to `errors`.
 */
export function checkHcSubprocessSpawns(
  sf: ts.SourceFile,
  relPath: string,
  errors: string[],
): void {
  if (!/\bhc(?:\.exe)?\b/i.test(sf.text)) return
  const cpNamespaces = new Set<string>()
  const argvSpawnFns = new Set<string>()
  const shellExecFns = new Set<string>()
  const moduleStringConsts = new Map<string, string>()

  const isCpNamespaceExpr = (expr: ts.Expression): boolean => {
    const inner = unwrapExpr(expr)
    return (
      (ts.isIdentifier(inner) && cpNamespaces.has(inner.text)) ||
      isChildProcessModuleLoad(inner)
    )
  }

  const classifyCpMemberExpr = (
    expr: ts.Expression,
  ): 'argv' | 'shell' | null => {
    const inner = unwrapExpr(expr)
    if (ts.isIdentifier(inner)) {
      if (argvSpawnFns.has(inner.text)) return 'argv'
      if (shellExecFns.has(inner.text)) return 'shell'
      return null
    }
    if (
      (ts.isPropertyAccessExpression(inner) ||
        ts.isElementAccessExpression(inner)) &&
      isCpNamespaceExpr(inner.expression)
    ) {
      const method = getAccessedPropertyName(inner)
      if (!method || !ALL_SPAWN_METHODS.has(method)) return null
      return SHELL_EXEC_METHODS.has(method) ? 'shell' : 'argv'
    }
    return null
  }

  const collectAliases = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      CHILD_PROCESS_SPECIFIERS.has(node.moduleSpecifier.text) &&
      node.importClause
    ) {
      if (node.importClause.name) {
        cpNamespaces.add(node.importClause.name.text)
      }
      const bindings = node.importClause.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) {
        cpNamespaces.add(bindings.name.text)
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const orig = el.propertyName?.text ?? el.name.text
          if (ARGV_SPAWN_METHODS.has(orig)) argvSpawnFns.add(el.name.text)
          else if (SHELL_EXEC_METHODS.has(orig)) shellExecFns.add(el.name.text)
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      if (ts.isIdentifier(node.name)) {
        if (isChildProcessModuleLoad(init)) {
          cpNamespaces.add(node.name.text)
        } else {
          if (
            ts.isVariableDeclarationList(node.parent) &&
            ts.isVariableStatement(node.parent.parent) &&
            ts.isSourceFile(node.parent.parent.parent)
          ) {
            const staticStr = resolveStaticString(init, moduleStringConsts)
            if (staticStr !== null) {
              moduleStringConsts.set(node.name.text, staticStr)
            }
          }
          const directKind = classifyCpMemberExpr(init)
          if (directKind === 'argv') argvSpawnFns.add(node.name.text)
          else if (directKind === 'shell') shellExecFns.add(node.name.text)
          else if (
            ts.isCallExpression(init) &&
            init.arguments.length === 1 &&
            isPromisifyCallee(init.expression)
          ) {
            const wrapped = classifyCpMemberExpr(init.arguments[0]!)
            if (wrapped === 'argv') argvSpawnFns.add(node.name.text)
            else if (wrapped === 'shell') shellExecFns.add(node.name.text)
          }
        }
      } else if (
        ts.isObjectBindingPattern(node.name) &&
        isCpNamespaceExpr(init)
      ) {
        for (const el of node.name.elements) {
          const prop = getBindingPropName(el)
          if (!prop || !ts.isIdentifier(el.name)) continue
          if (ARGV_SPAWN_METHODS.has(prop)) argvSpawnFns.add(el.name.text)
          else if (SHELL_EXEC_METHODS.has(prop)) shellExecFns.add(el.name.text)
        }
      }
    }
    ts.forEachChild(node, collectAliases)
  }

  collectAliases(sf)

  const reportMainSpawn = (node: ts.Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    errors.push(
      `${relPath}:${line + 1}: spawns 'hc' CLI subprocess; route through persistent multiplexed HerdrClient / herdrsock RPC instead`,
    )
  }

  const checkEmbeddedText = (node: ts.Node, text: string) => {
    if (ALLOWED_EXTERNAL_HC_FALLBACK_TEMPLATES.has(relPath)) return
    if (!EMBEDDED_HC_SPAWN_RE.test(text)) return
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    errors.push(
      `${relPath}:${line + 1}: embeds 'hc' CLI subprocess spawn in string/template literal; use HC_TERMINAL_SOCKET / HerdrClient RPC instead`,
    )
  }

  const visit = (node: ts.Node, scopeStrings: Map<string, string>) => {
    if (ts.isBlock(node)) {
      const childScope = new Map(scopeStrings)
      ts.forEachChild(node, (child) => visit(child, childScope))
      return
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const staticStr = resolveStaticString(node.initializer, scopeStrings)
      if (staticStr !== null) scopeStrings.set(node.name.text, staticStr)
      else scopeStrings.delete(node.name.text)
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = unwrapExpr(node.expression)
      const firstArg = node.arguments[0]!

      // Bun.spawn(['hc', ...]) / Bun.spawnSync(['hc', ...])
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(unwrapExpr(callee.expression)) &&
        (unwrapExpr(callee.expression) as ts.Identifier).text === 'Bun' &&
        (callee.name.text === 'spawn' || callee.name.text === 'spawnSync')
      ) {
        const arg0 = unwrapExpr(firstArg)
        if (ts.isArrayLiteralExpression(arg0) && arg0.elements.length > 0) {
          const bin = resolveStaticString(
            arg0.elements[0] as ts.Expression,
            scopeStrings,
          )
          if (bin && HC_BIN_RE.test(bin)) reportMainSpawn(node)
        }
      } else {
        const kind = classifyCpMemberExpr(callee)
        if (kind === 'argv') {
          const bin = resolveStaticString(firstArg, scopeStrings)
          if (bin && HC_BIN_RE.test(bin)) reportMainSpawn(node)
        } else if (kind === 'shell') {
          const cmd = resolveStaticString(firstArg, scopeStrings)
          if (cmd && HC_SHELL_CMD_RE.test(cmd)) reportMainSpawn(node)
        } else if (
          ts.isIdentifier(callee) &&
          WRAPPER_HELPER_RE.test(callee.text)
        ) {
          const bin = resolveStaticString(firstArg, scopeStrings)
          if (bin && HC_BIN_RE.test(bin)) reportMainSpawn(node)
        }
      }
    } else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      checkEmbeddedText(node, node.text)
    }
    ts.forEachChild(node, (child) => visit(child, scopeStrings))
  }

  visit(sf, new Map(moduleStringConsts))
}
