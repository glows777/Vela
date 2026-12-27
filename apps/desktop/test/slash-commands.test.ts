import { describe, expect, test } from 'bun:test'
import {
  filterSlashCommands,
  getActiveSlashQuery,
  parseSlashInput,
  type SlashCommandItem,
} from '../src/renderer/components/slash-commands.ts'

describe('desktop slash-commands', () => {
  test('parses slash inputs, active queries, and ranks prefix matches before description matches', () => {
    expect(parseSlashInput('/thinking high')).toEqual({
      name: 'thinking',
      args: 'high',
    })
    expect(parseSlashInput('hello /model')).toBeNull()
    expect(getActiveSlashQuery('/mod')).toBe('mod')
    expect(getActiveSlashQuery('/model gpt-5')).toBeNull()
    expect(getActiveSlashQuery('hello')).toBeNull()

    const cmds: SlashCommandItem[] = [
      {
        name: 'ui',
        description: 'Generate an interactive component view',
        category: 'builtin',
      },
      {
        name: 'compact',
        description: 'Summarize and compact conversation context',
        category: 'builtin',
      },
      {
        name: 'btw',
        description: 'Ask a read-only side question without compacting',
        category: 'builtin',
      },
    ]
    const filtered = filterSlashCommands(cmds, 'comp')
    expect(filtered[0]?.name).toBe('compact')
    expect(filtered.map((c) => c.name)).toContain('ui')
  })
})
