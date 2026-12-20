import type { BinaryResolver } from './binaries.ts'
import {
  createEditFileTool,
  createListDirectoryTool,
  createReadFileTool,
  createWriteFileTool,
} from './file.ts'
import type { ToolDefinition } from './registry.ts'
import { createFindTool, createGrepTool } from './search.ts'
import { createBashTool } from './shell.ts'

export function createCoreTools(cwd: string): ToolDefinition[] {
  return [
    createReadFileTool(cwd),
    createBashTool(cwd),
    createEditFileTool(cwd),
    createWriteFileTool(cwd),
  ]
}

export function createSearchTools(
  cwd: string,
  resolveBinary?: BinaryResolver,
): ToolDefinition[] {
  return [
    createListDirectoryTool(cwd),
    createGrepTool(cwd, resolveBinary),
    createFindTool(cwd, resolveBinary),
  ]
}
