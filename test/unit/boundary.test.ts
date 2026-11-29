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

function isExecutableBunReference(node: ts.Identifier): boolean {
  const parent = node.parent
  if (!parent) return true
  if (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAccessChain(parent)) &&
    parent.name === node
  ) {
    return false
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
  if (ts.isShorthandPropertyAssignment(parent)) return true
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
        ts.isStringLiteral(node.argument.literal)
      ) {
        if (isBunModuleSpecifier(node.argument.literal.text)) {
          violations.push(
            `${fileLabel}:${lineOf(node.getStart(sf))} imports bun module`,
          )
        }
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
      ts.isIdentifier(node) &&
      node.text === 'Bun' &&
      isExecutableBunReference(node)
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
      `const msg = 'Runs on Node and Bun'; const isBun = exe === 'bun'; const obj = { Bun: 1 };`,
      'fixture.ts',
    ),
  ).toEqual([])
  expect(
    findBunSourceViolations(
      `import { Database } from 'bun:sqlite'\nawait Bun.build({ entrypoints: [] })\n`,
      'bad.mts',
    ),
  ).toEqual(['bad.mts:1 imports bun module', 'bad.mts:2 uses Bun global'])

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
