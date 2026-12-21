export type OutputImageRef =
  | {
      kind: 'message'
      messageId: string
      part: number
      callId?: string
      item?: number
    }
  | { kind: 'native'; messageId: string; callId: string; item: number }
  | { kind: 'event'; seq: number; runId: string; callId: string; item: number }
  | { kind: 'delivered'; messageId: string; blobId: string; proof: string }

export type OutputImage = {
  name: string
  ref?: OutputImageRef
  width?: number
  height?: number
}

export type ReadOutputImageInput = {
  sessionId: string
  ref: OutputImageRef
  thumbnail?: true
}

export type ReadWorkspaceImageInput = {
  sessionId: string
  path: string
  thumbnail?: boolean
}

export type ToolOutputBlock =
  | { type: 'text'; index: number; text: string }
  | { type: 'image'; index: number; image: OutputImage }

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
