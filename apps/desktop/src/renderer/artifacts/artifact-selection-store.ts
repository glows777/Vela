/**
 * Lightweight per-scope selected-artifact store so sibling Project views
 * (`SessionView` inline cards and `SessionInspector` `Artifacts` tab) stay
 * synchronized without extra prop drilling through `ProjectPage`.
 */

import { useSyncExternalStore } from 'react'

const selectedByScope = new Map<string, string>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function setSelectedArtifactForScope(
  scope: string,
  artifactId: string | null,
): void {
  if (!artifactId) {
    if (!selectedByScope.delete(scope)) return
  } else {
    if (selectedByScope.get(scope) === artifactId) return
    selectedByScope.set(scope, artifactId)
  }
  emit()
}

export function useSelectedArtifactForScope(scope: string): string | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => selectedByScope.get(scope) ?? null,
    () => null,
  )
}
