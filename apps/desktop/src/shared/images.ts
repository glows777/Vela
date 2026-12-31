import type { CANONICAL_PROTOCOL_MODELS } from './protocol/canonical-models.ts'
import type { InferModelMap } from './protocol/contract.ts'

type M = InferModelMap<typeof CANONICAL_PROTOCOL_MODELS>

type OutputImageRef = M['OutputImageRef']
export type OutputImage = M['OutputImage']
export type ToolOutputBlock = M['ToolOutputBlock']

export type ReadOutputImageInput = {
  sessionId: string
  ref: OutputImageRef
  thumbnail?: boolean
}

export function externalImageUrl(source: string): URL | undefined {
  try {
    const url = new URL(source)
    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password
    )
      return url
  } catch {
    // Relative paths and malformed URLs have no external image destination.
  }
}
