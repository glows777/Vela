/**
 * Repository hygiene checks mechanized from agent-facing rules:
 * - No unreferenced working `*.patch` files at the repository root.
 * - No banned dependencies (`dotenv`, `better-sqlite3`) in manifests or source imports.
 */
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { Glob } from 'bun'
import ts from 'typescript'

const BANNED_PACKAGES = new Set(['dotenv', 'better-sqlite3'])
const MANIFEST_DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

function isBannedPackageSpecifier(spec: string): string | undefined {
  const pkg = spec.startsWith('@')
    ? spec.split('/').slice(0, 2).join('/')
    : spec.split('/')[0]!
  return BANNED_PACKAGES.has(pkg) ? pkg : undefined
}

async function scanRootPatches(root: string): Promise<string[]> {
  const errors: string[] = []
  const entries = await readdir(root, { withFileTypes: true })
  const patches = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.patch'))
    .map((entry) => entry.name)
    .sort()
  if (patches.length === 0) return errors

  const consumerTexts: string[] = []
  const rootPkg = join(root, 'package.json')
  if (existsSync(rootPkg)) consumerTexts.push(await readFile(rootPkg, 'utf8'))
  for (const pattern of ['scripts/**/*', '.github/**/*']) {
    for await (const rel of new Glob(pattern).scan(root)) {
      const abs = join(root, rel)
      try {
        consumerTexts.push(await readFile(abs, 'utf8'))
      } catch {
        // Ignore directories or unreadable entries.
      }
    }
  }
  const combined = consumerTexts.join('\n')
  for (const patch of patches) {
    if (!combined.includes(patch)) {
      errors.push(
        `${patch}: unreferenced working patch at repository root (remove or reference it in scripts/, .github/, or package.json)`,
      )
    }
  }
  return errors
}

async function scanManifests(root: string): Promise<string[]> {
  const errors: string[] = []
  const manifests = [join(root, 'package.json')]
  for (const pattern of ['packages/*/package.json', 'apps/*/package.json']) {
    for await (const rel of new Glob(pattern).scan(root)) {
      manifests.push(join(root, rel))
    }
  }
  for (const manifestPath of manifests) {
    if (!existsSync(manifestPath)) continue
    const rel = relative(root, manifestPath).replaceAll('\\', '/')
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >
    for (const field of MANIFEST_DEP_FIELDS) {
      const deps = parsed[field]
      if (!deps || typeof deps !== 'object') continue
      for (const name of Object.keys(deps as Record<string, unknown>)) {
        if (BANNED_PACKAGES.has(name)) {
          errors.push(
            `${rel}: banned dependency "${name}" in ${field} (Bun loads .env natively; use node:sqlite / bun:sqlite)`,
          )
        }
      }
    }
  }
  return errors
}

async function scanBannedImports(root: string): Promise<string[]> {
  const errors: string[] = []
  for (const pattern of [
    'packages/*/src/**/*.{ts,tsx,mts,cts,js,mjs}',
    'apps/*/src/**/*.{ts,tsx,mts,cts,js,mjs}',
    'scripts/**/*.{ts,mts,cts,js,mjs}',
    'test/**/*.{ts,mts,cts,js,mjs}',
  ]) {
    for await (const rel of new Glob(pattern).scan(root)) {
      const abs = join(root, rel)
      const sourceText = await readFile(abs, 'utf8')
      if (!/dotenv|better-sqlite3/.test(sourceText)) continue
      const sf = ts.createSourceFile(
        abs,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
      )
      const checkSpec = (node: ts.Node, spec: string) => {
        const banned = isBannedPackageSpecifier(spec)
        if (!banned) return
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        errors.push(
          `${rel.replaceAll('\\', '/')}:${line + 1}: banned package import "${banned}"`,
        )
      }
      const visit = (node: ts.Node) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteralLike(node.moduleSpecifier)
        ) {
          checkSpec(node, node.moduleSpecifier.text)
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) &&
              node.expression.text === 'require'))
        ) {
          const arg = node.arguments[0]
          if (arg && ts.isStringLiteralLike(arg)) checkSpec(node, arg.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }
  return errors
}

export async function checkRepoHygiene(root: string): Promise<string[]> {
  const [patches, manifests, imports] = await Promise.all([
    scanRootPatches(root),
    scanManifests(root),
    scanBannedImports(root),
  ])
  return [...patches, ...manifests, ...imports].sort()
}

if (import.meta.main) {
  const failures = await checkRepoHygiene(join(import.meta.dir, '..'))
  if (failures.length > 0) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  } else {
    console.log('repo hygiene: ok')
  }
}
