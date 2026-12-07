import type { ContextMenuItem } from '../shared/bridge.ts'

export const MAX_CONTEXT_MENU_ITEMS = 40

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
