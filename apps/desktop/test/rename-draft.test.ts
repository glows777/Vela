import { afterEach, expect, test } from 'bun:test'
import {
  editRenameDraft,
  openRenameDraft,
  renameDraftFor,
  takeRenameDraft,
} from '../src/renderer/session/rename-draft.ts'

afterEach(() => {
  takeRenameDraft()
})

test('a rename draft is read back by the session it was opened on', () => {
  expect(renameDraftFor('s1')).toBeUndefined()

  openRenameDraft('s1', 'Nightly report')
  editRenameDraft('s1', 'Weekly report')

  // The view that shows the session is mounted again after a refresh; its state is gone, so the
  // draft has to come from here.
  expect(renameDraftFor('s1')).toEqual({
    sessionId: 's1',
    name: 'Weekly report',
  })
  expect(renameDraftFor('s2')).toBeUndefined()
})

test('editing another session leaves the open draft alone', () => {
  openRenameDraft('s1', 'One')
  editRenameDraft('s2', 'Two')

  expect(renameDraftFor('s1')?.name).toBe('One')
  expect(renameDraftFor('s2')).toBeUndefined()
})

test('taking the draft closes the form and names the session it was opened on', () => {
  openRenameDraft('s1', 'Nightly report')

  expect(takeRenameDraft()).toEqual({
    sessionId: 's1',
    name: 'Nightly report',
  })
  expect(renameDraftFor('s1')).toBeUndefined()
  expect(takeRenameDraft()).toBeUndefined()
})

test('opening a rename on another session discards the previous draft', () => {
  openRenameDraft('s1', 'One')
  openRenameDraft('s2', 'Two')

  expect(renameDraftFor('s1')).toBeUndefined()
  expect(renameDraftFor('s2')?.name).toBe('Two')
})
