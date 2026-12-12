import { expect, test } from 'bun:test'
import {
  approvalDrafts,
  reconcileApprovalDrafts,
} from '../src/renderer/components/approval-drafts.ts'

test('external resolution clears only the answer that no longer has a pending request', () => {
  approvalDrafts.set('resolved', 'Already answered')
  approvalDrafts.set('pending', 'Still writing')
  try {
    reconcileApprovalDrafts(['pending'])
    expect(approvalDrafts.has('resolved')).toBe(false)
    expect(approvalDrafts.get('pending')).toBe('Still writing')
  } finally {
    approvalDrafts.clear()
  }
})
