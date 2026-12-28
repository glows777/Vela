import { describe, expect, test } from 'bun:test'
import { PROJECT_SUBCOMMANDS } from '../../src/cli/project/types.ts'
import { HELP, PROJECT_HELP, parseArgs, USAGE } from '../../src/cli/setup.ts'

describe('vela project argument parsing', () => {
  test('exposes project help in USAGE, HELP, PROJECT_HELP, and per-subcommand --help', () => {
    expect(USAGE).toContain('vela project <info | threads | propose')
    expect(HELP).toContain('vela project <subcommand> [options]')
    expect(PROJECT_HELP).toContain('VELA_PROJECT_API')
    expect(PROJECT_HELP).toContain('VELA_PROJECT_SOCK')
    expect(PROJECT_HELP).toContain('VELA_PROJECT_TOKEN')

    expect(parseArgs(['project', '--help']).projectHelp).toBe(PROJECT_HELP)
    expect(parseArgs(['project', '-h']).projectHelp).toBe(PROJECT_HELP)
    expect(
      parseArgs(['--agent-dir', '/tmp/custom', 'project', '--help']),
    ).toMatchObject({
      agentDir: '/tmp/custom',
      projectHelp: PROJECT_HELP,
    })

    for (const sub of PROJECT_SUBCOMMANDS) {
      const parsed = parseArgs(['project', sub, '--help'])
      expect(parsed.projectHelp).toContain(`vela project ${sub}`)
      expect(parsed.project).toBeUndefined()
    }
  })

  test('keeps non-project invocations unaffected', () => {
    expect(parseArgs(['-p', 'project'])).toMatchObject({
      print: true,
      messages: ['project'],
    })
    expect(parseArgs(['-p', 'project']).project).toBeUndefined()
    expect(parseArgs(['--', 'project', 'info'])).toMatchObject({
      messages: ['project', 'info'],
    })
    expect(parseArgs(['--', 'project', 'info']).project).toBeUndefined()
  })

  test('parses info, threads, propose, spawn, read, steer, resolve, and handoff', () => {
    expect(
      parseArgs([
        'project',
        '--project',
        'alpha',
        '--json',
        'info',
        '--agent-dir',
        '/tmp/vela',
      ]),
    ).toMatchObject({
      agentDir: '/tmp/vela',
      project: { subcommand: 'info', project: 'alpha', json: true },
    })

    expect(
      parseArgs([
        'project',
        'threads',
        '--status=waiting_human',
        '--proposals',
        '--json',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'threads',
        status: 'waiting_human',
        includeProposals: true,
        json: true,
      },
    })

    expect(
      parseArgs([
        'project',
        'propose',
        '--item',
        'Task A',
        '--item',
        '{"title":"Task B","engine":"codex"}',
        '--summary',
        'Split work',
        '--notify-main',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'propose',
        items: ['Task A', '{"title":"Task B","engine":"codex"}'],
        summary: 'Split work',
        notifyMain: true,
        json: false,
      },
    })

    expect(
      parseArgs(['project', 'propose', '--item', 'Task C', '--no-notify-main']),
    ).toMatchObject({
      project: {
        subcommand: 'propose',
        items: ['Task C'],
        notifyMain: false,
      },
    })

    expect(
      parseArgs([
        'project',
        'spawn',
        '--title',
        'Implement auth',
        '--prompt',
        'Add OAuth2 flow',
        '--repo',
        'backend',
        '--engine',
        'codex',
        '--model',
        'gpt-5',
        '--effort',
        'high',
        '--machine',
        'mbp',
        '--branch',
        'feat/auth',
        '--base-ref',
        'main',
        '--notify-main',
        '--no-setup-script',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'spawn',
        title: 'Implement auth',
        prompt: 'Add OAuth2 flow',
        repoId: 'backend',
        engine: 'codex',
        model: 'gpt-5',
        effort: 'high',
        machine: 'mbp',
        branchName: 'feat/auth',
        baseRef: 'main',
        notifyMain: true,
        runSetupScript: false,
      },
    })

    expect(
      parseArgs([
        'project',
        'read',
        'thr_1',
        '--limit',
        '50',
        '--screen',
        '--fresh',
        '--probe-approval',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'read',
        threadId: 'thr_1',
        limit: 50,
        includeScreen: true,
        fresh: true,
        probeApproval: true,
      },
    })

    expect(
      parseArgs([
        'project',
        'steer',
        'thr_1',
        '--no-wake',
        '--notify-main',
        '--',
        '--keep-going',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'steer',
        threadId: 'thr_1',
        text: '--keep-going',
        wakeIfSleeping: false,
        notifyMain: true,
      },
    })

    expect(
      parseArgs([
        'project',
        'steer',
        'thr_1',
        'Quiet follow-up',
        '--no-notify-main',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'steer',
        threadId: 'thr_1',
        text: 'Quiet follow-up',
        notifyMain: false,
      },
    })

    expect(
      parseArgs(['project', 'resolve', 'thr_1', '--summary', 'Landed PR #42']),
    ).toMatchObject({
      project: {
        subcommand: 'resolve',
        threadId: 'thr_1',
        summary: 'Landed PR #42',
      },
    })

    expect(
      parseArgs([
        'project',
        'report',
        'Found',
        'cross-thread',
        'blocker',
        '--json',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'report',
        summary: 'Found cross-thread blocker',
        json: true,
      },
    })

    expect(
      parseArgs(['project', 'report', '--stdin', '--thread', 'thr_7']),
    ).toMatchObject({
      project: {
        subcommand: 'report',
        stdin: true,
        threadId: 'thr_7',
      },
    })

    expect(
      parseArgs([
        'project',
        'handoff',
        '--engine',
        'claude',
        '--model',
        'sonnet',
        '--effort',
        'medium',
        '--reason',
        'Context rotation',
        '--delivery-mode',
        'send',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'handoff',
        engine: 'claude',
        model: 'sonnet',
        effort: 'medium',
        reason: 'Context rotation',
        deliveryMode: 'send',
      },
    })
  })

  test('parses memory, library, and message nested sub-actions', () => {
    expect(
      parseArgs(['project', 'memory', 'list', '--layer', 'account']),
    ).toMatchObject({
      project: { subcommand: 'memory', action: 'list', layer: 'account' },
    })
    expect(
      parseArgs(['project', 'memory', 'read', 'MEMORY.md', '--touch']),
    ).toMatchObject({
      project: {
        subcommand: 'memory',
        action: 'read',
        filename: 'MEMORY.md',
        touchReadAt: true,
      },
    })
    expect(
      parseArgs([
        'project',
        'memory',
        'search',
        'oauth',
        'tokens',
        '--top-k',
        '5',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'memory',
        action: 'search',
        query: 'oauth tokens',
        topK: 5,
      },
    })
    expect(
      parseArgs([
        'project',
        'memory',
        'save',
        '--name',
        'API Rules',
        '--type',
        'feedback',
        '--content',
        'Always validate inputs',
        '--source',
        'pr-12',
        '--source',
        'issue-9',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'memory',
        action: 'save',
        name: 'API Rules',
        type: 'feedback',
        content: 'Always validate inputs',
        sources: ['pr-12', 'issue-9'],
      },
    })
    expect(
      parseArgs(['project', 'memory', 'add', 'Use', 'atomic', 'renames']),
    ).toMatchObject({
      project: {
        subcommand: 'memory',
        action: 'add',
        text: 'Use atomic renames',
      },
    })
    expect(parseArgs(['project', 'memory', 'delete', 'old.md'])).toMatchObject({
      project: { subcommand: 'memory', action: 'delete', filename: 'old.md' },
    })
    expect(
      parseArgs(['project', 'memory', 'lint', '--no-account']),
    ).toMatchObject({
      project: { subcommand: 'memory', action: 'lint', includeAccount: false },
    })

    expect(
      parseArgs([
        'project',
        'library',
        'list',
        '--type',
        'markdown',
        '--sort',
        'modified',
        '--dir',
        'desc',
        '--max-depth',
        '3',
        '--no-linked-contents',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'library',
        action: 'list',
        type: 'markdown',
        sortBy: 'modifiedAt',
        sortDir: 'desc',
        maxDepth: 3,
        includeLinkedContents: false,
      },
    })
    expect(
      parseArgs([
        'project',
        'library',
        'read',
        'Artifacts/report.md',
        '--offset',
        '1024',
        '--max-bytes',
        '4096',
        '--linked-folder',
        'lnk_1',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'library',
        action: 'read',
        targetPath: 'Artifacts/report.md',
        offset: 1024,
        maxBytes: 4096,
        linkedFolderId: 'lnk_1',
      },
    })
    expect(
      parseArgs([
        'project',
        'library',
        'register-artifact',
        'report.md',
        '--title',
        'Bench Report',
        '--file',
        './out/report.md',
        '--no-overwrite',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'library',
        action: 'register-artifact',
        targetPath: 'report.md',
        title: 'Bench Report',
        file: './out/report.md',
        overwrite: false,
      },
    })

    expect(
      parseArgs(['project', 'message', 'notify', 'beta', 'Build', 'green']),
    ).toMatchObject({
      project: {
        subcommand: 'message',
        action: 'notify',
        targetSlug: 'beta',
        body: 'Build green',
      },
    })
    expect(
      parseArgs([
        'project',
        'message',
        'ask',
        'beta',
        'Ready?',
        '--timeout',
        '5000',
        '--hop',
        '2',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'message',
        action: 'ask',
        targetSlug: 'beta',
        body: 'Ready?',
        timeoutMs: 5000,
        hop: 2,
      },
    })
    expect(
      parseArgs(['project', 'message', 'reply', 'corr_1', 'All clear']),
    ).toMatchObject({
      project: {
        subcommand: 'message',
        action: 'reply',
        correlationId: 'corr_1',
        body: 'All clear',
      },
    })
    expect(
      parseArgs([
        'project',
        'message',
        'reply',
        '--correlation-id',
        'corr_c3',
        'Ship it now',
      ]),
    ).toMatchObject({
      project: {
        subcommand: 'message',
        action: 'reply',
        correlationId: 'corr_c3',
        body: 'Ship it now',
      },
    })
    expect(
      parseArgs(['project', 'message', 'reply', '--correlation-id=corr_stdin']),
    ).toMatchObject({
      project: {
        subcommand: 'message',
        action: 'reply',
        correlationId: 'corr_stdin',
      },
    })
    expect(parseArgs(['project', 'message', 'pending'])).toMatchObject({
      project: { subcommand: 'message', action: 'pending' },
    })
    expect(parseArgs(['project', 'message', 'grants'])).toMatchObject({
      project: { subcommand: 'message', action: 'grants' },
    })
  })

  test('rejects invalid subcommands, flags, enums, slugs, and numeric bounds', () => {
    expect(() => parseArgs(['project'])).toThrow('Missing project subcommand')
    expect(() => parseArgs(['project', 'nope'])).toThrow(
      'Unknown project subcommand "nope"',
    )
    expect(() =>
      parseArgs(['project', 'info', '--project', 'BAD_SLUG']),
    ).toThrow('Invalid --project slug')
    expect(() => parseArgs(['project', 'info', 'extra'])).toThrow(
      'does not accept extra positional',
    )
    expect(() =>
      parseArgs(['project', 'threads', '--status', 'invalid']),
    ).toThrow('--status must be one of')
    expect(() =>
      parseArgs(['project', 'propose', '--file', 'a.json', '--item', 'x']),
    ).toThrow('Use either --file or --item')
    expect(() => parseArgs(['project', 'spawn'])).toThrow('requires --title')
    expect(() =>
      parseArgs(['project', 'spawn', '--title', 'x', '--engine', 'gpt']),
    ).toThrow('--engine must be one of')
    expect(() =>
      parseArgs(['project', 'read', 'thr_1', '--limit', '201']),
    ).toThrow('--limit must be an integer between 1 and 200')
    expect(() => parseArgs(['project', 'steer'])).toThrow(
      'requires <threadId> <message>',
    )
    expect(() => parseArgs(['project', 'resolve'])).toThrow(
      'requires a <threadId>',
    )
    expect(() => parseArgs(['project', 'memory', 'wat'])).toThrow(
      'Unknown memory sub-action',
    )
    expect(() =>
      parseArgs(['project', 'library', 'read', 'a.md', '--max-bytes', '2']),
    ).toThrow('--max-bytes must be an integer between 4 and 4194304')
    expect(() =>
      parseArgs(['project', 'message', 'ask', 'beta', 'hi', '--timeout', '10']),
    ).toThrow('--timeout must be an integer between 50 and 600000')
    expect(() =>
      parseArgs(['project', 'message', 'notify', 'INVALID_SLUG', 'hi']),
    ).toThrow('Invalid target project slug')
    expect(() =>
      parseArgs(['project', 'handoff', '--delivery-mode', 'magic']),
    ).toThrow('--delivery-mode must be one of')
    expect(() =>
      parseArgs([
        'project',
        'propose',
        '--item',
        'A',
        '--notify-main',
        '--no-notify-main',
      ]),
    ).toThrow('Use only one of --notify-main and --no-notify-main')
    expect(() =>
      parseArgs([
        'project',
        'steer',
        'thr_1',
        'hi',
        '--notify-main',
        '--no-notify-main',
      ]),
    ).toThrow('Use only one of --notify-main and --no-notify-main')
    expect(() =>
      parseArgs(['project', 'spawn', '--title', 'x', '--notify-main=true']),
    ).toThrow('--notify-main does not accept a value')
    expect(() =>
      parseArgs(['project', 'report', '--stdin', 'Also positional']),
    ).toThrow('Pass report summary via positional argument or --stdin')
    expect(() => parseArgs(['project', 'report', '   '])).toThrow(
      'requires a non-empty summary',
    )
    expect(() => parseArgs(['project', 'report', 'x'.repeat(2_001)])).toThrow(
      'exceeds maximum length of 2000 characters',
    )
    expect(() => parseArgs(['project', 'report', 'bad\0summary'])).toThrow(
      'cannot contain NUL bytes',
    )
  })
})
