import { expect, test } from 'bun:test'
import { openDatabase } from '../../../src/db/index.ts'
import {
  ProjectStore,
  SessionStoreControl,
} from '../../../src/runtime/domain.ts'

import { TimerScheduler } from '../../../src/runtime/timers.ts'

test('a hubless project routine creates its work session with Worker defaults', () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const project = new ProjectStore(db).create({
      name: 'Scheduled',
      hubSessionId: false,
      defaultModel: 'main-only',
      config: { threadDriver: 'pi' },
    })
    const timers = new TimerScheduler(db)
    const at = Date.parse('2026-11-29T00:00:00Z')
    timers.createRoutine({
      projectId: project.id,
      message: 'Check',
      schedule: { time: '00:00' },
      timezone: 'UTC',
      nowMs: at - 1000,
    })
    timers.tick(at)
    expect(
      new SessionStoreControl(db).list({ projectId: project.id }),
    ).toMatchObject([{ kind: 'work', driver: 'pi', model: null }])
  } finally {
    db.close()
  }
})

test('worker defaults follow the effective engine, legacy keys and explicit choices', () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const projects = new ProjectStore(db)
    const sessions = new SessionStoreControl(db)
    const project = projects.create({
      name: 'D2',
      defaultDriver: 'vela',
      defaultModel: 'main-model',
      defaultThinkingLevel: 'low',
      config: { threadDriver: 'codex' },
    })
    expect(sessions.get(project.hubSessionId!)).toMatchObject({
      driver: 'vela',
      model: 'main-model',
      thinkingLevel: 'low',
    })
    for (const kind of ['topic', 'work'] as const) {
      expect(sessions.create({ projectId: project.id, kind })).toMatchObject({
        driver: 'codex',
        model: null,
        thinkingLevel: null,
      })
    }
    projects.update(project.id, {
      config: {
        threadDriver: 'codex',
        topicModel: 'legacy-vela-model',
        topicThinkingLevel: 'high',
      },
    })
    expect(
      sessions.create({ projectId: project.id, kind: 'topic' }),
    ).toMatchObject({ driver: 'codex', model: null, thinkingLevel: null })
    projects.update(project.id, {
      config: { topicModel: 'legacy-model', topicThinkingLevel: 'high' },
    })
    expect(
      sessions.create({ projectId: project.id, kind: 'work' }),
    ).toMatchObject({ model: 'legacy-model', thinkingLevel: 'high' })
    projects.update(project.id, {
      config: {
        threadDriver: 'pi',
        threadModel: 'worker-model',
        topicModel: 'legacy-model',
        threadThinkingLevel: 'medium',
      },
    })
    expect(
      sessions.create({ projectId: project.id, kind: 'topic' }),
    ).toMatchObject({
      driver: 'pi',
      model: 'worker-model',
      thinkingLevel: 'medium',
    })
    expect(
      sessions.create({
        projectId: project.id,
        kind: 'work',
        driver: 'codex',
        model: 'chosen',
        thinkingLevel: 'high',
      }),
    ).toMatchObject({ driver: 'codex', model: 'chosen', thinkingLevel: 'high' })
    expect(
      sessions.create({ projectId: project.id, kind: 'work', driver: 'codex' }),
    ).toMatchObject({ driver: 'codex', model: null, thinkingLevel: null })
  } finally {
    db.close()
  }
})
