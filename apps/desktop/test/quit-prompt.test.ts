import { describe, expect, test } from 'bun:test'
import {
  createQuitAnswerQueue,
  isQuitConfirmation,
  parseQuitAnswers,
  QUIT_ANSWER_ENV,
  scriptedQuitResponse,
} from '../src/main/quit-prompt.ts'

const twoButtons = { buttons: ['Stop and quit', 'Cancel'], cancelId: 1 }
const threeButtons = {
  buttons: ['Stop and quit', 'Leave running and quit', 'Cancel'],
  cancelId: 2,
}

describe('scripted quit answer', () => {
  test('parses only the answers it understands, in order', () => {
    expect(parseQuitAnswers('cancel,stop')).toEqual(['cancel', 'stop'])
    expect(parseQuitAnswers(' LEAVE ,')).toEqual(['leave'])
    expect(parseQuitAnswers('quit,nope,stop')).toEqual(['stop'])
    expect(parseQuitAnswers(undefined)).toEqual([])
  })

  test('one run can answer several confirmations in order', () => {
    const next = createQuitAnswerQueue({ [QUIT_ANSWER_ENV]: 'cancel,stop' })
    expect(next()).toBe('cancel')
    expect(next()).toBe('stop')
    expect(next()).toBeUndefined()
  })

  test('picks Stop and quit by its label, not its position', () => {
    expect(scriptedQuitResponse(twoButtons, 'stop')).toEqual({ response: 0 })
    expect(
      scriptedQuitResponse(
        { buttons: ['Cancel', 'Stop and quit'], cancelId: 0 },
        'stop',
      ),
    ).toEqual({ response: 1 })
  })

  test('picks Cancel through cancelId, so a reordered box still cancels', () => {
    expect(scriptedQuitResponse(twoButtons, 'cancel')).toEqual({ response: 1 })
    expect(scriptedQuitResponse(threeButtons, 'cancel')).toEqual({
      response: 2,
    })
    expect(
      scriptedQuitResponse({ buttons: ['Stop and quit', 'Cancel'] }, 'cancel'),
    ).toEqual({ response: 1 })
  })

  test('Leave running and quit only exists in the three-button confirmation', () => {
    expect(scriptedQuitResponse(threeButtons, 'leave')).toEqual({ response: 1 })
    // The two-button confirmation has no such choice: the real dialog must stay, not a guess.
    expect(scriptedQuitResponse(twoButtons, 'leave')).toBeUndefined()
  })

  test('never answers a box that is not the quit confirmation', () => {
    expect(isQuitConfirmation(twoButtons)).toBe(true)
    expect(isQuitConfirmation({ buttons: ['OK'] })).toBe(false)
    expect(scriptedQuitResponse({ buttons: ['OK'] }, 'stop')).toBeUndefined()
    expect(scriptedQuitResponse({ buttons: ['OK'] }, 'cancel')).toBeUndefined()
  })

  test('no scripted answer leaves the native dialog alone', () => {
    expect(scriptedQuitResponse(twoButtons, undefined)).toBeUndefined()
    expect(createQuitAnswerQueue({})()).toBeUndefined()
  })
})
