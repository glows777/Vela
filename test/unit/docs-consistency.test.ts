import { expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  checkDocsConsistency,
  collectEmittedExtensionNotificationEvents,
  extractDeclaredVelaEventTypes,
  parseDesktopReleaseIncludeDmgDefault,
} from '../../scripts/check-docs-consistency.ts'

const REPO_ROOT = resolve(import.meta.dir, '../..')

test('#591 / #599 / #602: checkDocsConsistency passes cleanly on the repository root', async () => {
  expect(await checkDocsConsistency(REPO_ROOT)).toEqual([])
})

test('#591 / #599 / #602: checkDocsConsistency catches retired APIs, operational leftovers, legacy claims, undocumented options, and missing changelog coverage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-docs-check-'))
  try {
    mkdirSync(join(root, 'docs'), { recursive: true })
    mkdirSync(join(root, 'examples/sdk'), { recursive: true })
    mkdirSync(join(root, 'packages/vela/api'), { recursive: true })
    cpSync(
      join(REPO_ROOT, 'packages/vela/api/public-api.txt'),
      join(root, 'packages/vela/api/public-api.txt'),
    )
    writeFileSync(
      join(root, 'docs/sdk.md'),
      [
        '## createRuntime options',
        '',
        '| Option | Default | Description |',
        '|---|---|---|',
        '| `nonExistentOption` | none | Fake option |',
        '',
        'Uses `@glows777/vela-core` and `sessionStorage`.',
        'Run `createVela({ model })` and `lark({ appId })` in app code.',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/channels.md'),
      'Start the gateway with `vela serve` or `--mode rpc`.\n',
    )
    writeFileSync(
      join(root, 'examples/sdk/demo.ts'),
      "import { createVela } from '@glows777/vela'\nconst v = createVela({})\n",
    )
    writeFileSync(
      join(root, 'docs/settings.md'),
      'Store in ~/.vela/vela.db with no container format doc.',
    )
    writeFileSync(
      join(root, 'docs/upgrading.md'),
      'A pre-existing .dream/ directory is imported automatically.\n`trusted_paths` is stored in `<dataDir>/vela.db`?',
    )
    writeFileSync(join(root, 'docs/sessions.md'), 'No DB note here.')
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '## [Unreleased]\n\n- Nothing yet.\n',
    )

    const errors = await checkDocsConsistency(root)
    const joined = errors.join('\n')
    expect(joined).toContain('sessionStorage')
    expect(joined).toContain('@glows777\\/vela-')
    expect(joined).toContain('pre-existing')
    expect(joined).toContain('nonExistentOption')
    expect(joined).toContain(
      'public CreateRuntimeOptions property "agentDir" is missing',
    )
    expect(joined).toContain('trusted_paths')
    expect(joined).toContain('rather than <dataDir>/vela.db')
    expect(joined).toContain('env:<encodedOwnerDataDir>')
    expect(joined).toContain('env:<encodedName>:<posixCwd>')
    expect(joined).toContain('createRuntime({ agentDir })')
    expect(joined).toContain('retired "vela serve"')
    expect(joined).toContain('retired "--mode rpc"')
    expect(joined).toContain('retired "createVela("')
    expect(joined).toContain('retired "lark() factory"')
    expect(joined).toContain('examples/sdk/demo.ts:2')

    // Explicit retirement/migration notices stay allowed (#599/#602)
    writeFileSync(
      join(root, 'docs/channels.md'),
      '`vela serve` and `--mode rpc` were retired in v0.9 and exit with code 2; use `vela daemon` and `connectRuntime()` instead.\n',
    )
    writeFileSync(
      join(root, 'examples/sdk/demo.ts'),
      'import { createRuntime } from "@glows777/vela"\nvoid createRuntime\n',
    )
    const afterRetirementNotice = (await checkDocsConsistency(root)).join('\n')
    expect(afterRetirementNotice).not.toContain('docs/channels.md')
    expect(afterRetirementNotice).not.toContain('examples/sdk/demo.ts')

    // Standalone "legacy" word inside @glows777/vela/legacy-desktop must not self-exempt a bare import
    writeFileSync(
      join(root, 'examples/sdk/demo.ts'),
      'import "@glows777/vela/legacy-desktop"\n',
    )
    expect((await checkDocsConsistency(root)).join('\n')).toContain(
      'examples/sdk/demo.ts:1: contains non-retirement operational reference to retired "@glows777/vela/legacy-desktop"',
    )
    // Mixing an operational retired call with an unrelated retirement sentence on the same line must still fail (#602)
    writeFileSync(
      join(root, 'docs/channels.md'),
      'Configure `lark({ chats: [] })` and call `startChannels()`. Standalone CLI `vela serve` was retired in v0.9.\n',
    )
    const mixedLineErrors = (await checkDocsConsistency(root)).join('\n')
    expect(mixedLineErrors).toContain('retired "lark() factory"')
    expect(mixedLineErrors).toContain('retired "startChannels("')
    writeFileSync(
      join(root, 'docs/channels.md'),
      '`vela serve` and `--mode rpc` were retired in v0.9 and exit with code 2; use `vela daemon` and `connectRuntime()` instead.\n',
    )
    writeFileSync(
      join(root, 'examples/sdk/demo.ts'),
      'import { createRuntime } from "@glows777/vela"\nvoid createRuntime\n',
    )

    // Verify missing env:<encodedName>:<posixCwd> is caught even when env:<encodedOwnerDataDir>:<encodedName>:<posixCwd> is present
    writeFileSync(
      join(root, 'docs/settings.md'),
      '$VELA_DIR/vela.db `env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>`',
    )
    writeFileSync(
      join(root, 'docs/upgrading.md'),
      '`trusted_paths` in `$VELA_DIR/vela.db` (`env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>`)\n`createRuntime({ agentDir })` `<agentDir>/vela.db`',
    )
    const missingUnscoped = (await checkDocsConsistency(root)).join('\n')
    expect(missingUnscoped).toContain(
      'docs/settings.md: must document both container trust key formats',
    )
    expect(missingUnscoped).toContain(
      'docs/upgrading.md: trusted_paths entry must document',
    )

    // #593: verify createRuntime() hostEnv default checks between runtime-sdk.ts, docs/sdk.md, and CHANGELOG.md
    mkdirSync(join(root, 'packages/vela/src'), { recursive: true })
    writeFileSync(
      join(root, 'packages/vela/src/runtime-sdk.ts'),
      'const hostEnv = options.hostEnv ?? {}\n',
    )
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '## [Unreleased]\n\n- `createRuntime()` now defaults `hostEnv` to `process.env` ($VELA_DIR/vela.db fallback createRuntime({ agentDir }) `<agentDir>/vela.db`).\n',
    )
    const hostEnvMismatch = (await checkDocsConsistency(root)).join('\n')
    expect(hostEnvMismatch).toContain(
      'CHANGELOG.md [Unreleased]: falsely claims createRuntime() defaults hostEnv to process.env',
    )
    expect(hostEnvMismatch).toContain(
      'docs/sdk.md: must document that createRuntime() hostEnv defaults to {} (#593)',
    )
    expect(hostEnvMismatch).toContain(
      'CHANGELOG.md [Unreleased]: must agree with docs/sdk.md and runtime-sdk.ts that createRuntime() hostEnv defaults to {} (#593)',
    )

    // Contradictory "inherits process.env" wording must still be rejected even alongside the "{}" sentence
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '## [Unreleased]\n\n- `createRuntime()` keeps `hostEnv` defaulting to `{}`. Note: `createRuntime()` inherits `process.env` when `hostEnv` is omitted ($VELA_DIR/vela.db fallback createRuntime({ agentDir }) `<agentDir>/vela.db`).\n',
    )
    expect((await checkDocsConsistency(root)).join('\n')).toContain(
      'CHANGELOG.md [Unreleased]: falsely claims createRuntime() defaults hostEnv to process.env',
    )

    // When docs/sdk.md states the default and CHANGELOG.md [Unreleased] does not mention hostEnv, neither #593 error fires
    writeFileSync(
      join(root, 'docs/sdk.md'),
      '$VELA_DIR/vela.db\n`hostEnv` defaults to `{}`\n',
    )
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '## [Unreleased]\n\n$VELA_DIR/vela.db fallback createRuntime({ agentDir }) `<agentDir>/vela.db`\n',
    )
    const noHostEnvErrors = (await checkDocsConsistency(root)).join('\n')
    expect(noHostEnvErrors).not.toContain('#593')

    // #606 & #609: verify runtime string literals in packages/vela/src/ and .env.example leftovers are caught
    writeFileSync(
      join(root, '.env.example'),
      '# OPENAI_API_MODEL_NAME=gpt-5.5\n# printed in rpc mode\n# Lark (built-in extension lark)\nEMBEDDING_MODEL=text-embedding-3-small\n',
    )
    writeFileSync(
      join(root, 'packages/vela/src/stale-error.ts'),
      'export const fail = () => { throw new Error("Install fd or pass createVela({ shellPath })") }\n',
    )
    const issue606And609 = (await checkDocsConsistency(root)).join('\n')
    expect(issue606And609).toContain(
      '.env.example: references retired OPENAI_API_MODEL_NAME configuration (#609)',
    )
    expect(issue606And609).toContain(
      '.env.example: references retired rpc mode configuration (#609)',
    )
    expect(issue606And609).toContain(
      '.env.example: references retired built-in extension lark configuration (#609)',
    )
    expect(issue606And609).toContain(
      '.env.example: references retired RAG knowledge base / EMBEDDING_MODEL configuration (#609)',
    )
    expect(issue606And609).toContain(
      'packages/vela/src/stale-error.ts:1: runtime string references retired createVela()/VelaSession (#606)',
    )

    // #618: verify .env.example and docs/models.md provider default checks catch mismatches without bleeding across commented keys
    writeFileSync(
      join(root, '.env.example'),
      '# OpenAI API key (Responses API; defaults to gpt-5.4)\nOPENAI_API_KEY=sk-xxx\n',
    )
    expect((await checkDocsConsistency(root)).join('\n')).toContain(
      '.env.example: OPENAI_API_KEY comment states default "gpt-5.4" but built-in openai defaults to "gpt-5.5" (#618)',
    )
    writeFileSync(
      join(root, '.env.example'),
      [
        '# OpenAI API key (Responses API; defaults to gpt-5.5)',
        '# OPENAI_API_KEY=sk-xxx',
        '# DeepSeek API key',
        '# DEEPSEEK_API_KEY=',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/models.md'),
      [
        'Example: `openai/gpt-5.5` or `openai` (`gpt-4o-mini` in a custom test).',
        '5. The default model of the first built-in provider that has a credential, in the order `anthropic` (`claude-opus-4-8`), `openai` (`gpt-5.4`), `openrouter` (`moonshotai/kimi-k2.6`), `deepseek` (`deepseek-flash`).',
      ].join('\n'),
    )
    const modelsMismatch = (await checkDocsConsistency(root)).join('\n')
    expect(modelsMismatch).toContain(
      'docs/models.md: must list built-in openai default model "gpt-5.5" (#618)',
    )
    expect(modelsMismatch).not.toContain('.env.example: DEEPSEEK_API_KEY')
    writeFileSync(
      join(root, 'docs/models.md'),
      [
        'Example: `openai` (`gpt-4o-mini` in a custom test).',
        '5. The default model of the first built-in provider that has a credential, in the order `anthropic` (`claude-opus-4-8`), `openai` (`gpt-5.5`), `openrouter` (`moonshotai/kimi-k2.6`), `deepseek` (`deepseek-flash`).',
      ].join('\n'),
    )
    expect((await checkDocsConsistency(root)).join('\n')).not.toContain('#618')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** The docs the #583 changelog checks compare against, valid so only `CHANGELOG.md` can fail. */
function writeStorageDocs(root: string) {
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(
    join(root, 'docs/settings.md'),
    '$VELA_DIR/vela.db `env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>` `env:<encodedName>:<posixCwd>`\n',
  )
  writeFileSync(
    join(root, 'docs/upgrading.md'),
    '`trusted_paths` in `$VELA_DIR/vela.db` (`env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>`, `env:<encodedName>:<posixCwd>`); `createRuntime({ agentDir })` stores in `<agentDir>/vela.db`\n',
  )
  writeFileSync(
    join(root, 'docs/sessions.md'),
    '$VELA_DIR/vela.db for the CLI; `createRuntime({ agentDir })` stores in `<agentDir>/vela.db`\n',
  )
}

test('#583 / #648: a stamped 0.9.0 section carries the SQLite storage changelog checks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-docs-stamped-'))
  try {
    writeStorageDocs(root)
    const changelog = join(root, 'CHANGELOG.md')
    const deferred =
      '### Deferred to 0.9.1\n\n- **Desktop: a rename in progress keeps its text.** ([#631](https://github.com/glows777/Vela/issues/631))'
    const storage =
      '- **SQLite storage, clean break.** Sessions live in `$VELA_DIR/vela.db` (`~/.vela/vela.db`); SDK callers of `createRuntime({ agentDir })` store in `<agentDir>/vela.db` ([#583](https://github.com/glows777/Vela/issues/583)).'
    const stamped = (breaking: string) =>
      [
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        deferred,
        '',
        '## [0.9.0] - 2026-01-01',
        '',
        '### Breaking changes',
        '',
        breaking,
        '',
        '## [0.8.1] - 2026-11-23',
        '',
        '### Fixed',
        '',
        '- An older fix.',
        '',
      ].join('\n')

    // Stamped 0.9.0: the contract moved out of [Unreleased], which keeps only the deferred entry.
    writeFileSync(changelog, stamped(storage))
    expect(await checkDocsConsistency(root)).toEqual([])

    // A stamped 0.9.0 that lost the contract is reported against [0.9.0], not the deferred leftovers.
    writeFileSync(changelog, stamped('- An unrelated 0.9.0 breaking change.'))
    const stampedErrors = (await checkDocsConsistency(root)).join('\n')
    expect(stampedErrors).toContain(
      'CHANGELOG.md [0.9.0]: must document $VELA_DIR/vela.db (~/.vela/vela.db) for CLI SQLite storage (#583)',
    )
    expect(stampedErrors).toContain(
      'CHANGELOG.md [0.9.0]: must distinguish SDK createRuntime({ agentDir }) storage at <agentDir>/vela.db (#583)',
    )
    expect(stampedErrors).not.toContain('CHANGELOG.md [Unreleased]')

    // Before 0.9.0 is stamped the checks still read [Unreleased], with the same error strings.
    writeFileSync(changelog, '## [Unreleased]\n\n- An unreleased entry.\n')
    const unreleasedErrors = (await checkDocsConsistency(root)).join('\n')
    expect(unreleasedErrors).toContain(
      'CHANGELOG.md [Unreleased]: must document $VELA_DIR/vela.db (~/.vela/vela.db) for CLI SQLite storage (#583)',
    )
    expect(unreleasedErrors).toContain(
      'CHANGELOG.md [Unreleased]: must distinguish SDK createRuntime({ agentDir }) storage at <agentDir>/vela.db (#583)',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#359: checkDocsConsistency verifies VelaRuntime public members in docs/sdk.md', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-sdk-members-'))
  try {
    mkdirSync(join(root, 'docs'), { recursive: true })
    mkdirSync(join(root, 'packages/vela/api'), { recursive: true })
    writeFileSync(
      join(root, 'packages/vela/api/public-api.txt'),
      [
        '  interface CreateRuntimeOptions',
        '    agentDir?: string | undefined',
        '  interface VelaRuntime',
        '    dispose: () => Promise<void>',
        '    readonly approvals: { list(): Promise<unknown[]>; }',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/sdk.md'),
      [
        '## createRuntime options',
        '| `agentDir` | none | Dir |',
        '',
        '## connectRuntime() and VelaRuntime',
        'Calls `dispose()`.',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/settings.md'),
      '$VELA_DIR/vela.db `env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>` `env:<encodedName>:<posixCwd>`\n',
    )
    writeFileSync(
      join(root, 'docs/upgrading.md'),
      '`trusted_paths` `$VELA_DIR/vela.db` `env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>` `env:<encodedName>:<posixCwd>` `createRuntime({ agentDir })` `<agentDir>/vela.db`\n',
    )
    writeFileSync(
      join(root, 'docs/sessions.md'),
      '$VELA_DIR/vela.db `createRuntime({ agentDir })` `<agentDir>/vela.db`\n',
    )
    writeFileSync(join(root, 'CHANGELOG.md'), '## [Unreleased]\n')

    const errors = (await checkDocsConsistency(root)).join('\n')
    expect(errors).toContain(
      'docs/sdk.md: public VelaRuntime member "approvals" is missing from "## connectRuntime() and VelaRuntime" (#359)',
    )
    expect(errors).not.toContain('member "dispose"')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#1415: parseDesktopReleaseIncludeDmgDefault resolves tag-push defaults and rejects unknown expressions', () => {
  const gha = (expr: string) => `\${{ ${expr} }}`
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      `env:\n  VELA_DESKTOP_INCLUDE_DMG: ${gha("github.event_name == 'workflow_dispatch' && (inputs.include_dmg && '1' || '0') || '0'")}\n`,
    ),
  ).toBe('0')
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      `env:\n  VELA_DESKTOP_INCLUDE_DMG: ${gha("github.event_name == 'workflow_dispatch' && (inputs.include_dmg && '1' || '0') || '1'")}\n`,
    ),
  ).toBe('1')
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      `env:\n  VELA_DESKTOP_INCLUDE_DMG: ${gha("(github.event_name == 'workflow_dispatch' && (inputs.include_dmg && '1' || '0')) || '0'")}\n`,
    ),
  ).toBe('0')
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      `env:\n  VELA_DESKTOP_INCLUDE_DMG: ${gha("github.event_name == 'push' && '0' || '1'")}\n`,
    ),
  ).toBe('0')
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      `env:\n  VELA_DESKTOP_INCLUDE_DMG: ${gha("github.event_name != 'workflow_dispatch' && '0' || '1'")}\n`,
    ),
  ).toBe('0')
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      "env:\n  VELA_DESKTOP_INCLUDE_DMG: '0'\n",
    ),
  ).toBe('0')
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      'env:\n  VELA_DESKTOP_INCLUDE_DMG: 1\n',
    ),
  ).toBe('1')
  expect(
    parseDesktopReleaseIncludeDmgDefault(
      `env:\n  VELA_DESKTOP_INCLUDE_DMG: ${gha('inputs.include_dmg')}\n`,
    ),
  ).toBeNull()
  expect(parseDesktopReleaseIncludeDmgDefault('env:\n  TAG: v1\n')).toBeNull()
  expect(parseDesktopReleaseIncludeDmgDefault(':::\n  [bad')).toBeNull()
})

