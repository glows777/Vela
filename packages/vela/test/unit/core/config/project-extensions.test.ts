import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveBuiltinProfile } from '../../../../src/driver/builtin-profile.ts'
import { loadConfig } from '../../../../src/driver/config/settings.ts'
import { RuntimeExtensionHost } from '../../../../src/driver/runtime-extensions.ts'
import { ToolRegistry } from '../../../../src/driver/tools/registry.ts'
import { ModelRegistry } from '../../../../src/providers/models/index.ts'
import { silentLogger } from '../../../../src/shared/logger.ts'
import { tempDir } from '../../../../src/testing/core/index.ts'

function write(path: string) {
  writeFileSync(
    path,
    'throw new Error("descriptor discovery must never import code")',
  )
}

function writeNoopExtension(path: string) {
  writeFileSync(path, 'export default function () {}\n')
}

test('startup public extension view stays ordered while host provenance excludes project code and builtin overrides', async () => {
  const dir = tempDir()
  try {
    const user = join(dir.path, 'user'),
      cwd = join(dir.path, 'A'),
      project = join(cwd, '.vela')
    for (const base of [user, project])
      mkdirSync(join(base, 'extensions'), { recursive: true })
    write(join(user, 'extensions', 'user-discovered.ts'))
    write(join(user, 'user-listed.ts'))
    write(join(project, 'extensions', 'project-discovered.ts'))
    write(join(project, 'project-listed.ts'))
    writeFileSync(
      join(user, 'config.json'),
      JSON.stringify({
        extensions: ['-builtin:memory', './user-listed.ts'],
        extensionConfig: { plugin: { value: 'user' } },
      }),
    )
    writeFileSync(
      join(project, 'config.json'),
      JSON.stringify({
        extensions: ['+builtin:memory', './project-listed.ts'],
        extensionConfig: { plugin: { value: 'project' } },
      }),
    )
    const config = loadConfig({
      cwd,
      agentDir: user,
      trusted: true,
      builtins: ['memory', 'mcp'],
      defaultOffBuiltins: ['mcp'],
    })
    expect(config.extensions.map((e) => e.name)).toEqual([
      'memory',
      'user-discovered',
      'project-discovered',
      'user-listed',
      'project-listed',
    ])
    expect(config.sessionResources!.hostExtensions!.map((e) => e.name)).toEqual(
      ['user-discovered', 'user-listed'],
    )
    expect(config.sessionResources!.extensionBuiltins).toEqual({
      names: ['memory', 'mcp'],
      defaultOff: ['mcp'],
    })
    expect(config.userExtensionConfig.plugin).toEqual({ value: 'user' })
    expect(config.extensionConfig.plugin).toEqual({ value: 'project' })

    const userB = join(dir.path, 'user-b')
    const cwdB = join(dir.path, 'B')
    const projectB = join(cwdB, '.vela')
    mkdirSync(join(userB, 'extensions'), { recursive: true })
    mkdirSync(join(projectB, 'extensions'), { recursive: true })
    writeNoopExtension(join(projectB, 'extensions', 'project-discovered.ts'))
    writeNoopExtension(join(projectB, 'project-listed.ts'))

    const host = new RuntimeExtensionHost({
      agentDir: userB,
      models: new ModelRegistry(),
      logger: silentLogger,
    })
    await host.reload({
      configured: ['-builtin:memory'],
      extensionConfig: {},
    })
    const lease = await host.acquireHostSnapshot()
    try {
      const projectExtensions = [
        '+builtin:memory',
        join(projectB, 'project-listed.ts'),
      ]
      const profile = resolveBuiltinProfile({
        projectId: null,
        kind: 'chat',
        hasChannelBinding: false,
        host: lease.snapshot.builtins,
        projectExtensions,
        extraExtensions: [],
        noExtensions: false,
      })
      expect(profile.groups.get('memory')).toBe(true)
      const scoped = await host.createSessionRunner({
        cwd: cwdB,
        trusted: true,
        isLocalLocation: true,
        projectExtensions,
        extraExtensions: [],
        noExtensions: false,
        extensionConfig: {},
        registry: new ToolRegistry(),
        hostSnapshot: lease.snapshot,
      })
      expect(
        scoped.runner
          .loaded()
          .filter((e) => e.name !== 'auditLog')
          .map((e) => e.name),
      ).toEqual(['project-discovered', 'project-listed'])
      expect(scoped.errors).toEqual([])
      await scoped.runner.shutdown()
    } finally {
      lease.release()
      await host.shutdown()
    }
  } finally {
    dir.cleanup()
  }
})

