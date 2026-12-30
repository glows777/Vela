/**
 * Terminal-scoped React Context wiring `vela-ui` interactive views to direct
 * chat submission (`sendToAgent`, approved `2A`), clipboard copying, read-only
 * gating, and scope teardown across all 5 Herdr engines (`claude`, `codex`,
 * `pi`, `agy`, `vela`) and Projects threads.
 */

import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import {
  acquireIntelligentUiScope,
  boundIntelligentUiId,
  getClipboardCopyFn,
  getIntelligentUiBridge,
  releaseIntelligentUiScope,
} from './intelligent-ui-lifecycle.ts'

export type IntelligentUiContextValue = {
  /** Logical scope for sandbox pool isolation & terminal teardown. */
  scope: string
  /** Direct-send callback (`2A`) invoked by `sendToAgent(text)` and `Fix in chat`. */
  sendToAgent?: (text: string) => Promise<void> | void
  /** Clipboard copy callback (defaults to `window.vela.copyMessageCode`). */
  copyText?: (text: string) => Promise<void> | void
  /** Gates direct sending on read-only, archived, finished, or non-GUI views. */
  disabled?: boolean
}

export const IntelligentUiContext = createContext<
  IntelligentUiContextValue | undefined
>(undefined)

export function useIntelligentUiContext():
  | IntelligentUiContextValue
  | undefined {
  return useContext(IntelligentUiContext)
}

export function useIntelligentUiScopeCleanup(scope: string): void {
  useEffect(() => {
    acquireIntelligentUiScope(scope)
    return () => {
      releaseIntelligentUiScope(scope, () => {
        const bridge = getIntelligentUiBridge()
        if (bridge) {
          void bridge.disposeScope(scope).catch(() => {})
        }
      })
    }
  }, [scope])
}

async function defaultCopyText(text: string): Promise<void> {
  const copy = getClipboardCopyFn()
  if (!copy) {
    throw new Error('Clipboard bridge unavailable')
  }
  await copy(text)
}

export type UseHerdrIntelligentUiOptions = {
  address: string
  isLive: boolean
  isGuiChat: boolean
  busy?: boolean
  activeAddressRef: RefObject<string>
  onSend: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
}

/**
 * Thin Herdr adapter wiring all 5 Herdr engines (`claude`, `codex`, `pi`, `agy`, `vela`)
 * to `IntelligentUiContext` while respecting live/GUI/busy/switch guards.
 */
export function useHerdrIntelligentUi({
  address,
  isLive,
  isGuiChat,
  busy = false,
  activeAddressRef,
  onSend,
}: UseHerdrIntelligentUiOptions): IntelligentUiContextValue {
  const scope = useMemo(
    () => boundIntelligentUiId(`herdr:${address}`),
    [address],
  )
  useIntelligentUiScopeCleanup(scope)

  const disabled = !isLive || !isGuiChat
  const busyRef = useRef(busy)
  busyRef.current = busy
  const inFlightRef = useRef(false)

  const sendToAgent = useCallback(
    async (text: string): Promise<void> => {
      if (disabled || busyRef.current || inFlightRef.current) {
        throw new Error('Terminal cannot accept messages right now')
      }
      const body = text.trim()
      if (!body) return
      inFlightRef.current = true
      try {
        const sent = await onSend(
          body,
          undefined,
          () => activeAddressRef.current === address,
        )
        if (!sent) throw new Error('Message was not sent')
      } finally {
        inFlightRef.current = false
      }
    },
    [address, disabled, activeAddressRef, onSend],
  )

  return useMemo<IntelligentUiContextValue>(
    () => ({
      scope,
      sendToAgent: disabled ? undefined : sendToAgent,
      copyText: defaultCopyText,
      disabled,
    }),
    [scope, disabled, sendToAgent],
  )
}
