/**
 * Focused `⌘F` / `Ctrl+F` (`FIND_IN_SESSION_EVENT`) find-bar state hook for `HerdrChatView`,
 * resetting cleanly on `terminal.address` switches while `<HerdrChatView />` stays mounted.
 */

import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { attachmentMimeType } from '../../shared/attachment-mime.ts'
import type { ComposerAttachment, Message } from '../../shared/bridge.ts'
import { restoreDraft } from '../../shared/draft.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrQueueAttachmentInput,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
  type HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { isNonJsonlSlashCommand } from '../../shared/herdr-slash-echo.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import {
  prependHerdrOpenArtifactContext,
  readHerdrOpenArtifactContextPrefix,
} from '../artifacts/herdr-artifacts-hook.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import type { Conversation } from '../components/conversation.tsx'
import { readyFile } from '../components/draft-files.ts'
import { errorMessage } from '../errors.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { resolveUiSlashSubmission } from '../intelligent-ui/ui-command.ts'
import { openDesktopFolder } from '../owner-api.ts'
import { useStoreSelector } from '../store.ts'
import {
  resolveExternalTerminalName,
  useTerminalProfile,
} from '../terminal-profile-store.ts'
import { vela } from '../vela.ts'
import {
  type HerdrMessageAttachment,
  isImageAttachmentName,
  seedHerdrAttachmentPreview,
} from './herdr-attachment-chips.tsx'
import type { HerdrModelControlHandle } from './herdr-model-picker.tsx'
import { trySubmitSideChat } from './herdr-side-chat-store.ts'
import { detectHerdrUsageLimit } from './herdr-usage-limit.tsx'
import { sanitizePutFilename } from './view-helpers.ts'

const PREVIEWABLE_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

function resolveOptimisticPreview(
  name: string,
  mimeType: string | undefined,
  dataBase64: string,
  isImage: boolean,
): string | undefined {
  if (!isImage || !dataBase64) return undefined
  const raw = attachmentMimeType(name, mimeType)?.toLowerCase()
  const normalized = raw === 'image/jpg' ? 'image/jpeg' : raw
  if (!normalized || !PREVIEWABLE_RASTER_MIMES.has(normalized)) return undefined
  return `data:${normalized};base64,${dataBase64}`
}

function joinHerdrMessageLines(
  body: string,
  extras: readonly string[],
): string {
  if (extras.length === 0) return body
  return body ? `${body}\n${extras.join('\n')}` : extras.join('\n')
}

export function prepareHerdrSendAttachments(
  attachments: ComposerAttachment[] | undefined,
  t: TranslateFn = createTranslator(getLocaleState().locale),
):
  | { ok: true; items: HerdrMessageAttachment[] }
  | { ok: false; error: string } {
  const items: HerdrMessageAttachment[] = []
  for (const attachment of attachments ?? []) {
    if (attachment.size > HERDR_MAX_PUT_BYTES) {
      return {
        ok: false,
        error: t('herdr.upload.exceedsLimit', { name: attachment.name }),
      }
    }
    if (!attachment.dataBase64) {
      return {
        ok: false,
        error: t('herdr.upload.couldNotRead', { name: attachment.name }),
      }
    }
    const name = sanitizePutFilename(attachment.name)
    const isImage = attachment.isImage || isImageAttachmentName(name)
    const preview = resolveOptimisticPreview(
      name,
      attachment.mimeType,
      attachment.dataBase64,
      isImage,
    )
    items.push({
      name,
      isImage,
      ...(preview ? { preview } : {}),
    })
  }
  return { ok: true, items }
}