test('denied and remote locations never discover or import local project code; missing explicit local file reports error', async () => {
  const dir = tempDir()
  try {
    const agentDir = join(dir.path, 'agent')
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(join(dir.path, '.vela/extensions'), { recursive: true })
    write(join(dir.path, '.vela/extensions', 'must-not-load.ts'))

    const host = new RuntimeExtensionHost({
      agentDir,
      models: new ModelRegistry(),
      logger: silentLogger,
    })
    await host.reload({ extensionConfig: {} })
    const lease = await host.acquireHostSnapshot()
    try {
      const denied = await host.createSessionRunner({
        cwd: dir.path,
        trusted: false,
        isLocalLocation: true,
        projectExtensions: ['/missing-explicit-file.ts'],
        extraExtensions: [],
        noExtensions: false,
        extensionConfig: {},
        registry: new ToolRegistry(),
        hostSnapshot: lease.snapshot,
      })
      expect(
        denied.runner.loaded().filter((e) => e.name !== 'auditLog'),
      ).toEqual([])
      expect(denied.errors).toEqual([])
      await denied.runner.shutdown()

      const remote = await host.createSessionRunner({
        cwd: dir.path,
        trusted: true,
        isLocalLocation: false,
        projectExtensions: ['/missing-explicit-file.ts'],
        extraExtensions: [],
        noExtensions: false,
        extensionConfig: {},
        registry: new ToolRegistry(),
        hostSnapshot: lease.snapshot,
      })
      expect(
        remote.runner.loaded().filter((e) => e.name !== 'auditLog'),
      ).toEqual([])
      expect(remote.errors).toEqual([])
      await remote.runner.shutdown()

      const missingDir = join(dir.path, 'missing-ext-project')
      mkdirSync(join(missingDir, '.vela'), { recursive: true })
      const missingLocal = await host.createSessionRunner({
        cwd: missingDir,
        trusted: true,
        isLocalLocation: true,
        projectExtensions: ['/missing-explicit-file.ts'],
        extraExtensions: [],
        noExtensions: false,
        extensionConfig: {},
        registry: new ToolRegistry(),
        hostSnapshot: lease.snapshot,
      })
      expect(missingLocal.errors.join(' ')).toContain(
        'Extension path does not exist',
      )
      await missingLocal.runner.shutdown()
    } finally {
      lease.release()
      await host.shutdown()
    }

    const sameDirHost = new RuntimeExtensionHost({
      agentDir: join(dir.path, '.vela'),
      models: new ModelRegistry(),
      logger: silentLogger,
    })
    const sameLease = await sameDirHost.acquireHostSnapshot()
    try {
      const sameScoped = await sameDirHost.createSessionRunner({
        cwd: dir.path,
        trusted: true,
        isLocalLocation: true,
        projectExtensions: [],
        extraExtensions: [],
        noExtensions: false,
        extensionConfig: {},
        registry: new ToolRegistry(),
        hostSnapshot: sameLease.snapshot,
      })
      expect(
        sameScoped.runner.loaded().filter((e) => e.name !== 'auditLog'),
      ).toEqual([])
      await sameScoped.runner.shutdown()
    } finally {
      sameLease.release()
      await sameDirHost.shutdown()
    }
  } finally {
    dir.cleanup()
  }
})
