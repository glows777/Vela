import { createContext } from 'react'

export type AssistantImageReader = {
  scopeKey?: string
  readImage: (
    path: string,
    opts?: { thumbnail?: boolean },
  ) => Promise<string | undefined>
}

export const AssistantImageContext = createContext<AssistantImageReader | null>(
  null,
)
