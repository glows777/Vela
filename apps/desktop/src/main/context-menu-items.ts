import type { ContextMenuItem } from '../shared/bridge.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../shared/i18n/index.ts'

export const MAX_CONTEXT_MENU_ITEMS = 40

export type OpenDialogProperty =
  | 'openDirectory'
  | 'openFile'
  | 'multiSelections'

export interface OpenDialogConfig {
  properties: OpenDialogProperty[]
  title: string
  buttonLabel: string
}

export type DefaultContextMenuDescriptor =
  | { type: 'separator' }
  | {
      label: string
      role: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
      enabled?: boolean
    }

/** Builds localized native open-dialog options for folder or file pickers. */
export function buildOpenDialogOptions(
  properties: OpenDialogProperty[],
  locale: SupportedLocale = DEFAULT_LOCALE,
): OpenDialogConfig {
  const t = createTranslator(locale)
  const isDirectory = properties.includes('openDirectory')
  return {
    properties,
    title: isDirectory
      ? t('main.dialog.chooseFolder')
      : t('main.dialog.chooseFiles'),
    buttonLabel: t('main.dialog.openButton'),
  }
}

/** Builds localized default Cut/Copy/Paste context menu descriptors for editable or selected text. */
export function buildDefaultContextMenuDescriptors(
  params: {
    isEditable: boolean
    selectionText: string
    editFlags: {
      canUndo: boolean
      canRedo: boolean
      canCut: boolean
      canCopy: boolean
      canPaste: boolean
      canSelectAll: boolean
    }
  },
  locale: SupportedLocale = DEFAULT_LOCALE,
): DefaultContextMenuDescriptor[] {
  const t = createTranslator(locale)
  if (params.isEditable) {
    return [
      {
        label: t('main.menu.undo'),
        role: 'undo',
        enabled: params.editFlags.canUndo,
      },
      {
        label: t('main.menu.redo'),
        role: 'redo',
        enabled: params.editFlags.canRedo,
      },
      { type: 'separator' },
      {
        label: t('main.menu.cut'),
        role: 'cut',
        enabled: params.editFlags.canCut,
      },
      {
        label: t('main.menu.copy'),
        role: 'copy',
        enabled: params.editFlags.canCopy,
      },
      {
        label: t('main.menu.paste'),
        role: 'paste',
        enabled: params.editFlags.canPaste,
      },
      {
        label: t('main.menu.selectAll'),
        role: 'selectAll',
        enabled: params.editFlags.canSelectAll,
      },
    ]
  }
  if (params.selectionText.trim().length > 0) {
    return [{ label: t('main.menu.copy'), role: 'copy' }]
  }
  return []
}

/**
 * Normalizes renderer-supplied context menu items at the IPC boundary:
 * drops blank labels, caps length, and collapses/trims separators.
 */
export function sanitizeContextMenuItems(
  items: readonly ContextMenuItem[],
): ContextMenuItem[] {
  if (!Array.isArray(items)) return []
  const out: ContextMenuItem[] = []
  for (const item of items) {
    if (out.length >= MAX_CONTEXT_MENU_ITEMS) break
    if (!item || typeof item !== 'object') continue
    if (item.type === 'separator') {
      if (out.length === 0 || out[out.length - 1]?.type === 'separator') {
        continue
      }
      out.push({ type: 'separator' })
      continue
    }
    if (
      typeof item.id !== 'string' ||
      item.id.trim().length === 0 ||
      typeof item.label !== 'string' ||
      item.label.trim().length === 0
    ) {
      continue
    }
    out.push({
      id: item.id,
      label: item.label.trim(),
      ...(typeof item.enabled === 'boolean' ? { enabled: item.enabled } : {}),
    })
  }
  while (out[out.length - 1]?.type === 'separator') {
    out.pop()
  }
  return out
}
