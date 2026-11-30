import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  cleanupTestVelas,
  replayScenario,
  tempDir,
} from '@glows777/vela/testing'

afterEach(cleanupTestVelas)

test('umbrella replay retains its runtime assembly and replays scenario turns', async () => {
  const dir = tempDir('vela-replay-compat-')
  try {
    const path = join(dir.path, 'scenario.json')
    writeFileSync(
      path,
      JSON.stringify({
        inputs: ['Read the guide'],
        responses: [
          {
            toolCalls: [{ name: 'read', input: { path: 'guide.md' } }],
          },
          { text: 'Guide read' },
        ],
      }),
    )
    const { t, errors } = await replayScenario(path, {
      files: { 'guide.md': 'Use blue-green deployments for the service.' },
    })
    expect(errors).toEqual([undefined])
    expect(typeof t.runtime.sessions.inspect).toBe('function')
    expect(t.eventsOf('tool_finished')[0]).toMatchObject({
      toolName: 'read',
      isError: false,
    })
    expect(t.lastAssistantText()).toBe('Guide read')
  } finally {
    dir.cleanup()
  }
})
