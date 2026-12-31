import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ChangedFileGroup } from '../src/renderer/inspector/change-branch-diff.tsx'
import type { WorkspaceChangedFile } from '../src/shared/workspace-inspector.ts'

describe('ChangedFileGroup bounded pagination and truncation summary', () => {
  test('caps initial rendered rows for huge dirty file lists and shows honest Showing first N of M summary', () => {
    const files: WorkspaceChangedFile[] = Array.from(
      { length: 500 },
      (_, idx) => ({
        path: `src/file-${String(idx).padStart(4, '0')}.ts`,
        status: 'M',
        staged: false,
        additions: 1,
        deletions: 0,
        binary: false,
      }),
    )

    const html = renderToStaticMarkup(
      createElement(ChangedFileGroup, {
        label: 'Unstaged changes',
        heading: 'Changes',
        actionLabel: 'Stage all',
        files,
        busy: false,
        onBulkAction: () => {},
        onSelect: () => {},
      }),
    )

    const rowMatches = html.match(/<li\b/g) ?? []
    expect(rowMatches.length).toBeLessThan(500)
    expect(rowMatches.length).toBeGreaterThan(0)
    expect(html).toContain(`Showing first ${rowMatches.length} of 500 files`)
  })
})
