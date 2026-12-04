import { expect, test } from 'bun:test'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

/**
 * core (everything under src/ except the CLI and test tools) is an SDK other projects import:
 * it never writes to the terminal, exits the process, reads env vars, or touches readline. Output goes through events or an injected logger.
 */
const SRC = resolve(import.meta.dir, '../../packages')

/** Allowed places: the CLI, the standalone Docker guest binary entrypoint, and test tools */
const ALLOWED = [
  'vela/src/cli/',
  'vela/src/driver/execution/docker-guest.ts',
  'vela/src/testing/',
]

const FORBIDDEN: [RegExp, string][] = [
  [/\bconsole\.\w+/, 'console'],
  [/\bprocess\.(stdout|stderr)\b/, 'process.stdout/stderr'],
  [/\bprocess\.exit\b/, 'process.exit'],
  [/\bprocess\.env\b/, 'process.env'],
  [/['"]node:readline['"]/, 'node:readline'],
]

/** Strip comments so prose mentioning process.env and the like is not flagged */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/(?! vela-boundary).*$/gm, '$1')
}

function isBunModuleSpecifier(spec: string): boolean {
  return spec === 'bun' || spec.startsWith('bun:')
}

function bindingPatternDeclares(
  nameNode: ts.BindingName | undefined,
  target: string,
): boolean {
  if (!nameNode) return false
  if (ts.isIdentifier(nameNode)) return nameNode.text === target
  for (const elem of nameNode.elements) {
    if (ts.isBindingElement(elem) && bindingPatternDeclares(elem.name, target))
      return true
  }
  return false
}

function statementsDeclare(
  statements: readonly ts.Statement[],
  target: string,
): boolean {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (bindingPatternDeclares(decl.name, target)) return true
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name?.text === target
    ) {
      return true
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.name?.text === target) return true
      const bindings = stmt.importClause.namedBindings
      if (bindings) {
        if (ts.isNamespaceImport(bindings) && bindings.name.text === target)
          return true
        if (ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            if (!spec.isTypeOnly && spec.name.text === target) return true
          }
        }
      }
    }
  }
  return false
}

function hasLexicalBinding(node: ts.Node, target: string): boolean {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isSourceFile(cur) || ts.isBlock(cur) || ts.isModuleBlock(cur)) {
      if (statementsDeclare(cur.statements, target)) return true
    } else if (ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      if (statementsDeclare(cur.statements, target)) return true
    } else if (
      ts.isFunctionLike(cur) &&
      cur.parameters.some((p) => bindingPatternDeclares(p.name, target))
    ) {
      return true
    } else if (
      (ts.isFunctionExpression(cur) || ts.isClassExpression(cur)) &&
      cur.name?.text === target
    ) {
      return true
    } else if (
      (ts.isForStatement(cur) ||
        ts.isForInStatement(cur) ||
        ts.isForOfStatement(cur)) &&
      cur.initializer &&
      ts.isVariableDeclarationList(cur.initializer)
    ) {
      for (const decl of cur.initializer.declarations) {
        if (bindingPatternDeclares(decl.name, target)) return true
      }
    } else if (
      ts.isCatchClause(cur) &&
      cur.variableDeclaration &&
      bindingPatternDeclares(cur.variableDeclaration.name, target)
    ) {
      return true
    }
    cur = cur.parent
  }
  return false
}

function isGlobalObjectReceiver(expr: ts.Expression): boolean {
  const unwrapped = ts.isParenthesizedExpression(expr) ? expr.expression : expr
  return (
    ts.isIdentifier(unwrapped) &&
    (unwrapped.text === 'globalThis' || unwrapped.text === 'global') &&
    !hasLexicalBinding(unwrapped, unwrapped.text)
  )
}

function isExecutableBunIdentifier(node: ts.Identifier): boolean {
  if (hasLexicalBinding(node, 'Bun')) return false
  const parent = node.parent
  if (!parent) return true
  if (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAccessChain(parent)) &&
    parent.name === node
  ) {
    return isGlobalObjectReceiver(parent.expression)
  }
  if (ts.isQualifiedName(parent) && parent.right === node) return false
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isBindingElement(parent) ||
      ts.isParameter(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isLabeledStatement(parent) ||
      ts.isBreakOrContinueStatement(parent)) &&
    'name' in parent &&
    parent.name === node
  ) {
    return false
  }
  return true
}

export function findBunSourceViolations(
  source: string,
  fileLabel: string,
): string[] {
  const sf = ts.createSourceFile(
    fileLabel,
    source,
    ts.ScriptTarget.Latest,
    true,
  )
  const violations: string[] = []
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1

  const visit = (node: ts.Node, inTypePosition: boolean): void => {
    if (
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    ) {
      if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal) &&
        isBunModuleSpecifier(node.argument.literal.text)
      ) {
        violations.push(
          `${fileLabel}:${lineOf(node.getStart(sf))} imports bun module`,
        )
      }
      ts.forEachChild(node, (child) => visit(child, true))
      return
    }
    if (ts.isImportDeclaration(node)) {
      if (
        ts.isStringLiteral(node.moduleSpecifier) &&
        isBunModuleSpecifier(node.moduleSpecifier.text)
      ) {
        violations.push(
          `${fileLabel}:${lineOf(node.getStart(sf))} imports bun module`,
        )
      }
      return
    }
    if (ts.isExportDeclaration(node)) {
      if (
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        isBunModuleSpecifier(node.moduleSpecifier.text)
      ) {
        violations.push(
          `${fileLabel}:${lineOf(node.getStart(sf))} imports bun module`,
        )
      }
      return
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression) &&
      isBunModuleSpecifier(node.moduleReference.expression.text)
    ) {
      violations.push(
        `${fileLabel}:${lineOf(node.getStart(sf))} imports bun module`,
      )
      return
    }
    if (ts.isCallExpression(node)) {
      const firstArg = node.arguments[0]
      if (
        firstArg &&
        ts.isStringLiteralLike(firstArg) &&
        isBunModuleSpecifier(firstArg.text) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === 'require'))
      ) {
        violations.push(
          `${fileLabel}:${lineOf(node.getStart(sf))} imports bun module`,
        )
      }
    }
    if (
      !inTypePosition &&
      ts.isElementAccessExpression(node) &&
      isGlobalObjectReceiver(node.expression) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === 'Bun'
    ) {
      violations.push(
        `${fileLabel}:${lineOf(node.getStart(sf))} uses Bun global`,
      )
    }
    if (
      !inTypePosition &&
      ts.isIdentifier(node) &&
      node.text === 'Bun' &&
      isExecutableBunIdentifier(node)
    ) {
      violations.push(
        `${fileLabel}:${lineOf(node.getStart(sf))} uses Bun global`,
      )
    }
    ts.forEachChild(node, (child) => visit(child, inTypePosition))
  }

  visit(sf, false)
  return violations
}

