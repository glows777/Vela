/**
 * Core canonical types for the unified local/remote transcript store.
 * Strictly Electron-free and cycle-free.
 */

export type TranscriptIdMode = 'byte' | 'line'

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
