import { describe, expect, test } from 'bun:test'
import {
  buildDesktopSlashCommands,
  filterSlashCommands,
  getActiveSlashQuery,
  parseSlashInput,
} from '../src/renderer/components/slash-commands.ts'
import type { SessionInspectionSummary } from '../src/shared/bridge.ts'

describe('desktop slash-commands', () => {
  test('includes TUI-parity builtins and merges inspection skills, templates, and commands', () => {
    const inspection: SessionInspectionSummary = {
      sessionId: 's1',
      cwd: '/tmp/ws',
      modelLabel: 'openai/gpt-5',
      thinkingLevel: 'medium',
      availableThinkingLevels: ['off', 'low', 'medium', 'high'],
      usage: { tokens: 100, contextWindow: 1000, percent: 10, costTotal: 0.01 },
      activeTools: ['read', 'bash'],
      skills: [{ name: 'tdd', description: 'Test-driven workflow' }],
      promptTemplates: [
        {
          name: 'review',
          description: 'Review staged diff',
          argumentHint: '[scope]',
        },
      ],
      commands: [
        {
          name: 'tasks',
          description: 'List background tasks',
          source: 'builtin',
        },
        {
          name: 'compact',
          description: 'Should not duplicate builtin',
          source: 'builtin',
        },
      ],
      extensions: [],
      hooks: { pre: [], post: [] },
      runningJobs: [],
      trusted: true,
    }

    const cmds = buildDesktopSlashCommands(inspection)
    const names = cmds.map((c) => c.name)
    expect(names).toContain('model')
    expect(names).toContain('thinking')
    expect(names).toContain('compact')
    expect(names).toContain('status')
    expect(names).toContain('context')
    expect(names).toContain('tasks')
    expect(names).toContain('skill:tdd')
    expect(names).toContain('review')
    expect(names.filter((n) => n === 'compact')).toHaveLength(1)
  })

  test('parses slash inputs, active queries, and ranks prefix matches before description matches', () => {
    expect(parseSlashInput('/thinking high')).toEqual({
      name: 'thinking',
      args: 'high',
    })
    expect(parseSlashInput('hello /model')).toBeNull()
    expect(getActiveSlashQuery('/mod')).toBe('mod')
    expect(getActiveSlashQuery('/model gpt-5')).toBeNull()
    expect(getActiveSlashQuery('hello')).toBeNull()

    const cmds = buildDesktopSlashCommands()
    const filtered = filterSlashCommands(cmds, 'comp')
    expect(filtered[0]?.name).toBe('compact')
  })

  test('filters session-only and local-only slash commands by context', () => {
    const emptyLocal = buildDesktopSlashCommands(undefined, {
      hasSession: false,
      isLark: false,
    }).map((c) => c.name)
    expect(emptyLocal).toContain('model')
    expect(emptyLocal).toContain('thinking')
    expect(emptyLocal).not.toContain('compact')
    expect(emptyLocal).not.toContain('approve')

    const larkSession = buildDesktopSlashCommands(undefined, {
      hasSession: true,
      isLark: true,
    }).map((c) => c.name)
    expect(larkSession).toContain('copy')
    expect(larkSession).toContain('name')
    expect(larkSession).not.toContain('model')
    expect(larkSession).not.toContain('thinking')
    expect(larkSession).not.toContain('approve')
  })
})