async function uploadHerdrAttachments(
  address: string,
  rawAttachments: readonly ComposerAttachment[],
  optimisticAttachments: readonly HerdrMessageAttachment[],
): Promise<string[]> {
  const uploadedPaths: string[] = []
  for (let i = 0; i < rawAttachments.length; i++) {
    const attachment = rawAttachments[i]!
    const uploaded = await vela.herdr.put(
      address,
      sanitizePutFilename(attachment.name),
      attachment.dataBase64!,
    )
    const preview = optimisticAttachments[i]?.preview
    if (preview && uploaded.path) {
      seedHerdrAttachmentPreview(address, uploaded.path, preview)
    }
    uploadedPaths.push(uploaded.path)
  }
  return uploadedPaths
}

/** Uploads attachments, prepends active Open Artifact selection context, and sends to Herdr. */
async function sendHerdrPayloadWithContext(options: {
  address: string
  cwd: string | undefined
  body: string
  attachments: readonly ComposerAttachment[] | undefined
  optimisticAttachments: readonly HerdrMessageAttachment[]
  isTuiCommand: boolean
}): Promise<boolean> {
  const uploadedPaths = await uploadHerdrAttachments(
    options.address,
    options.attachments ?? [],
    options.optimisticAttachments,
  )
  const payload = joinHerdrMessageLines(options.body, uploadedPaths)
  if (!payload) return false
  const skipArtifactContext =
    options.isTuiCommand || isNonJsonlSlashCommand(payload)
  const wire = skipArtifactContext
    ? payload
    : await prependHerdrOpenArtifactContext(
        options.address,
        options.cwd,
        payload,
      )
  await vela.herdr.send(options.address, wire)
  return true
}

function toHerdrQueueAttachments(
  rawAttachments: readonly ComposerAttachment[] | undefined,
): HerdrQueueAttachmentInput[] | undefined {
  if (!rawAttachments || rawAttachments.length === 0) return undefined
  return rawAttachments.map((attachment) => {
    const name = sanitizePutFilename(attachment.name)
    const mimeType = attachmentMimeType(name, attachment.mimeType)
    return {
      name,
      ...(mimeType ? { mimeType } : {}),
      isImage: attachment.isImage || isImageAttachmentName(name),
      size: attachment.size,
      dataBase64: attachment.dataBase64!,
    }
  })
}

function seedWarmPreviewsFromUploadedPaths(
  address: string,
  uploadedPaths: readonly string[],
  optimisticAttachments: readonly HerdrMessageAttachment[],
): void {
  for (let i = 0; i < uploadedPaths.length; i++) {
    const preview = optimisticAttachments[i]?.preview
    const path = uploadedPaths[i]
    if (preview && path) seedHerdrAttachmentPreview(address, path, preview)
  }
}

