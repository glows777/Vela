/**
 * Core canonical types for the unified local/remote transcript store.
 * Strictly Electron-free and cycle-free.
 */

import type { HerdrTerminal } from '../../../shared/herdr.ts'
import type { SessionBinding } from '../parsers/types.ts'

export type TranscriptIdMode = 'byte' | 'line'

export type ResolvedActiveBinding = {
  terminal: HerdrTerminal
  binding: SessionBinding
  homeDir: string
  agyDataDir?: string
  idMode?: TranscriptIdMode
}

export type TranscriptLineLocation = {
  lineNumber: number
  byteOffset: number
}

export type ZstdFileIdentity = {
  dev: string
  ino: string
  size: number
  mtimeMs: number
}
