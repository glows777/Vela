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

export function createSearchTools(cwd: string): ToolDefinition[] {
  return [
    createListDirectoryTool(cwd),
    createGrepTool(cwd),
    createFindTool(cwd),
  ]
}