/** Shared Herdr composer/UI send, busy-queue, and native mid-turn steer callbacks. */
export function useHerdrSend({
  address,
  cwd,
  isWorking,
  enqueueOptimistic,
  rollbackOptimistic,
  askSideChat,
  isTuiCommand,
  isImmediateSlashCommand,
  shouldSkipOptimisticBubble,
  conversationRef,
  setPendingSendCount,
  setNotice,
  openInteractiveTerminal,
}: {
  address: string
  cwd: string
  isWorking: boolean
  enqueueOptimistic: (
    body: string,
    attachments: readonly HerdrMessageAttachment[],
  ) => string
  rollbackOptimistic: (id: string) => void
  askSideChat: (question: string) => void
  isTuiCommand: (body: string) => boolean
  isImmediateSlashCommand?: (body: string) => boolean
  shouldSkipOptimisticBubble: (body: string) => boolean
  conversationRef: RefObject<Conversation | null>
  setPendingSendCount: Dispatch<SetStateAction<number>>
  setNotice: (notice: string | null) => void
  openInteractiveTerminal: () => void
}) {
  const { t } = useI18n()
  const isWorkingRef = useRef(isWorking)
  isWorkingRef.current = isWorking

  const submitWithMode = useCallback(
    async (
      mode: 'default' | 'steer',
      text: string,
      attachments: ComposerAttachment[] | undefined,
      isCurrent: () => boolean,
    ): Promise<boolean> => {
      setNotice(null)
      const side = trySubmitSideChat(text, attachments, askSideChat, t)
      if (side.handled) {
        if (side.notice && isCurrent()) setNotice(side.notice)
        return side.accepted
      }

      const uiCmd = resolveUiSlashSubmission(text, t)
      if (uiCmd.kind === 'empty') {
        if (isCurrent()) setNotice(uiCmd.hint)
        return false
      }

      const prepared = prepareHerdrSendAttachments(attachments, t)
      if (!prepared.ok) {
        if (isCurrent()) setNotice(prepared.error)
        return false
      }

      const displayBody = text.trim()
      const wireBody = (
        uiCmd.kind === 'expand' ? uiCmd.expandedText : text
      ).trim()
      const optimisticAttachments = prepared.items
      if (!wireBody && optimisticAttachments.length === 0) return false
      const tuiCommand =
        optimisticAttachments.length === 0 && isTuiCommand(wireBody)
      const immediateSlash =
        tuiCommand ||
        (optimisticAttachments.length === 0 &&
          Boolean(isImmediateSlashCommand?.(wireBody)))
      const queueAttachments = toHerdrQueueAttachments(attachments)
      const extraWireText =
        wireBody !== displayBody ? { wireText: wireBody } : undefined

      if (!immediateSlash && mode === 'default' && isWorkingRef.current) {
        setPendingSendCount((count) => count + 1)
        try {
          const contextPrefix = await readHerdrOpenArtifactContextPrefix(
            address,
            cwd,
          )
          await vela.herdr.enqueueMessage({
            terminal: address,
            text: displayBody,
            ...extraWireText,
            ...(contextPrefix ? { contextPrefix } : {}),
            ...(queueAttachments ? { attachments: queueAttachments } : {}),
          })
          return true
        } catch (cause) {
          if (isCurrent()) setNotice(errorMessage(cause))
          return false
        } finally {
          if (isCurrent()) {
            setPendingSendCount((count) => Math.max(0, count - 1))
          }
        }
      }

      const skipOptimistic =
        tuiCommand ||
        (optimisticAttachments.length === 0 &&
          shouldSkipOptimisticBubble(wireBody))
      const optId = skipOptimistic
        ? null
        : enqueueOptimistic(displayBody || wireBody, optimisticAttachments)
      if (optId || (!tuiCommand && isNonJsonlSlashCommand(wireBody))) {
        conversationRef.current?.jumpToBottom()
      }
      setPendingSendCount((count) => count + 1)

      try {
        if (!immediateSlash && mode === 'steer') {
          const contextPrefix = await readHerdrOpenArtifactContextPrefix(
            address,
            cwd,
          )
          const res = await vela.herdr.steerMessage({
            terminal: address,
            text: displayBody,
            ...extraWireText,
            ...(contextPrefix ? { contextPrefix } : {}),
            ...(queueAttachments ? { attachments: queueAttachments } : {}),
          })
          if (!res.dispatched) {
            if (optId && isCurrent()) rollbackOptimistic(optId)
            return false
          }
          seedWarmPreviewsFromUploadedPaths(
            address,
            res.uploadedPaths,
            optimisticAttachments,
          )
          return true
        }

        const sent = await sendHerdrPayloadWithContext({
          address,
          cwd,
          body: wireBody,
          attachments,
          optimisticAttachments,
          isTuiCommand: tuiCommand,
        })
        if (!sent) {
          if (optId && isCurrent()) rollbackOptimistic(optId)
          return false
        }
        if (tuiCommand && isCurrent()) openInteractiveTerminal()
        return true
      } catch (cause) {
        if (isCurrent()) {
          if (optId) rollbackOptimistic(optId)
          setNotice(errorMessage(cause))
        }
        return false
      } finally {
        if (isCurrent()) {
          setPendingSendCount((count) => Math.max(0, count - 1))
        }
      }
    },
    [
      address,
      cwd,
      enqueueOptimistic,
      rollbackOptimistic,
      askSideChat,
      isTuiCommand,
      isImmediateSlashCommand,
      shouldSkipOptimisticBubble,
      conversationRef,
      setPendingSendCount,
      setNotice,
      openInteractiveTerminal,
      t,
    ],
  )

  const handleSend = useCallback(
    (
      text: string,
      attachments: ComposerAttachment[] | undefined,
      isCurrent: () => boolean,
    ) => submitWithMode('default', text, attachments, isCurrent),
    [submitWithMode],
  )

  const handleSteer = useCallback(
    (
      text: string,
      attachments: ComposerAttachment[] | undefined,
      isCurrent: () => boolean,
    ) => submitWithMode('steer', text, attachments, isCurrent),
    [submitWithMode],
  )

  return { handleSend, handleSteer }
}

