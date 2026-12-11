import { afterEach, expect, test } from 'bun:test'
import {
  clearSessionBranchDrafts,
  rememberBranchPath,
  rememberedBranchTip,
} from '../src/renderer/session/branch-drafts.ts'

const sessionIds = Array.from({ length: 13 }, (_, index) => `session-${index}`)

afterEach(() => {
  for (const id of sessionIds) clearSessionBranchDrafts(id)
})

test('the most recently visited sessions keep their remembered branch tips', () => {
  const path = [{ id: 'root', active: true }]
  for (const id of sessionIds.slice(0, 12))
    rememberBranchPath(id, path, `tip-${id}`)
  rememberBranchPath('session-0', path, 'revisited-tip')
  rememberBranchPath('session-12', path, 'latest-tip')

  expect(rememberedBranchTip('session-0', 'root')).toBe('revisited-tip')
  expect(rememberedBranchTip('session-1', 'root')).toBeUndefined()
  expect(rememberedBranchTip('session-12', 'root')).toBe('latest-tip')
})

test('the remembered path for a long session has a bounded number of entries', () => {
  const path = Array.from({ length: 257 }, (_, index) => ({
    id: `entry-${index}`,
    active: true,
  }))
  rememberBranchPath('session-0', path, 'leaf')

  expect(rememberedBranchTip('session-0', 'entry-0')).toBeUndefined()
  expect(rememberedBranchTip('session-0', 'entry-1')).toBe('leaf')
  expect(rememberedBranchTip('session-0', 'entry-256')).toBe('leaf')
  clearSessionBranchDrafts('session-0')
  expect(rememberedBranchTip('session-0', 'entry-256')).toBeUndefined()
})
