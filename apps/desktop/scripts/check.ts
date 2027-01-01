import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { Glob } from 'bun'
import ts from 'typescript'
import tokens from '../design/tokens.json'
import { checkHcSubprocessSpawns } from './check-hc-spawns.ts'

const root = resolve(import.meta.dir, '..')

function resolveLocalModuleTarget(
  fromAbs: string,
  spec: string,
): string | null {
  const base = resolve(dirname(fromAbs), spec)
  return (
    [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(
      (candidate) => existsSync(candidate),
    ) ?? null
  )
}

function isTypeOnlyImportOrExport(
  node: ts.ImportDeclaration | ts.ExportDeclaration,
): boolean {
  if (ts.isExportDeclaration(node)) return node.isTypeOnly
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  return Boolean(
    !clause.name &&
      clause.namedBindings &&
      ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.length > 0 &&
      clause.namedBindings.elements.every((el) => el.isTypeOnly),
  )
}

function collectTransitiveElectronAndLegacyRuntimeImports(
  desktopRoot: string,
  entryRelPaths: readonly string[],
  checkLegacyRuntime = false,
): { electron: string[]; legacyRuntime: string[] } {
  const visited = new Set<string>()
  const electron: string[] = []
  const legacyRuntime: string[] = []
  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const { importedFiles } = ts.preProcessFile(
      readFileSync(abs, 'utf8'),
      true,
      true,
    )
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        electron.push(`${relative(desktopRoot, abs)} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const target = resolveLocalModuleTarget(abs, spec)
      if (!target) continue
      if (
        checkLegacyRuntime &&
        /[\\/]src[\\/]main[\\/]runtime-[^\\/]+\.ts$/.test(target)
      ) {
        legacyRuntime.push(
          `${relative(desktopRoot, abs)} -> ${relative(desktopRoot, target)}`,
        )
      }
      visit(target)
    }
  }
  for (const rel of entryRelPaths) {
    const abs = resolve(desktopRoot, rel)
    if (existsSync(abs)) visit(abs)
  }
  return { electron, legacyRuntime }
}

function collectTransitiveRuntimeForbiddenImports(
  desktopRoot: string,
  entryRelPaths: readonly string[],
  opts: {
    forbiddenAlways?: ReadonlySet<string>
    forbidRuntimeZod?: boolean
    forbidProcessDirs?: boolean
  },
): string[] {
  const visited = new Set<string>()
  const violations: string[] = []
  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const sf = ts.createSourceFile(
      abs,
      readFileSync(abs, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const inspect = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text
        const typeOnly = isTypeOnlyImportOrExport(node)
        const alwaysHit =
          opts.forbiddenAlways?.has(spec) ||
          (opts.forbidProcessDirs &&
            (spec.startsWith('electron/') ||
              spec.startsWith('node:') ||
              spec.startsWith('bun:')))
        const zodHit =
          opts.forbidRuntimeZod &&
          !typeOnly &&
          (spec === 'zod' || spec.startsWith('zod/'))
        if (alwaysHit || zodHit) {
          violations.push(`${relative(desktopRoot, abs)} -> ${spec}`)
        } else if (spec.startsWith('.')) {
          const base = resolve(dirname(abs), spec)
          if (
            opts.forbidProcessDirs &&
            (base.includes('/src/renderer/') ||
              base.includes('/src/main/') ||
              base.includes('/src/bridge/') ||
              base.includes('/src/preload/'))
          ) {
            violations.push(`${relative(desktopRoot, abs)} -> ${spec}`)
          } else if (!typeOnly) {
            const target = resolveLocalModuleTarget(abs, spec)
            if (target) visit(target)
          }
        }
      }
      ts.forEachChild(node, inspect)
    }
    inspect(sf)
  }
  for (const rel of entryRelPaths) {
    const abs = resolve(desktopRoot, rel)
    if (existsSync(abs)) visit(abs)
  }
  return violations
}

async function checkDesktopBoundaries(desktopRoot: string): Promise<void> {
  const definedTokens = new Set(Object.keys(tokens.tokens))
  const generatedTokensPath = 'src/styles/tokens.generated.css'
  const generatedTokens = await Bun.file(
    resolve(desktopRoot, generatedTokensPath),
  ).text()
  for (const block of generatedTokens.matchAll(
    /@theme\s+inline\s*\{([^}]*)\}/g,
  )) {
    for (const match of block[1]!.matchAll(/(--[\w-]+)\s*:/g)) {
      definedTokens.add(match[1]!.slice(2))
    }
  }
  for await (const path of new Glob('src/styles/**/*.css').scan(desktopRoot)) {
    // tokens.ts --check already guards the generated file and its --vela-* source tokens.
    if (path === generatedTokensPath) continue
    const source = await Bun.file(resolve(desktopRoot, path)).text()
    for (const match of source.matchAll(/(--[\w-]+)\s*:/g)) {
      const name = match[1]!
      if (name.startsWith('--vela-')) continue
      throw new Error(
        `Unprefixed Vela token ${name} in ${path}. Use --vela-* in design/tokens.json.`,
      )
    }
  }
  for await (const path of new Glob('src/**/*.css').scan(desktopRoot)) {
    const source = await Bun.file(resolve(desktopRoot, path)).text()
    const localDeclarations = new Set<string>()
    for (const match of source.matchAll(/(--[\w-]+)\s*:/g)) {
      localDeclarations.add(match[1]!.slice(2))
    }
    for (const match of source.matchAll(/var\(\s*(--[\w-]+)/g)) {
      const varName = match[1]!
      const key = varName.slice(2)
      if (
        !key.startsWith('tw-') &&
        !definedTokens.has(key) &&
        !localDeclarations.has(key)
      ) {
        throw new Error(
          `Undefined CSS variable ${varName} in ${path}. Define it in design/tokens.json (--vela-*) or locally.`,
        )
      }
    }
  }
  const forbidden = new Set([
    ...builtinModules,
    ...builtinModules.map((name) => `node:${name}`),
    'electron',
  ])
  const roles = {
    main: ['main', 'bridge', 'shared', 'assets', 'design'],
    bridge: ['bridge', 'main', 'shared'],
    preload: ['preload', 'shared'],
    renderer: ['renderer', 'shared', 'assets', 'styles', 'design'],
    shared: ['shared'],
  }
  type Role = keyof typeof roles
  const roleOf = (path: string): Role | undefined =>
    (['main', 'bridge', 'preload', 'renderer', 'shared'] satisfies Role[]).find(
      (role) => path.startsWith(`src/${role}/`),
    )
  const config = ts.readConfigFile(
    resolve(desktopRoot, 'tsconfig.json'),
    ts.sys.readFile,
  )
  const { options } = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    desktopRoot,
  )
  for await (const path of new Glob('src/**/*.{ts,tsx}').scan(desktopRoot)) {
    if (path === 'src/forge-env.d.ts') continue
    const role = roleOf(path)
    if (!role) throw new Error(`Source has no process owner: ${path}`)
    const source = await Bun.file(resolve(desktopRoot, path)).text()
    for (const imported of ts.preProcessFile(source, true, true)
      .importedFiles) {
      const name = imported.fileName
      if (name === 'bun' || name.startsWith('bun:')) {
        throw new Error(`${path} imports unsupported runtime ${name}`)
      }
      if (
        role === 'bridge' &&
        (name === 'electron' || name.startsWith('electron/'))
      )
        throw new Error(`${path} imports forbidden Electron module ${name}`)
      if (name.startsWith('@glows777/vela')) {
        if (role !== 'main' && role !== 'bridge')
          throw new Error(
            `${path} imports SDK ${name}; only main or bridge may host the SDK`,
          )
        continue
      }
      if (
        (role === 'renderer' || role === 'shared') &&
        (forbidden.has(name) ||
          name.startsWith('node:') ||
          name.startsWith('electron/'))
      )
        throw new Error(`${path} imports privileged module ${name}`)
      let destination = ts.resolveModuleName(
        name,
        resolve(desktopRoot, path),
        options,
        ts.sys,
      ).resolvedModule?.resolvedFileName
      if (!destination && name.startsWith('.'))
        destination = resolve(desktopRoot, path, '..', name)
      else if (!destination && name.startsWith('@/'))
        destination = resolve(desktopRoot, 'src/renderer', name.slice(2))
      else if (!destination && name.startsWith('/'))
        destination = resolve(desktopRoot, `.${name}`)
      if (destination) {
        const target = relative(desktopRoot, destination)
        if (target.split('/').includes('node_modules')) continue
        if (
          !roles[role].some((owner) =>
            target.startsWith(owner === 'design' ? 'design/' : `src/${owner}/`),
          )
        )
          throw new Error(
            `${path} imports outside ${role} ownership: ${name} resolves to ${target}`,
          )
      }
    }
  }

  // Transitive boundary contracts for Electron-free / runtime-Zod-free modules.
  const displayProjectionEntries: string[] = []
  for await (const path of new Glob('src/shared/display-projection/*.ts').scan(
    desktopRoot,
  )) {
    displayProjectionEntries.push(path)
  }
  const displayProjectionViolations = collectTransitiveRuntimeForbiddenImports(
    desktopRoot,
    displayProjectionEntries,
    {
      forbiddenAlways: new Set(['electron', 'react', 'react-dom', 'bun']),
      forbidRuntimeZod: true,
      forbidProcessDirs: true,
    },
  )
  if (displayProjectionViolations.length > 0) {
    throw new Error(
      `shared/display-projection boundary violations:\n${displayProjectionViolations.join('\n')}`,
    )
  }

  const preloadZodViolations = collectTransitiveRuntimeForbiddenImports(
    desktopRoot,
    ['src/preload/projects.ts', 'src/preload/models-config.ts'],
    { forbidRuntimeZod: true },
  )
  if (preloadZodViolations.length > 0) {
    throw new Error(
      `Preload runtime zod imports are forbidden:\n${preloadZodViolations.join('\n')}`,
    )
  }

  const electronFreeEntries = [
    'src/main/herdr/runtime.ts',
    'src/main/workspace-inspector/dispatch.ts',
    'src/main/projects/desktop-wiring.ts',
    'src/main/projects/runtime.ts',
    'src/main/projects/router-domain.ts',
    'src/main/projects/p2p-gateway.ts',
    'src/main/usage/service.ts',
    'src/main/usage/router-domain.ts',
    'src/main/remote-screen/supervisor.ts',
  ]
  const electronFreeCheck = collectTransitiveElectronAndLegacyRuntimeImports(
    desktopRoot,
    electronFreeEntries,
  )
  if (electronFreeCheck.electron.length > 0) {
    throw new Error(
      `Electron-free headless modules import Electron:\n${electronFreeCheck.electron.join('\n')}`,
    )
  }

  const velaDirectCheck = collectTransitiveElectronAndLegacyRuntimeImports(
    desktopRoot,
    [
      'src/main/herdr/vela-remote.ts',
      'src/main/herdr/vela-rpc-merge.ts',
      'src/main/herdr/vela-message-helpers.ts',
      'src/main/herdr/vela-tool-input-clip.ts',
      'src/main/herdr/vela-direct-read.ts',
      'src/main/herdr/vela-output-images.ts',
    ],
    true,
  )
  if (
    velaDirectCheck.electron.length > 0 ||
    velaDirectCheck.legacyRuntime.length > 0
  ) {
    throw new Error(
      `Herdr Vela direct-read modules violate decoupling:\n${[...velaDirectCheck.electron, ...velaDirectCheck.legacyRuntime].join('\n')}`,
    )
  }

  const chromeBoundaryErrors =
    await checkConversationChromeBoundaries(desktopRoot)
  if (chromeBoundaryErrors.length > 0) {
    throw new Error(chromeBoundaryErrors.join('\n'))
  }
}

const PROJECTS_ALLOWED_HERDR_PUBLIC_IMPORTS = new Set([
  'src/renderer/herdr/herdr-approval.tsx',
  'src/renderer/herdr/herdr-chat-view.tsx',
  'src/renderer/herdr/herdr-store.ts',
  'src/renderer/herdr/herdr-transcript.tsx',
])
const MAX_PROJECTS_TO_HERDR_IMPORTS = 5

/**
 * Enforces the shared `src/renderer/conversation-chrome/` boundary:
 * - `conversation-chrome/` must not depend on `renderer/herdr/` or `renderer/projects/`.
 * - `renderer/projects/` may only reach into the explicit public `renderer/herdr/` surface
 *   (`HerdrChatView`, `HerdrTranscriptBody`, `herdr-store`, `useHerdrApprovalSlot`), capped
 *   at `<= 5` total imports across the folder.
 */
export async function checkConversationChromeBoundaries(
  desktopRoot: string,
): Promise<string[]> {
  const errors: string[] = []
  let projectsToHerdrCount = 0

  for await (const path of new Glob(
    'src/renderer/conversation-chrome/**/*.{ts,tsx}',
  ).scan(desktopRoot)) {
    const abs = resolve(desktopRoot, path)
    const source = await Bun.file(abs).text()
    for (const imported of ts.preProcessFile(source, true, true)
      .importedFiles) {
      if (!imported.fileName.startsWith('.')) continue
      const target = resolveLocalModuleTarget(abs, imported.fileName)
      if (!target) continue
      const relTarget = relative(desktopRoot, target).replaceAll('\\', '/')
      if (
        relTarget.startsWith('src/renderer/herdr/') ||
        relTarget.startsWith('src/renderer/projects/')
      ) {
        errors.push(
          `${path} must not import feature-private module ${relTarget} (keep conversation-chrome one-way)`,
        )
      }
    }
  }

  for await (const path of new Glob('src/renderer/projects/**/*.{ts,tsx}').scan(
    desktopRoot,
  )) {
    const abs = resolve(desktopRoot, path)
    const source = await Bun.file(abs).text()
    for (const imported of ts.preProcessFile(source, true, true)
      .importedFiles) {
      if (!imported.fileName.startsWith('.')) continue
      const target = resolveLocalModuleTarget(abs, imported.fileName)
      if (!target) continue
      const relTarget = relative(desktopRoot, target).replaceAll('\\', '/')
      if (!relTarget.startsWith('src/renderer/herdr/')) continue
      projectsToHerdrCount += 1
      if (!PROJECTS_ALLOWED_HERDR_PUBLIC_IMPORTS.has(relTarget)) {
        errors.push(
          `${path} imports private Herdr module ${relTarget}; extract shared chrome into src/renderer/conversation-chrome/`,
        )
      }
    }
  }

  if (projectsToHerdrCount > MAX_PROJECTS_TO_HERDR_IMPORTS) {
    errors.push(
      `src/renderer/projects/ has ${projectsToHerdrCount} imports into src/renderer/herdr/ (ceiling ${MAX_PROJECTS_TO_HERDR_IMPORTS})`,
    )
  }

  return errors
}

export async function checkDesktopSecurity(
  desktopRoot: string,
): Promise<string[]> {
  const errors: string[] = []
  const mainIndexPath = resolve(desktopRoot, 'src/main/index.ts')
  const mainIndex = await Bun.file(mainIndexPath).text()
  for (const [label, pattern] of [
    ['nodeIntegration: false', /\bnodeIntegration\s*:\s*false\b/],
    ['contextIsolation: true', /\bcontextIsolation\s*:\s*true\b/],
    ['sandbox: true', /\bsandbox\s*:\s*true\b/],
    ['setWindowOpenHandler', /\bsetWindowOpenHandler\s*\(/],
    ['will-navigate', /['"]will-navigate['"]/],
    ['will-frame-navigate', /['"]will-frame-navigate['"]/],
    ['setPermissionRequestHandler', /\bsetPermissionRequestHandler\s*\(/],
    ['registerArtifactScheme', /\bregisterArtifactScheme\s*\(/],
    ['installArtifactProtocol', /\binstallArtifactProtocol\s*\(/],
  ] as const) {
    if (!pattern.test(mainIndex)) {
      errors.push(
        `src/main/index.ts: missing Electron security guard (${label})`,
      )
    }
  }

  const registerCallMatch = /\bregisterArtifactScheme\s*\(/.exec(mainIndex)
  const whenReadyMatch = /\bapp\.whenReady\s*\(/.exec(mainIndex)
  if (
    registerCallMatch &&
    whenReadyMatch &&
    registerCallMatch.index > whenReadyMatch.index
  ) {
    errors.push(
      'src/main/index.ts: registerArtifactScheme() must be called before app.whenReady()',
    )
  }

  const artifactProtocolFile = Bun.file(
    resolve(desktopRoot, 'src/main/artifacts/protocol.ts'),
  )
  if (!(await artifactProtocolFile.exists())) {
    errors.push(
      'src/main/artifacts/protocol.ts: missing vela-artifact protocol handler',
    )
  } else {
    const protocolSource = await artifactProtocolFile.text()
    if (!/\bregisterSchemesAsPrivileged\s*\(/.test(protocolSource)) {
      errors.push(
        'src/main/artifacts/protocol.ts: missing protocol.registerSchemesAsPrivileged for vela-artifact',
      )
    }
    if (!/\.protocol\.handle\s*\(/.test(protocolSource)) {
      errors.push(
        'src/main/artifacts/protocol.ts: missing session.protocol.handle for vela-artifact',
      )
    }
    if (!/\bARTIFACT_SCHEME\b|['"]vela-artifact['"]/.test(protocolSource)) {
      errors.push(
        'src/main/artifacts/protocol.ts: must register and handle the vela-artifact scheme',
      )
    }
  }

  const artifactPopoutFile = Bun.file(
    resolve(desktopRoot, 'src/main/artifacts/popout.ts'),
  )
  if (await artifactPopoutFile.exists()) {
    const popoutSource = await artifactPopoutFile.text()
    for (const [label, pattern] of [
      ['nodeIntegration: false', /\bnodeIntegration\s*:\s*false\b/],
      ['contextIsolation: true', /\bcontextIsolation\s*:\s*true\b/],
      ['sandbox: true', /\bsandbox\s*:\s*true\b/],
      ['setWindowOpenHandler', /\bsetWindowOpenHandler\s*\(/],
      ['will-navigate', /['"]will-navigate['"]/],
      ['will-frame-navigate', /['"]will-frame-navigate['"]/],
    ] as const) {
      if (!pattern.test(popoutSource)) {
        errors.push(
          `src/main/artifacts/popout.ts: missing Electron security guard (${label})`,
        )
      }
    }
    if (/\bpreload\s*:/.test(popoutSource)) {
      errors.push(
        'src/main/artifacts/popout.ts: artifact pop-out windows must not attach a preload script',
      )
    }
  }

  const allowedFrameSrcTokens = new Set([
    "'none'",
    "'self'",
    'vela-artifact:',
    'http://127.0.0.1:*',
  ])
  const allowedImgSrcTokens = new Set(["'self'", 'data:', 'vela-artifact:'])

  const parseCspDirectives = (csp: string): Map<string, string[][]> => {
    const directives = new Map<string, string[][]>()
    for (const rawPart of csp.split(';')) {
      const tokens = rawPart.trim().split(/\s+/).filter(Boolean)
      if (tokens.length === 0) continue
      const name = tokens[0]!.toLowerCase()
      const list = directives.get(name) ?? []
      list.push(tokens.slice(1))
      directives.set(name, list)
    }
    return directives
  }

  for (const htmlFile of ['index.html', 'specimen.html']) {
    const html = await Bun.file(resolve(desktopRoot, htmlFile)).text()
    const metaMatch =
      /<meta\b[^>]*http-equiv=(?:"Content-Security-Policy"|'Content-Security-Policy')[^>]*>/i.exec(
        html,
      )
    const contentMatch = metaMatch
      ? /\bcontent=(?:"([^"]*)"|'([^']*)')/i.exec(metaMatch[0])
      : null
    const csp = contentMatch?.[1] ?? contentMatch?.[2]
    if (!csp) {
      errors.push(`${htmlFile}: missing Content-Security-Policy meta tag`)
      continue
    }
    const directives = parseCspDirectives(csp)
    const defaultSrcs = directives.get('default-src') ?? []
    if (
      defaultSrcs.length === 0 ||
      defaultSrcs.some(
        (vals) => vals.length !== 1 || vals[0]!.toLowerCase() !== "'self'",
      )
    ) {
      errors.push(`${htmlFile}: CSP must include default-src 'self'`)
    }
    const scriptSrcs = directives.get('script-src') ?? []
    if (
      scriptSrcs.length === 0 ||
      scriptSrcs.some(
        (vals) =>
          vals.length === 0 ||
          vals.some((token) => token.toLowerCase() !== "'self'"),
      )
    ) {
      errors.push(
        `${htmlFile}: CSP script-src must restrict to 'self' without unsafe-inline or unsafe-eval`,
      )
    }
    for (const elemVals of directives.get('script-src-elem') ?? []) {
      const invalidElem = elemVals.filter((token) => {
        const lower = token.toLowerCase()
        return lower !== "'self'" && lower !== "'none'"
      })
      if (elemVals.length === 0 || invalidElem.length > 0) {
        errors.push(
          `${htmlFile}: CSP script-src-elem must restrict to 'self' or 'none' (${invalidElem.join(', ') || 'empty'})`,
        )
      }
    }
    for (const attrVals of directives.get('script-src-attr') ?? []) {
      const invalidAttr = attrVals.filter(
        (token) => token.toLowerCase() !== "'none'",
      )
      if (attrVals.length === 0 || invalidAttr.length > 0) {
        errors.push(
          `${htmlFile}: CSP script-src-attr must restrict to 'none' (${invalidAttr.join(', ') || 'empty'})`,
        )
      }
    }
    for (const directiveName of ['frame-src', 'child-src'] as const) {
      for (const frameTokens of directives.get(directiveName) ?? []) {
        const invalidFrameTokens = frameTokens.filter(
          (token) => !allowedFrameSrcTokens.has(token.toLowerCase()),
        )
        if (frameTokens.length === 0 || invalidFrameTokens.length > 0) {
          errors.push(
            `${htmlFile}: CSP ${directiveName} must not allow wildcards or untrusted origins (${invalidFrameTokens.join(', ') || 'empty'})`,
          )
        }
      }
    }
    for (const imgTokens of directives.get('img-src') ?? []) {
      const invalidImgTokens = imgTokens.filter(
        (token) => !allowedImgSrcTokens.has(token.toLowerCase()),
      )
      if (imgTokens.length === 0 || invalidImgTokens.length > 0) {
        errors.push(
          `${htmlFile}: CSP img-src must restrict to 'self', data:, or vela-artifact: (${invalidImgTokens.join(', ') || 'empty'})`,
        )
      }
    }
  }

  const deprecatedSyncSafeStorageMethods = new Set([
    'isEncryptionAvailable',
    'encryptString',
    'decryptString',
  ])

  const unwrapExpr = (expr: ts.Expression): ts.Expression => {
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

  const isElectronModuleLoad = (expr: ts.Expression): boolean => {
    const inner = unwrapExpr(expr)
    if (!ts.isCallExpression(inner) || inner.arguments.length !== 1) {
      return false
    }
    const arg = inner.arguments[0]!
    if (!ts.isStringLiteralLike(arg) || arg.text !== 'electron') return false
    return (
      inner.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(inner.expression) && inner.expression.text === 'require')
    )
  }

  for await (const path of new Glob('src/{main,bridge}/**/*.{ts,tsx}').scan(
    desktopRoot,
  )) {
    if (path.startsWith('src/main/testing/')) continue
    const source = await Bun.file(resolve(desktopRoot, path)).text()
    const checkSyncSafeStorage = path.startsWith('src/main/')
    const needsCreateRuntime = source.includes('createRuntime')
    const needsSafeStorage =
      checkSyncSafeStorage &&
      (source.includes('safeStorage') ||
        source.includes('isEncryptionAvailable') ||
        source.includes('encryptString') ||
        source.includes('decryptString'))
    const needsHcSpawn =
      /\bhc(?:\.exe)?\b/i.test(source) &&
      /(?:child_process|execFile|spawn|\bexec(?:Sync)?\b)/i.test(source)
    if (!needsCreateRuntime && !needsSafeStorage && !needsHcSpawn) continue
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
    if (needsHcSpawn) checkHcSubprocessSpawns(sf, path, errors)
    if (!needsCreateRuntime && !needsSafeStorage) continue
    const electronNamespaces = new Set<string>()
    const safeStorageAliases = new Set<string>(['safeStorage'])

    const isElectronNsExpr = (expr: ts.Expression): boolean => {
      const inner = unwrapExpr(expr)
      return (
        (ts.isIdentifier(inner) && electronNamespaces.has(inner.text)) ||
        isElectronModuleLoad(inner)
      )
    }

    const isSafeStorageExpr = (expr: ts.Expression): boolean => {
      const inner = unwrapExpr(expr)
      if (ts.isIdentifier(inner)) return safeStorageAliases.has(inner.text)
      if (ts.isPropertyAccessExpression(inner)) {
        return inner.name.text === 'safeStorage'
      }
      if (ts.isElementAccessExpression(inner)) {
        return (
          ts.isStringLiteralLike(inner.argumentExpression) &&
          inner.argumentExpression.text === 'safeStorage'
        )
      }
      return false
    }

    const reportSyncSafeStorage = (node: ts.Node, method: string) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      errors.push(
        `${path}:${line + 1}: uses deprecated sync safeStorage.${method}; use Electron 45 async safeStorage (isAsyncEncryptionAvailable / encryptStringAsync / decryptStringAsync) with lazy initialization`,
      )
    }

    const checkSafeStorageBinding = (pattern: ts.ObjectBindingPattern) => {
      for (const el of pattern.elements) {
        const propName = el.propertyName
          ? ts.isIdentifier(el.propertyName) ||
            ts.isStringLiteralLike(el.propertyName)
            ? el.propertyName.text
            : undefined
          : ts.isIdentifier(el.name)
            ? el.name.text
            : undefined
        if (propName && deprecatedSyncSafeStorageMethods.has(propName)) {
          reportSyncSafeStorage(el, propName)
        }
      }
    }

    const collectAliases = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === 'electron' &&
        node.importClause
      ) {
        if (node.importClause.name) {
          electronNamespaces.add(node.importClause.name.text)
        }
        const bindings = node.importClause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) {
          electronNamespaces.add(bindings.name.text)
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if ((el.propertyName?.text ?? el.name.text) === 'safeStorage') {
              safeStorageAliases.add(el.name.text)
            }
          }
        }
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) {
          if (isElectronModuleLoad(node.initializer)) {
            electronNamespaces.add(node.name.text)
          } else if (isSafeStorageExpr(node.initializer)) {
            safeStorageAliases.add(node.name.text)
          }
        } else if (
          ts.isObjectBindingPattern(node.name) &&
          isElectronNsExpr(node.initializer)
        ) {
          for (const el of node.name.elements) {
            const propName = el.propertyName
              ? ts.isIdentifier(el.propertyName) ||
                ts.isStringLiteralLike(el.propertyName)
                ? el.propertyName.text
                : undefined
              : ts.isIdentifier(el.name)
                ? el.name.text
                : undefined
            if (propName === 'safeStorage' && ts.isIdentifier(el.name)) {
              safeStorageAliases.add(el.name.text)
            }
          }
        }
      }
      ts.forEachChild(node, collectAliases)
    }

    if (checkSyncSafeStorage) {
      collectAliases(sf)
    }

    const visit = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.startsWith('@glows777/vela') &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const el of node.importClause.namedBindings.elements) {
          if ((el.propertyName?.text ?? el.name.text) === 'createRuntime') {
            errors.push(
              `${path}: imports createRuntime; Desktop main must not host the legacy Vela daemon runtime`,
            )
          }
        }
      }
      if (checkSyncSafeStorage) {
        if (
          ts.isPropertyAccessExpression(node) &&
          deprecatedSyncSafeStorageMethods.has(node.name.text) &&
          isSafeStorageExpr(node.expression)
        ) {
          reportSyncSafeStorage(node, node.name.text)
        } else if (
          ts.isElementAccessExpression(node) &&
          ts.isStringLiteralLike(node.argumentExpression) &&
          deprecatedSyncSafeStorageMethods.has(node.argumentExpression.text) &&
          isSafeStorageExpr(node.expression)
        ) {
          reportSyncSafeStorage(node, node.argumentExpression.text)
        } else if (
          ts.isVariableDeclaration(node) &&
          ts.isObjectBindingPattern(node.name) &&
          node.initializer
        ) {
          if (isSafeStorageExpr(node.initializer)) {
            checkSafeStorageBinding(node.name)
          } else if (isElectronNsExpr(node.initializer)) {
            for (const el of node.name.elements) {
              const propName = el.propertyName
                ? ts.isIdentifier(el.propertyName) ||
                  ts.isStringLiteralLike(el.propertyName)
                  ? el.propertyName.text
                  : undefined
                : ts.isIdentifier(el.name)
                  ? el.name.text
                  : undefined
              if (
                propName === 'safeStorage' &&
                ts.isObjectBindingPattern(el.name)
              ) {
                checkSafeStorageBinding(el.name)
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  for await (const path of new Glob(
    'src/renderer/artifacts/**/*.{ts,tsx}',
  ).scan(desktopRoot)) {
    const source = await Bun.file(resolve(desktopRoot, path)).text()
    if (/\ballow-downloads\b/.test(source)) {
      errors.push(
        `${path}: artifact preview iframes must not grant allow-downloads (prevents drive-by downloads)`,
      )
    }
  }

  for await (const path of new Glob('src/preload/**/*.{ts,tsx}').scan(
    desktopRoot,
  )) {
    const source = await Bun.file(resolve(desktopRoot, path)).text()
    if (/exposeInMainWorld\s*\([^)]*\bipcRenderer\b/.test(source)) {
      errors.push(
        `${path}: must not expose raw ipcRenderer via exposeInMainWorld`,
      )
    }
  }

  const maintenanceFile = Bun.file(
    resolve(desktopRoot, 'src/main/desktop-maintenance.ts'),
  )
  if (!(await maintenanceFile.exists())) {
    errors.push(
      'src/main/desktop-maintenance.ts: missing expected preferences handler file for security check',
    )
  } else {
    const maintenanceSource = await maintenanceFile.text()
    if (/\.\.\.(?:prefs|loadPreferences\s*\()/.test(maintenanceSource)) {
      errors.push(
        'src/main/desktop-maintenance.ts: map DesktopPreferences fields explicitly instead of spreading ...prefs into SettingsState',
      )
    }
  }

  const prefsFile = Bun.file(resolve(desktopRoot, 'src/main/preferences.ts'))
  if (await prefsFile.exists()) {
    const prefsSource = await prefsFile.text()
    if (/parsed\?\.[A-Za-z0-9_]+\s*!==\s*(?:false|true)\b/.test(prefsSource)) {
      errors.push(
        'src/main/preferences.ts: use strict typeof boolean checks instead of !== false / !== true coercion when loading preferences',
      )
    }
  }

  const contractIpcFile = Bun.file(
    resolve(desktopRoot, 'src/main/contract-ipc.ts'),
  )
  let contractIpcHasPopoutGuard = false
  if (await contractIpcFile.exists()) {
    const src = await contractIpcFile.text()
    contractIpcHasPopoutGuard =
      src.includes('!isArtifactPopoutWindow(win)') &&
      src.includes('isAuthorizedMainFrameSender(')
    if (!contractIpcHasPopoutGuard) {
      errors.push(
        'src/main/contract-ipc.ts: missing !isArtifactPopoutWindow(win) guard in shared main-frame IPC authorization',
      )
    }
  }

  for (const rel of [
    'src/main/artifacts/ipc.ts',
    'src/main/artifacts/open-artifacts-ipc.ts',
    'src/main/artifacts/mcp-apps-ipc.ts',
    'src/main/mobile-bridge/ipc.ts',
  ]) {
    const file = Bun.file(resolve(desktopRoot, rel))
    if (await file.exists()) {
      const src = await file.text()
      const guardedDirectly = src.includes('!isArtifactPopoutWindow(win)')
      const guardedViaSharedHelper =
        contractIpcHasPopoutGuard && src.includes('registerContractIpcHandler(')
      if (!guardedDirectly && !guardedViaSharedHelper) {
        errors.push(
          `${rel}: missing !isArtifactPopoutWindow(win) guard or registerContractIpcHandler on artifact/bridge IPC handlers`,
        )
      }
    }
  }

  for (const pattern of [
    'src/main/mobile-bridge/**/*.ts',
    'src/bridge/**/*.ts',
  ]) {
    for await (const path of new Glob(pattern).scan(desktopRoot)) {
      const src = await Bun.file(resolve(desktopRoot, path)).text()
      if (
        src.includes('vela:integrations') ||
        src.includes('IntegrationsService')
      ) {
        errors.push(
          `${path}: must never expose vela:integrations or IntegrationsService over Mobile Bridge`,
        )
      }
    }
  }

  return errors
}

export async function checkVelaInternalResolution(
  desktopRoot: string,
): Promise<string[]> {
  const errors: string[] = []
  const repoRoot = resolve(desktopRoot, '../..')

  const tsconfigPath = resolve(desktopRoot, 'tsconfig.json')
  const parsed = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
  if (parsed.error) {
    errors.push('tsconfig.json: failed to parse compilerOptions.paths')
  } else {
    const paths = (parsed.config?.compilerOptions?.paths ?? {}) as Record<
      string,
      unknown
    >
    const wildcardTargets = paths['@glows777/vela/internal/*']
    if (
      !Array.isArray(wildcardTargets) ||
      wildcardTargets.length === 0 ||
      typeof wildcardTargets[0] !== 'string' ||
      wildcardTargets[0].endsWith('.d.ts') ||
      !existsSync(resolve(desktopRoot, wildcardTargets[0].replace(/\/\*$/, '')))
    ) {
      errors.push(
        'tsconfig.json: compilerOptions.paths["@glows777/vela/internal/*"] must map to an existing runtime directory (required for Bun 1.4.x without Bun.plugin preload)',
      )
    }

    const desktopInstallTargets =
      paths['@glows777/vela/internal/desktop-installation']
    if (
      !Array.isArray(desktopInstallTargets) ||
      desktopInstallTargets.length === 0 ||
      typeof desktopInstallTargets[0] !== 'string' ||
      desktopInstallTargets[0].endsWith('.d.ts') ||
      !existsSync(resolve(desktopRoot, desktopInstallTargets[0]))
    ) {
      errors.push(
        'tsconfig.json: compilerOptions.paths["@glows777/vela/internal/desktop-installation"] must map to an existing runtime .ts/.js file (not .d.ts)',
      )
    }
  }

  for (const [label, bunfigPath] of [
    ['apps/desktop/bunfig.toml', resolve(desktopRoot, 'bunfig.toml')],
    ['bunfig.toml', resolve(repoRoot, 'bunfig.toml')],
  ] as const) {
    if (!existsSync(bunfigPath)) continue
    const text = readFileSync(bunfigPath, 'utf8')
    if (text.includes('preload-vela-internal')) {
      errors.push(
        `${label}: must not register preload-vela-internal at runtime; Bun 1.4.x ignores runtime Bun.plugin onResolve for bare package specifiers`,
      )
    }
  }

  const cliEntry = resolve(desktopRoot, 'src/bridge/cli.ts')
  if (!existsSync(cliEntry)) {
    errors.push('src/bridge/cli.ts: missing Host Bridge CLI entrypoint')
    return errors
  }

  const probeDir = mkdtempSync(join(tmpdir(), 'vela-bridge-check-'))
  try {
    const emptyBunfig = join(probeDir, 'bunfig.toml')
    writeFileSync(emptyBunfig, '', 'utf8')
    const proc = Bun.spawn(
      [
        process.execPath,
        '--no-install',
        '--no-env-file',
        `--config=${emptyBunfig}`,
        'src/bridge/cli.ts',
        '--help',
      ],
      {
        cwd: desktopRoot,
        env: process.env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const timeout = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Process already exited.
      }
    }, 15_000)
    timeout.unref?.()
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (
        exitCode !== 0 ||
        !stdout.includes('Usage: bun run --cwd apps/desktop bridge [options]')
      ) {
        errors.push(
          `src/bridge/cli.ts --help failed without bunfig preload (exit ${exitCode}): ${(stderr || stdout).trim()}`,
        )
      }
    } finally {
      clearTimeout(timeout)
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
  }

  return errors
}

if (import.meta.main) {
  await checkDesktopBoundaries(root)
  const [securityErrors, internalResolutionErrors] = await Promise.all([
    checkDesktopSecurity(root),
    checkVelaInternalResolution(root),
  ])
  const allErrors = [...securityErrors, ...internalResolutionErrors]
  if (allErrors.length > 0) {
    throw new Error(allErrors.join('\n'))
  }
  console.log('Desktop token and process ownership boundaries pass.')
  console.log(
    `Bun ${Bun.version}; Node ${process.versions.node}; ${process.platform}/${process.arch}`,
  )
}