/** Queue Dock action handlers (`Steer` / `Send now`, `Edit`, `Remove`, `Clear`) for `HerdrChatView`. */
export function useHerdrQueueDockActions({
  address,
  queue,
  activeAddressRef,
  enqueueOptimistic,
  rollbackOptimistic,
  shouldSkipOptimisticBubble,
  conversationRef,
  focusComposer,
  setNotice,
}: {
  address: string
  queue: HerdrTerminalQueueState | undefined
  activeAddressRef: RefObject<string>
  enqueueOptimistic: (
    body: string,
    attachments: readonly HerdrMessageAttachment[],
  ) => string
  rollbackOptimistic: (id: string) => void
  shouldSkipOptimisticBubble: (body: string) => boolean
  conversationRef: RefObject<Conversation | null>
  focusComposer: () => void
  setNotice: (notice: string | null) => void
}) {
  const [busyCounts, setBusyCounts] = useState<
    Readonly<Record<string, number>>
  >({})
  const busy = (busyCounts[address] ?? 0) > 0
  const queueRef = useRef(queue)
  queueRef.current = queue

  const handleSendNow = useCallback(
    (id?: string) => {
      const targetAddress = address
      setNotice(null)
      const items = queueRef.current?.items ?? []
      const target = id ? items.find((item) => item.id === id) : items[0]
      const optimisticAttachments: HerdrMessageAttachment[] =
        target?.attachments.map((att) => ({
          name: att.name,
          isImage: att.isImage,
        })) ?? []
      const skipOptimistic =
        !target ||
        (optimisticAttachments.length === 0 &&
          shouldSkipOptimisticBubble(target.text))
      const optId =
        target && !skipOptimistic
          ? enqueueOptimistic(target.text, optimisticAttachments)
          : null
      if (optId) conversationRef.current?.jumpToBottom()

      setBusyCounts((prev) => ({
        ...prev,
        [targetAddress]: (prev[targetAddress] ?? 0) + 1,
      }))
      void vela.herdr
        .sendQueuedNow({
          terminal: targetAddress,
          ...(id !== undefined ? { id } : {}),
        })
        .then((res) => {
          if (
            !res.dispatched &&
            optId &&
            activeAddressRef.current === targetAddress
          ) {
            rollbackOptimistic(optId)
          }
        })
        .catch((cause) => {
          if (activeAddressRef.current === targetAddress) {
            if (optId) rollbackOptimistic(optId)
            setNotice(errorMessage(cause))
          }
        })
        .finally(() => {
          setBusyCounts((prev) => {
            const nextCount = (prev[targetAddress] ?? 0) - 1
            if (nextCount > 0) return { ...prev, [targetAddress]: nextCount }
            if (!(targetAddress in prev)) return prev
            const next = { ...prev }
            delete next[targetAddress]
            return next
          })
        })
    },
    [
      address,
      activeAddressRef,
      enqueueOptimistic,
      rollbackOptimistic,
      shouldSkipOptimisticBubble,
      conversationRef,
      setNotice,
    ],
  )

  const handleEdit = useCallback(
    (id: string) => {
      const targetAddress = address
      setNotice(null)
      void vela.herdr
        .takeQueuedMessage({ terminal: targetAddress, id })
        .then((taken) => {
          if (!taken) return
          const draft = composerDraft(`herdr:${targetAddress}`)
          if (taken.text) {
            draft.write(
              draft.text ? restoreDraft(taken.text, draft.text) : taken.text,
            )
          }
          if (taken.attachments.length > 0) {
            draft.add(
              taken.attachments.map((att) =>
                readyFile({
                  id: crypto.randomUUID(),
                  name: att.name,
                  mimeType: att.mimeType ?? attachmentMimeType(att.name),
                  size: att.size,
                  isImage: att.isImage,
                  dataBase64: att.dataBase64,
                }),
              ),
            )
          }
          if (activeAddressRef.current === targetAddress) {
            focusComposer()
          }
        })
        .catch((cause) => {
          if (activeAddressRef.current === targetAddress) {
            setNotice(errorMessage(cause))
          }
        })
    },
    [address, activeAddressRef, focusComposer, setNotice],
  )

  const handleRemove = useCallback(
    (id: string) => {
      const targetAddress = address
      setNotice(null)
      void vela.herdr
        .removeQueuedMessage({ terminal: targetAddress, id })
        .catch((cause) => {
          if (activeAddressRef.current === targetAddress) {
            setNotice(errorMessage(cause))
          }
        })
    },
    [address, activeAddressRef, setNotice],
  )

  const handleClear = useCallback(() => {
    const targetAddress = address
    setNotice(null)
    void vela.herdr.clearQueue(targetAddress).catch((cause) => {
      if (activeAddressRef.current === targetAddress) {
        setNotice(errorMessage(cause))
      }
    })
  }, [address, activeAddressRef, setNotice])

  return {
    busy,
    handleSendNow,
    handleEdit,
    handleRemove,
    handleClear,
  }
}

