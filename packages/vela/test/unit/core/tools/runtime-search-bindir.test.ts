import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntimeSessionToolRegistry } from '../../../../src/driver/runtime-tools.ts'
import { MemoryStore } from '../../../../src/runtime/memory/index.ts'
import { silentLogger } from '../../../../src/shared/logger.ts'

const originalPath = process.env.PATH
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  process.env.PATH = originalPath
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('createRuntimeSessionToolRegistry search binDir wiring', () => {
  test.skipIf(process.platform === 'win32')(
    'resolves fd and rg from <agentDir>/bin when absent from PATH',
    async () => {
      const root = makeTempDir('vela-runtime-search-bindir-')
      const agentDir = join(root, 'agent')
      const binDir = join(agentDir, 'bin')
      const cwd = join(root, 'workspace')
      const emptyPathDir = join(root, 'empty-path')
      mkdirSync(binDir, { recursive: true })
      mkdirSync(cwd, { recursive: true })
      mkdirSync(emptyPathDir, { recursive: true })
      writeFileSync(join(cwd, 'hello.ts'), 'export const greeting = "hello"\n')

      const fakeFd = join(binDir, 'fd')
      writeFileSync(fakeFd, '#!/bin/sh\nprintf "%s\\n" "$PWD/hello.ts"\n')
      chmodSync(fakeFd, 0o755)

      const fakeRg = join(binDir, 'rg')
      const matchJson = JSON.stringify({
        type: 'match',
        data: {
          path: { text: join(cwd, 'hello.ts') },
          lines: { text: 'export const greeting = "hello"\n' },
          line_number: 1,
        },
      })
      writeFileSync(fakeRg, `#!/bin/sh\nprintf '%s\\n' '${matchJson}'\n`)
      chmodSync(fakeRg, 0o755)

      process.env.PATH = emptyPathDir
      const mem = new MemoryStore(join(agentDir, 'memory'))
      const registry = createRuntimeSessionToolRegistry({
        agentDir,
        spillDir: join(agentDir, 'spill'),
        cwd,
        logger: silentLogger,
        memoryGlobal: mem,
        memoryLocal: () => mem,
        offline: true,
      })

      const findTool = registry.get('find')
      const grepTool = registry.get('grep')
      expect(findTool).toBeDefined()
      expect(grepTool).toBeDefined()

      const findResult = await findTool!.execute({ pattern: '*.ts' }, undefined)
      expect(String(findResult)).toContain('hello.ts')

      const grepResult = await grepTool!.execute(
        { pattern: 'greeting' },
        undefined,
      )
      expect(String(grepResult)).toContain('hello.ts:1:')
    },
  )

  test('reports VELA_OFFLINE instead of missing binDir when agentDir is wired and offline=true', async () => {
    const root = makeTempDir('vela-runtime-search-offline-')
    const agentDir = join(root, 'agent')
    const cwd = join(root, 'workspace')
    const emptyPathDir = join(root, 'empty-path')
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    mkdirSync(emptyPathDir, { recursive: true })

    process.env.PATH = emptyPathDir
    const mem = new MemoryStore(join(agentDir, 'memory'))
    const registry = createRuntimeSessionToolRegistry({
      agentDir,
      spillDir: join(agentDir, 'spill'),
      cwd,
      logger: silentLogger,
      memoryGlobal: mem,
      memoryLocal: () => mem,
      offline: true,
    })

    const findTool = registry.get('find')
    expect(findTool).toBeDefined()
    await expect(
      findTool!.execute({ pattern: '*.ts' }, undefined),
    ).rejects.toThrow(/VELA_OFFLINE is set/)
  })
})
