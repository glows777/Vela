import { createContext } from 'react'

export type AssistantImageReader = {
  scopeKey?: string
  /** Optional revision token that triggers silent background refresh of rendered local thumbnails. */
  refreshKey?: string
  readImage: (
    path: string,
    opts?: { thumbnail?: boolean },
  ) => Promise<string | undefined>
}

export const AssistantImageContext = createContext<AssistantImageReader | null>(
  null,
)