/**
 * Lazy-mounts `HerdrTerminalStage` on first Terminal entry for the current live GUI session,
 * keeping it mounted (hidden) across `Chat <-> Terminal` toggles and immediately unmounting
 * when the session address changes, exits, leaves GUI chat, or its hidden tab falls back.
 */
export function useHerdrTerminalKeepAlive({
  canKeep,
  isTerminalMode,
  sessionAddress,
  activeTerminalAddress,
}: {
  canKeep: boolean
  isTerminalMode: boolean
  sessionAddress: string
  activeTerminalAddress: string
}): boolean {
  const [mountedTarget, setMountedTarget] = useState<{
    session: string
    active: string
  } | null>(null)

  useEffect(() => {
    if (!canKeep) {
      setMountedTarget(null)
      return
    }
    if (isTerminalMode) {
      setMountedTarget((prev) =>
        prev?.session === sessionAddress &&
        prev.active === activeTerminalAddress
          ? prev
          : { session: sessionAddress, active: activeTerminalAddress },
      )
      return
    }
    setMountedTarget((prev) =>
      prev &&
      prev.session === sessionAddress &&
      prev.active === activeTerminalAddress
        ? prev
        : null,
    )
  }, [canKeep, isTerminalMode, sessionAddress, activeTerminalAddress])

  if (!canKeep) return false
  return (
    isTerminalMode ||
    (mountedTarget?.session === sessionAddress &&
      mountedTarget.active === activeTerminalAddress)
  )
}

