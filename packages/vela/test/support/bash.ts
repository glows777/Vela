import { createBashTool } from '../../src/driver/tools/shell.ts'
import { resolveShellPath } from '../../src/shared/shell-path.ts'

export function createTestBashTool(cwd?: string) {
  return createBashTool(cwd, {
    shellPath: resolveShellPath(undefined, {
      platform: process.platform,
      env: process.env,
    }),
  })
}

export const testBashTool = createTestBashTool()