test('#1415: checkDocsConsistency enforces macOS tar.gz first-install docs when release-desktop.yml defaults VELA_DESKTOP_INCLUDE_DMG to 0', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-docs-mac-install-'))
  try {
    writeStorageDocs(root)
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '## [Unreleased]\n\n- `$VELA_DIR/vela.db` and `createRuntime({ agentDir })` at `<agentDir>/vela.db`.\n',
    )
    mkdirSync(join(root, '.github/workflows'), { recursive: true })
    const workflowPath = join(root, '.github/workflows/release-desktop.yml')
    const gha = (expr: string) => `\${{ ${expr} }}`
    const writeWorkflow = (value: string) =>
      writeFileSync(
        workflowPath,
        `name: Release Desktop\nenv:\n  VELA_DESKTOP_INCLUDE_DMG: ${value}\n`,
      )

    const writeStaleMacDocs = () => {
      writeFileSync(
        join(root, 'docs/desktop.md'),
        [
          '# Vela Desktop',
          '## Download and updates',
          '- **macOS (Apple Silicon):** download the `.dmg` bundle and follow [Personal Mac installation](upgrading.md#personal-mac-installation) before opening it. (The macOS `.tar.gz` archive is used by the in-app updater.)',
          '- **Linux (x64):** extract the `linux-x64.tar.gz` archive and run `Vela` from the extracted directory.',
        ].join('\n'),
      )
      writeFileSync(
        join(root, 'docs/index.md'),
        [
          '# Vela documentation',
          '## Run Vela Desktop',
          'Choose a `desktop-v…` release. On Apple Silicon, follow the personal Mac installation instructions before opening a DMG. The macOS tar archive is for the updater. On x64 Linux, extract the `linux-x64.tar.gz` and run `Vela` from the extracted directory.',
        ].join('\n'),
      )
      writeFileSync(
        join(root, 'docs/upgrading.md'),
        [
          '`trusted_paths` in `$VELA_DIR/vela.db` (`env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>`, `env:<encodedName>:<posixCwd>`); `createRuntime({ agentDir })` stores in `<agentDir>/vela.db`',
          '',
          '### Personal Mac installation',
          '',
          'On Apple Silicon, verify the downloaded release before opening the DMG. Quit Vela and copy `Vela.app` into a writable Applications folder.',
        ].join('\n'),
      )
      writeFileSync(
        join(root, 'README.md'),
        '[Vela Desktop](docs/desktop.md) (`desktop-v…` macOS Apple Silicon `.dmg` and Linux x64 `.tar.gz` bundles on GitHub Releases)\n',
      )
    }

    // Fail-before-fix: default VELA_DESKTOP_INCLUDE_DMG='0' rejects DMG-only / updater-only wording.
    writeWorkflow(
      gha(
        "github.event_name == 'workflow_dispatch' && (inputs.include_dmg && '1' || '0') || '0'",
      ),
    )
    writeStaleMacDocs()
    const beforeFix = (await checkDocsConsistency(root)).join('\n')
    expect(beforeFix).toContain(
      'docs/desktop.md:3: claims macOS .tar.gz archive is updater-only',
    )
    expect(beforeFix).toContain(
      'docs/desktop.md: "## Download and updates" contains unconditional DMG download instruction',
    )
    expect(beforeFix).toContain(
      'docs/desktop.md: "## Download and updates" must document first-install from macos-arm64.tar.gz',
    )
    expect(beforeFix).toContain(
      'docs/desktop.md: "## Download and updates" must explain extracting Vela.app and moving/copying it to /Applications',
    )
    expect(beforeFix).toContain(
      'docs/index.md:3: claims macOS .tar.gz archive is updater-only',
    )
    expect(beforeFix).toContain(
      'docs/index.md: "## Run Vela Desktop" contains unconditional "before opening a/the DMG" instruction',
    )
    expect(beforeFix).toContain(
      'docs/index.md: "## Run Vela Desktop" must document first-install from macos-arm64.tar.gz',
    )
    expect(beforeFix).toContain(
      'docs/index.md: "## Run Vela Desktop" must explain extracting Vela.app and moving/copying it to /Applications',
    )
    expect(beforeFix).toContain(
      'docs/upgrading.md: "### Personal Mac installation" contains unconditional "before opening a/the DMG" instruction',
    )
    expect(beforeFix).toContain(
      'docs/upgrading.md: "### Personal Mac installation" must document first-install from macos-arm64.tar.gz',
    )
    expect(beforeFix).toContain(
      'docs/upgrading.md: "### Personal Mac installation" must explain extracting Vela.app and moving/copying it to /Applications',
    )
    expect(beforeFix).toContain(
      'README.md:1: describes macOS Desktop releases as .dmg-only',
    )
    expect(beforeFix).toContain(
      'README.md: must document macos-arm64.tar.gz for macOS Desktop releases',
    )

    // Linux extraction text must not mask missing macOS extraction guidance, and naming
    // macos-arm64.tar.gz only to label it updater-only must still fail.
    writeFileSync(
      join(root, 'docs/desktop.md'),
      [
        '# Vela Desktop',
        '## Download and updates',
        '- **macOS (Apple Silicon):** move `Vela.app` to `/Applications`. (`Vela-<version>-macos-arm64.tar.gz` is used only by the in-app updater.)',
        '- **Linux (x64):** extract the `linux-x64.tar.gz` archive and run `Vela` from the extracted directory.',
      ].join('\n'),
    )
    const linuxMaskCheck = (await checkDocsConsistency(root)).join('\n')
    expect(linuxMaskCheck).toContain(
      'docs/desktop.md:3: claims macOS .tar.gz archive is updater-only',
    )
    expect(linuxMaskCheck).toContain(
      'docs/desktop.md: "## Download and updates" must explain extracting Vela.app and moving/copying it to /Applications',
    )

    // Pass-after-fix: updated docs describe macos-arm64.tar.gz first-install plus optional .dmg.
    writeFileSync(
      join(root, 'docs/desktop.md'),
      [
        '# Vela Desktop',
        '## Download and updates',
        '- **macOS (Apple Silicon):** download `Vela-<version>-macos-arm64.tar.gz` (also used by the in-app updater), verify it, extract `Vela.app`, and move `Vela.app` to `/Applications`. When a release also includes `Vela-<version>-macos-arm64.dmg` (`--with-dmg` or `desktop-v0.17.3`), open the `.dmg` and drag `Vela.app` to `/Applications`.',
        '- **Linux (x64):** extract the `Vela-<version>-linux-x64.tar.gz` archive and run `Vela` from the extracted directory.',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/index.md'),
      [
        '# Vela documentation',
        '## Run Vela Desktop',
        'On Apple Silicon, download `Vela-<version>-macos-arm64.tar.gz`, verify it, extract `Vela.app`, and move `Vela.app` to `/Applications` (or use `Vela-<version>-macos-arm64.dmg` when included). On x64 Linux, extract `Vela-<version>-linux-x64.tar.gz` and run `Vela`.',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/upgrading.md'),
      [
        '`trusted_paths` in `$VELA_DIR/vela.db` (`env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>`, `env:<encodedName>:<posixCwd>`); `createRuntime({ agentDir })` stores in `<agentDir>/vela.db`',
        '',
        '### Personal Mac installation',
        '',
        'Download `Vela-<version>-macos-arm64.tar.gz`, verify the release, extract `Vela.app` (`tar -xzf Vela-<version>-macos-arm64.tar.gz`), and move `Vela.app` into `/Applications`. When a release also includes `Vela-<version>-macos-arm64.dmg`, open the `.dmg` and drag `Vela.app` to `/Applications`.',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'README.md'),
      '[Vela Desktop](docs/desktop.md) (`desktop-v…` macOS Apple Silicon `macos-arm64.tar.gz` — plus optional `.dmg` — and Linux x64 `linux-x64.tar.gz` bundles on GitHub Releases)\n',
    )
    expect(await checkDocsConsistency(root)).toEqual([])

    // When release-desktop.yml defaults tag pushes to VELA_DESKTOP_INCLUDE_DMG='1', the no-DMG-default errors do not fire.
    writeWorkflow(
      gha(
        "github.event_name == 'workflow_dispatch' && (inputs.include_dmg && '1' || '0') || '1'",
      ),
    )
    writeStaleMacDocs()
    expect(await checkDocsConsistency(root)).toEqual([])

    // Unrecognized VELA_DESKTOP_INCLUDE_DMG expressions fail loudly instead of silently disabling the gate.
    writeWorkflow(gha('inputs.include_dmg'))
    const unparseable = (await checkDocsConsistency(root)).join('\n')
    expect(unparseable).toContain(
      '.github/workflows/release-desktop.yml: unable to determine VELA_DESKTOP_INCLUDE_DMG tag-push default (#1415)',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#1429: AST producer scanner matches declared VelaEvent types against real runtime emitters', async () => {
  const sampleDeclared = extractDeclaredVelaEventTypes(
    [
      'export type VelaEvent =',
      "  | { type: 'agent_start'; input: string }",
      "  | { type: 'turn_start'; turn: number }",
      "  | ({ type: 'usage'; modelId: string })",
    ].join('\n'),
  )
  expect([...sampleDeclared].sort()).toEqual([
    'agent_start',
    'turn_start',
    'usage',
  ])

  const emitted = await collectEmittedExtensionNotificationEvents(REPO_ROOT)
  expect(emitted.has('provider_stream_event')).toBe(true)

  for (const unemitted of [
    'agent_settled',
    'agent_start',
    'bash_execution_update',
    'notify',
    'queue_update',
  ]) {
    expect(emitted.has(unemitted)).toBe(false)
  }

  for (const delivered of [
    'agent_end',
    'approval_requested',
    'audit',
    'auto_retry_end',
    'auto_retry_start',
    'compaction_end',
    'compaction_start',
    'message_end',
    'message_start',
    'message_update',
    'tool_execution_end',
    'tool_execution_start',
    'tool_execution_update',
    'turn_end',
    'turn_start',
    'usage',
  ]) {
    expect(emitted.has(delivered)).toBe(true)
  }
})

test('#1429: checkDocsConsistency catches unemitted extension notification events and false built-in message_committed usage claims', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-docs-events-gate-'))
  try {
    writeStorageDocs(root)
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '## [Unreleased]\n\n- `$VELA_DIR/vela.db` and `createRuntime({ agentDir })` at `<agentDir>/vela.db`.\n',
    )
    mkdirSync(join(root, 'packages/vela/src/driver/agent'), { recursive: true })
    mkdirSync(join(root, 'packages/vela/src/testing/core'), { recursive: true })
    mkdirSync(join(root, 'packages/vela/src/lark'), { recursive: true })

    // Synthetic events declaration + realistic runtime emitters + distractors (comments, testing/, consumer check, RuntimeEvent bus notify).
    writeFileSync(
      join(root, 'packages/vela/src/driver/agent/events.ts'),
      [
        'export type VelaEvent =',
        "  | { type: 'agent_start'; input: string }",
        "  | { type: 'turn_start'; turn: number }",
        "  | { type: 'usage'; modelId: string }",
        "  | { type: 'agent_end'; reason: 'done' }",
        "  | { type: 'queue_update'; steering: string[] }",
        "  | { type: 'agent_settled' }",
        "  | { type: 'bash_execution_update'; delta: string }",
        "  | { type: 'notify'; message: string; level: 'info' }",
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'packages/vela/src/driver/vela-driver.ts'),
      [
        'export class FakeDriver {',
        '  emit(_ev: unknown) {}',
        '  run(request: { onEvent: (p: unknown) => void }, eventBus: { append: (x: unknown) => void }) {',
        '    // agent_start and queue_update appear only in comments',
        "    this.emit({ type: 'turn_start', turn: 1 })",
        "    this.emit({ type: 'usage', modelId: 'mock' })",
        "    this.emit({ type: 'agent_end', reason: 'done' })",
        "    request.onEvent({ type: 'message_committed', runId: 'r1', messageId: 'm1', message: { role: 'assistant', content: 'ok' } })",
        "    request.onEvent({ type: 'notify', level: 'info', message: 'forwarded runtime event' })",
        "    eventBus.append({ payload: { type: 'notify', level: 'info', message: 'durable runtime event' } })",
        '  }',
        '}',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'packages/vela/src/lark/progress.ts'),
      "export function onEv(event: { type: string }) { if (event.type === 'agent_settled') return true; return false }\n",
    )
    writeFileSync(
      join(root, 'packages/vela/src/testing/core/record.ts'),
      "export function fakeEmit(emit: (e: unknown) => void) { emit({ type: 'agent_start', input: 'test' }); emit({ type: 'bash_execution_update', delta: 'x' }) }\n",
    )

    // Fail-before-fix: reproduces both #1429 defects from #1422.
    writeFileSync(
      join(root, 'docs/sessions.md'),
      [
        '$VELA_DIR/vela.db `createRuntime({ agentDir })` `<agentDir>/vela.db`',
        '',
        '## Usage',
        '',
        '- `runtime.sessions.inspect(sessionId)` returns totals.',
        '- Each request records tokens in `usage_records`.',
        '',
        'Extension `usage` notification events carry the same numbers per request; durable `message_committed` runtime events also include per-message `usage` (see [SDK](sdk.md#events)).',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/extensions.md'),
      [
        '#### Notification events',
        '',
        'Every [`VelaEvent`](../packages/vela/src/driver/agent/events.ts) is delivered to `vela.on(...)` handlers as a read-only notification.',
        '',
        '| Event | Fields |',
        '|---|---|',
        '| `agent_start` | `input` |',
        '| `turn_start` | `turn` |',
        '| `usage` | `modelId` |',
        '| `agent_end` | `reason` |',
        '| `queue_update` | `steering` |',
        '| `agent_settled` | *(none)* |',
        '| `bash_execution_update` | `delta` |',
        '| `notify` | `message`, `level` |',
      ].join('\n'),
    )

    const beforeFix = (await checkDocsConsistency(root)).join('\n')
    expect(beforeFix).toContain(
      'docs/sessions.md:8: claims built-in message_committed events include per-message usage',
    )
    expect(beforeFix).toContain(
      'docs/sessions.md: "## Usage" mentions message_committed without explicitly stating that built-in runs do not include usage on message_committed',
    )
    expect(beforeFix).toContain(
      'docs/extensions.md: "#### Notification events" claims every VelaEvent is delivered, but built-in runs do not emit agent_settled, agent_start, bash_execution_update, notify, queue_update',
    )
    for (const unemitted of [
      'agent_start',
      'queue_update',
      'agent_settled',
      'bash_execution_update',
      'notify',
    ]) {
      expect(beforeFix).toContain(
        `docs/extensions.md: notification event "${unemitted}" is documented as delivered in "#### Notification events" but has no runtime extension-notification emitter in packages/vela/src/`,
      )
    }
    expect(beforeFix).not.toContain('notification event "turn_start"')
    expect(beforeFix).not.toContain('notification event "usage"')
    expect(beforeFix).not.toContain('notification event "agent_end"')

    // Pass-after-fix: accurate docs pass cleanly.
    writeFileSync(
      join(root, 'docs/sessions.md'),
      [
        '$VELA_DIR/vela.db `createRuntime({ agentDir })` `<agentDir>/vela.db`',
        '',
        '## Usage',
        '',
        '- `runtime.sessions.inspect(sessionId)` returns totals.',
        '- Each request records tokens in `usage_records`.',
        '',
        'Extension `usage` notification events carry the same numbers per request. Durable `message_committed` runtime events emitted by built-in runs do **not** include `usage` — optional `usage` on `message_committed` is only attached for external transcript imports.',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'docs/extensions.md'),
      [
        '#### Notification events',
        '',
        'Built-in runs deliver the [`VelaEvent`](../packages/vela/src/driver/agent/events.ts) notifications below to `vela.on(...)` handlers.',
        '',
        '| Event | Fields |',
        '|---|---|',
        '| `turn_start` | `turn` |',
        '| `usage` | `modelId` |',
        '| `agent_end` | `reason` |',
        '',
        '##### Declared in `VelaEvent`, not delivered in built-in runs',
        '',
        '| Event | Fields |',
        '|---|---|',
        '| `agent_start` | `input` |',
        '| `queue_update` | `steering` |',
        '| `agent_settled` | *(none)* |',
        '| `bash_execution_update` | `delta` |',
        '| `notify` | `message`, `level` |',
      ].join('\n'),
    )
    expect(await checkDocsConsistency(root)).toEqual([])

    // Bidirectional check: if a runtime driver starts emitting agent_start, leaving it in the "not delivered" table fails.
    writeFileSync(
      join(root, 'packages/vela/src/driver/vela-driver.ts'),
      [
        'export class FakeDriver {',
        '  emit(_ev: unknown) {}',
        '  run(request: { onEvent: (p: unknown) => void }) {',
        "    this.emit({ type: 'agent_start', input: 'hi' })",
        "    this.emit({ type: 'turn_start', turn: 1 })",
        "    this.emit({ type: 'usage', modelId: 'mock' })",
        "    this.emit({ type: 'agent_end', reason: 'done' })",
        "    request.onEvent({ type: 'message_committed', runId: 'r1', messageId: 'm1', message: { role: 'assistant', content: 'ok' }, usage: { inputTokens: 1 } })",
        '  }',
        '}',
      ].join('\n'),
    )
    const afterEmitterAdded = (await checkDocsConsistency(root)).join('\n')
    expect(afterEmitterAdded).toContain(
      'docs/extensions.md: notification event "agent_start" is listed as not delivered in "#### Notification events" but packages/vela/src/ emits it',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