/** Terminal-scoped topbar & interrupt callbacks that guard stale async errors across switches. */
export function useHerdrTerminalActions(
  address: string,
  machine: string | null,
  cwd: string,
  activeAddressRef: RefObject<string>,
  setNotice: (notice: string | null) => void,
) {
  const { t } = useI18n()
  const defaultTerminal = useStoreSelector(
    (state) => state.settings?.defaultTerminal,
  )
  const { snapshot: terminalProfile } = useTerminalProfile(defaultTerminal)
  const canOpenLocalFolder = machine === null && Boolean(cwd)
  const openFolderTerminalLabel = canOpenLocalFolder
    ? t('herdr.spaceMenu.openFolderIn', {
        terminal: resolveExternalTerminalName(terminalProfile),
      })
    : undefined

  const handleOpenInHerdr = useCallback(async () => {
    setNotice(null)
    try {
      await vela.herdr.openInHerdr(address)
    } catch (cause) {
      if (activeAddressRef.current === address) {
        setNotice(errorMessage(cause))
      }
    }
  }, [address, activeAddressRef, setNotice])

  const handleOpenFolderInTerminal = useCallback(() => {
    if (!canOpenLocalFolder || !cwd) return
    setNotice(null)
    void openDesktopFolder(cwd, 'terminal').catch((cause) => {
      if (activeAddressRef.current === address) {
        setNotice(errorMessage(cause))
      }
    })
  }, [address, activeAddressRef, canOpenLocalFolder, cwd, setNotice])

  const handleCopyAddress = useCallback(() => {
    setNotice(null)
    void vela.copyMessageCode(address).catch((cause) => {
      if (activeAddressRef.current === address) {
        setNotice(errorMessage(cause))
      }
    })
  }, [address, activeAddressRef, setNotice])

  const handleStop = useCallback(() => {
    setNotice(null)
    void vela.herdr.interrupt(address).catch((cause) => {
      if (activeAddressRef.current === address) {
        setNotice(errorMessage(cause))
      }
    })
  }, [address, activeAddressRef, setNotice])

  return {
    handleOpenInHerdr,
    openFolderTerminalLabel,
    handleOpenFolderInTerminal: canOpenLocalFolder
      ? handleOpenFolderInTerminal
      : undefined,
    handleCopyAddress,
    handleStop,
  }
}

export function useHerdrCompactAndContinue({
  terminal,
  boundTranscript,
  isLive,
  isWorking,
  supportsCompact,
  handleSend,
  modelControlRef,
}: {
  terminal: HerdrTerminal
  boundTranscript: HerdrTranscriptState<Message> | null
  isLive: boolean
  isWorking: boolean
  supportsCompact: boolean
  handleSend: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  modelControlRef: RefObject<HerdrModelControlHandle | null>
}) {
  const activeAddressRef = useRef(terminal.address)
  activeAddressRef.current = terminal.address
  const [dismissed, setDismissed] = useState<{
    address: string
    signature: string
  } | null>(null)

  const detected = useMemo(
    () => detectHerdrUsageLimit(terminal, boundTranscript),
    [terminal, boundTranscript],
  )
  const usageLimit =
    detected &&
    !(
      dismissed?.address === terminal.address &&
      dismissed.signature === detected.signature
    )
      ? detected
      : null

  const onDismissUsageLimit = useCallback(() => {
    if (detected) {
      setDismissed({ address: terminal.address, signature: detected.signature })
    }
  }, [detected, terminal.address])

  const onCompact = useMemo(
    () =>
      supportsCompact && isLive
        ? () =>
            void handleSend(
              '/compact',
              undefined,
              () => activeAddressRef.current === terminal.address,
            )
        : undefined,
    [supportsCompact, isLive, handleSend, terminal.address],
  )

  const onContinue = useMemo(
    () =>
      isLive
        ? async () => {
            if (detected) {
              setDismissed({
                address: terminal.address,
                signature: detected.signature,
              })
            }
            return handleSend(
              'Continue',
              undefined,
              () => activeAddressRef.current === terminal.address,
            )
          }
        : undefined,
    [isLive, detected, handleSend, terminal.address],
  )

  const onSwitchAndContinue = useCallback(() => {
    modelControlRef.current?.openModelForContinue()
  }, [modelControlRef])

  return {
    onCompact,
    compactDisabled: isWorking || terminal.status?.state === 'blocked',
    onContinue,
    usageLimit,
    onSwitchAndContinue,
    onDismissUsageLimit,
  }
}
