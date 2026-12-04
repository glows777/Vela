import { expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkDocsConsistency } from '../../scripts/check-docs-consistency.ts'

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
