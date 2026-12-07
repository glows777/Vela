import { expect, test } from 'bun:test'
import {
  MAX_CONTEXT_MENU_ITEMS,
  sanitizeContextMenuItems,
} from '../src/main/context-menu-items.ts'

test('sanitizeContextMenuItems trims blanks, collapses/strips separators, and caps item count', () => {
  expect(
    sanitizeContextMenuItems([
      { type: 'separator' },
      { id: 'empty', label: '   ' },
      { id: 'open', label: ' Open project ' },
      { type: 'separator' },
      { type: 'separator' },
      { id: '', label: 'Missing id' },
      { id: 'copy', label: 'Copy path', enabled: false },
      { type: 'separator' },
    ]),
  ).toEqual([
    { id: 'open', label: 'Open project' },
    { type: 'separator' },
    { id: 'copy', label: 'Copy path', enabled: false },
  ])

  const oversized = Array.from({ length: 50 }, (_, idx) => ({
    id: `item-${idx}`,
    label: `Item ${idx}`,
  }))
  expect(sanitizeContextMenuItems(oversized)).toHaveLength(
    MAX_CONTEXT_MENU_ITEMS,
  )
})