test('core modules do not write to the terminal, exit, read env or use readline', async () => {
  const violations: string[] = []
  for await (const file of new Bun.Glob('*/src/**/*.{ts,mts,cts}').scan(SRC)) {
    const path = file.replaceAll('\\', '/')
    if (ALLOWED.some((prefix) => path.startsWith(prefix))) continue
    const lines = stripComments(await Bun.file(join(SRC, file)).text()).split(
      '\n',
    )
    lines.forEach((line, i) => {
      if (lines[i - 1]?.includes('vela-boundary: allow')) return
      for (const [pattern, name] of FORBIDDEN)
        if (pattern.test(line))
          violations.push(`packages/${path}:${i + 1} uses ${name}`)
    })
  }
  expect(violations).toEqual([])
})

test('published package sources do not reference Bun globals or bun: modules', async () => {
  expect(
    findBunSourceViolations(
      `const msg = 'Runs on Node and Bun'; const isBun = exe === 'bun'; const obj = { Bun: 1 }; const local = () => { const Bun = { file() {} }; return Bun.file(); };`,
      'fixture.ts',
    ),
  ).toEqual([])
  expect(
    findBunSourceViolations(
      `import { Database } from 'bun:sqlite'\nawait Bun.build({ entrypoints: [] })\nglobalThis.Bun.file('a')\nglobal['Bun'].version\n`,
      'bad.mts',
    ),
  ).toEqual([
    'bad.mts:1 imports bun module',
    'bad.mts:2 uses Bun global',
    'bad.mts:3 uses Bun global',
    'bad.mts:4 uses Bun global',
  ])

  const violations: string[] = []
  for await (const file of new Bun.Glob('*/src/**/*.{ts,mts,cts}').scan(SRC)) {
    const path = file.replaceAll('\\', '/')
    const source = await Bun.file(join(SRC, file)).text()
    violations.push(...findBunSourceViolations(source, `packages/${path}`))
  }
  expect(violations).toEqual([])
})

test('the allow list only names paths that exist', async () => {
  for (const prefix of ALLOWED) {
    const glob = new Bun.Glob(prefix.endsWith('/') ? `${prefix}**` : prefix)
    const matches = await Array.fromAsync(glob.scan(SRC))
    expect(matches.length, relative(SRC, join(SRC, prefix))).toBeGreaterThan(0)
  }
})

test('image modules do not depend on the higher-level messages module', async () => {
  const violations: string[] = []
  for await (const file of new Bun.Glob('vela/src/shared/images/**/*.ts').scan(
    SRC,
  )) {
    const source = stripComments(await Bun.file(join(SRC, file)).text())
    if (/['"][^'"]*\bmessages\.ts['"]/.test(source)) {
      violations.push(file)
    }
  }
  expect(violations).toEqual([])
})

test('multi-session channel and lark e2e suites do not sample model.calls.at(-1)', async () => {
  const root = resolve(import.meta.dir, '../..')
  const violations: string[] = []
  for (const pattern of [
    'test/e2e/lark-*.test.ts',
    'test/e2e/*channel*.test.ts',
  ]) {
    for await (const rel of new Bun.Glob(pattern).scan(root)) {
      const source = stripComments(await Bun.file(join(root, rel)).text())
      if (/\.calls\.at\(\s*-1\s*\)/.test(source)) violations.push(rel)
    }
  }
  expect(violations).toEqual([])
})

test('every test file using createTestVela() registers cleanup', async () => {
  const root = resolve(import.meta.dir, '../..')
  const violations: string[] = []
  for (const pattern of ['test/**/*.test.ts', 'packages/*/test/**/*.test.ts']) {
    for await (const rel of new Bun.Glob(pattern).scan(root)) {
      const source = stripComments(await Bun.file(join(root, rel)).text())
      if (
        /\bcreateTestVela\s*\(/.test(source) &&
        !/\bcleanupTestVelas\b|\.cleanup\s*\(/.test(source)
      ) {
        violations.push(rel)
      }
    }
  }
  expect(violations).toEqual([])
})

test('vela-driver.ts keeps SQL queries confined to store and recovery helpers', async () => {
  const root = resolve(import.meta.dir, '../..')
  const driverSource = stripComments(
    await Bun.file(
      join(root, 'packages/vela/src/driver/vela-driver.ts'),
    ).text(),
  )
  expect(driverSource).not.toMatch(/\bFROM\s+vela_(?:tool_calls|messages)\b/i)
})
