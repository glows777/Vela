import { expect, test } from 'bun:test'
import { formatBranchPreview } from '../src/renderer/session/branch-tree.tsx'

test('formatBranchPreview strips Markdown pipe tables while preserving plain text', () => {
  expect(formatBranchPreview('Prepare checkout')).toBe('Prepare checkout')
  expect(
    formatBranchPreview(
      '| Module | File | Status |\n| --- | :---: | ---: |\n| Diff | `changes-view.tsx` | Ready |',
    ),
  ).toBe('Module File Status Diff `changes-view.tsx` Ready')
  expect(formatBranchPreview('  first line\n\n  second   line  ')).toBe(
    'first line second line',
  )
  expect(formatBranchPreview('keep-dashes---here')).toBe('keep-dashes---here')
  expect(formatBranchPreview('| --- | --- |')).toBe('')
})
