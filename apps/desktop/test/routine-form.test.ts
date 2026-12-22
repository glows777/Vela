import { expect, test } from 'bun:test'
import {
  defaultRoutineDateTime,
  formatRoutineSchedule,
  formatRoutineTargetLabel,
  formatWeekdayLabel,
  oneOffRoutineError,
} from '../src/renderer/routines/routine-form.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'

const zone = 'Asia/Shanghai'

test('new one-off routine defaults to a future local time after 09:00', () => {
  expect(
    defaultRoutineDateTime(zone, Date.parse('2026-12-12T15:32:45+08:00')),
  ).toEqual({
    date: '2026-12-12',
    time: '16:32',
  })
})

test('new one-off routine rolls the local date forward near midnight', () => {
  expect(
    defaultRoutineDateTime(zone, Date.parse('2026-12-12T23:32:45+08:00')),
  ).toEqual({
    date: '2026-12-13',
    time: '00:32',
  })
})

test('one-off fields use the selected project timezone', () => {
  const now = Date.parse('2026-12-12T15:32:45+08:00')
  expect(defaultRoutineDateTime('Pacific/Honolulu', now)).toEqual({
    date: '2026-12-11',
    time: '22:32',
  })
  expect(
    oneOffRoutineError('2026-12-11', '22:32', 'Pacific/Honolulu', now),
  ).toBe('')
})

test('one-off form rejects past, current-minute and invalid selections before submission', () => {
  const now = Date.parse('2026-12-12T15:32:45+08:00')
  for (const [date, time] of [
    ['2026-12-12', '09:00'],
    ['2026-12-12', '15:32'],
    ['2026-02-30', '16:00'],
  ]) {
    expect(oneOffRoutineError(date!, time!, zone, now)).toBe(
      'Choose a future date and time.',
    )
  }
  expect(oneOffRoutineError('2026-12-12', '15:33', zone, now)).toBe('')
})

test('one-off validation follows host daylight-saving resolution', () => {
  const now = Date.parse('2026-11-01T06:15:00Z')
  expect(
    oneOffRoutineError('2026-11-01', '01:45', 'America/New_York', now),
  ).toBe('Choose a future date and time.')
  expect(
    oneOffRoutineError('2026-11-01', '02:00', 'America/New_York', now),
  ).toBe('')
  expect(
    defaultRoutineDateTime(
      'America/New_York',
      Date.parse('2026-11-01T05:15:00Z'),
    ),
  ).toEqual({
    date: '2026-11-01',
    time: '02:15',
  })
})

test('routine form and schedule helpers localize cleanly to en and zh-Hans', () => {
  const tEn = createTranslator('en')
  const tZh = createTranslator('zh-Hans')
  const now = Date.parse('2026-12-12T15:32:45+08:00')

  expect(oneOffRoutineError('2026-12-12', '09:00', zone, now, tZh)).toBe(
    '请选择一个未来的日期和时间。',
  )
  expect(formatWeekdayLabel('mon', tEn)).toBe('Mon')
  expect(formatWeekdayLabel('mon', tZh)).toBe('周一')

  expect(
    formatRoutineSchedule(
      { schedule: { time: '09:00' }, scheduleText: 'Daily at 09:00' },
      tEn,
    ),
  ).toBe('Daily at 09:00')
  expect(
    formatRoutineSchedule(
      { schedule: { time: '09:00' }, scheduleText: 'Daily at 09:00' },
      tZh,
    ),
  ).toBe('每天 09:00')
  expect(
    formatRoutineSchedule(
      {
        schedule: { time: '14:30', days: ['mon', 'wed', 'fri'] },
        scheduleText: 'mon,wed,fri at 14:30',
      },
      tZh,
    ),
  ).toBe('周一, 周三, 周五 14:30')
  expect(
    formatRoutineSchedule(
      {
        schedule: { at: '2026-12-22T09:00:00Z' },
        scheduleText: '2026-12-22 17:00',
      },
      tZh,
    ),
  ).toBe('2026-12-22 17:00')

  expect(formatRoutineTargetLabel('Project default', tZh)).toBe('项目默认')
  expect(formatRoutineTargetLabel('Group channel', tZh)).toBe('群组频道')
  expect(formatRoutineTargetLabel('Topic: Release', tZh)).toBe('话题：Release')
  expect(formatRoutineTargetLabel('Session: Audit', tZh)).toBe('会话：Audit')
  expect(formatRoutineTargetLabel('Custom target', tZh)).toBe('Custom target')
})
