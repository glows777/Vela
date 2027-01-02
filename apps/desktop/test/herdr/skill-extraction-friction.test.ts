import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { join } from 'node:path'
import { parseClaudeTranscript } from '../../src/main/herdr/parsers/claude.ts'
import {
  detectSessionFrictionSignals,
  type SessionFrictionSignals,
} from '../../src/main/herdr/skill-extraction-friction.ts'
import {
  buildSkillAnalysisPrompt,
  buildSkillGenerationPrompt,
} from '../../src/main/herdr/skill-extraction-prompts.ts'
import {
  HerdrSkillExtractionService,
  SKILL_EXTRACTION_DB_FILENAME,
} from '../../src/main/herdr/skill-extraction-service.ts'
import type { UtilityModelRunner } from '../../src/main/herdr/utility-model.ts'
import type { Message, MessageToolCall } from '../../src/shared/bridge.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const ONE_DAY_MS = 86_400_000
const ownedDirs: string[] = []
const ownedDisposables: Array<() => void> = []

function trackDir(tag: string): string {
  return makeTrackedTempDir(ownedDirs, `vela-b2-${tag}-`, { realpath: true })
}

function userTurn(id: string, text: string): Message {
  return {
    id,
    sessionId: 'sess-b2',
    role: 'user',
    text,
    createdAt: '2027-01-02T00:00:00.000Z',
  }
}

function assistantTurn(
  id: string,
  text: string,
  tools?: MessageToolCall[],
): Message {
  return {
    id,
    sessionId: 'sess-b2',
    role: 'assistant',
    text,
    ...(tools ? { tools } : {}),
    createdAt: '2027-01-02T00:01:00.000Z',
  }
}

function toolCall(
  id: string,
  name: string,
  input: unknown,
  status: MessageToolCall['status'] = 'done',
): MessageToolCall {
  return { id, name, input, status }
}

function buildPitfallSkill(slug: string, summary: string): string {
  return [
    '---',
    `name: ${slug}`,
    `description: ${summary}`,
    'allowed-tools:',
    '  - Bash',
    '  - Read',
    '---',
    '',
    `# ${slug}`,
    '',
    '1. Verify invariants before mutating repository state.',
    '2. Run targeted checks before committing.',
    '',
  ].join('\n')
}

function buildWorthyPair(
  slug: string,
  summary: string,
  reasoning: string,
): string[] {
  return [
    JSON.stringify({
      worthy: true,
      skillName: slug,
      skillDescription: summary,
      reasoning,
      existingSkillToUpdate: null,
    }),
    buildPitfallSkill(slug, summary),
  ]
}

function createFakeUtilityModel(replies: readonly string[]): {
  utilityModel: UtilityModelRunner
  recorded: Array<{ system: string; prompt: string }>
} {
  const recorded: Array<{ system: string; prompt: string }> = []
  let cursor = 0
  const utilityModel: UtilityModelRunner = {
    isConfigured: () => true,
    resolveTarget: () => ({
      provider: 'deepseek',
      model: 'deepseek-flash',
      ref: 'deepseek/deepseek-flash',
    }),
    generateDetailed: async ({ system, prompt }) => {
      recorded.push({ system, prompt })
      const text = replies[Math.min(cursor++, replies.length - 1)]
      if (text === undefined) {
        return { ok: false, reason: 'error', error: 'exhausted' }
      }
      return { ok: true, text, model: 'deepseek/deepseek-flash' }
    },
    generate: async () => null,
  }
  return { utilityModel, recorded }
}

function createService(opts: {
  replies: readonly string[]
  home?: string
  userDataDir?: string
  minToolCalls?: number
  autoSave?: boolean
  now?: () => number
}) {
  const { utilityModel, recorded } = createFakeUtilityModel(opts.replies)
  const service = new HerdrSkillExtractionService({
    ...(opts.userDataDir
      ? { userDataDir: opts.userDataDir }
      : { dbPath: ':memory:' }),
    utilityModel,
    getSettings: () => ({
      enabled: true,
      minToolCalls: opts.minToolCalls ?? 5,
      autoSave: opts.autoSave ?? false,
    }),
    ...(opts.home
      ? { installerOptions: { home: opts.home, env: { HOME: opts.home } } }
      : {}),
    ...(opts.now ? { now: opts.now } : {}),
  })
  ownedDisposables.push(() => service.dispose())
  return { service, recorded, utilityModel }
}

afterEach(() => {
  for (let fn = ownedDisposables.pop(); fn; fn = ownedDisposables.pop()) {
    fn()
  }
  cleanupTrackedTempDirs(ownedDirs)
})

describe('detectSessionFrictionSignals', () => {
  test('detects git rework across -C, chains, wrappers, and all 5 engine shell tool shapes', () => {
    const messages: Message[] = [
      userTurn('u1', 'Fix the regression in release script'),
      assistantTurn('a1', 'Trying rollback and restoring files.', [
        toolCall('t1', 'Bash', { command: 'git revert --no-edit abc123' }),
        toolCall('t2', 'exec_command', {
          cmd: 'GIT_EDITOR=true git -C /tmp/repo reset --hard HEAD~1',
        }),
        toolCall('t3', 'default_api:run_command', {
          CommandLine: 'cd /tmp/repo && git restore apps/desktop/foo.ts',
        }),
        toolCall('t4', 'bash', {
          command: '/usr/bin/git -c core.autocrlf=false checkout HEAD -- a.ts',
        }),
        toolCall('t5', 'shell', {
          command: ['bash', '-lc', 'git checkout -- src/bar.ts'],
        }),
        toolCall('t6', 'commandExecution', {
          command: '/bin/zsh -lc "git -C/repo revert HEAD"',
        }),
        toolCall('t7', 'local_shell', {
          command: ['git', '-C', 'repo', 'reset', '--soft', 'HEAD~1'],
        }),
        toolCall('t8', 'shell_command', {
          command: 'git restore --staged package.json',
        }),
        toolCall(
          't9',
          'Bash',
          { command: 'git reset --hard HEAD~2' },
          'running',
        ),
        toolCall('t10', 'Bash', { command: 'git revert HEAD' }, 'pending'),
      ]),
    ]

    const signals: SessionFrictionSignals =
      detectSessionFrictionSignals(messages)
    expect(signals.hasFriction).toBe(true)
    expect(signals.gitReworkCount).toBe(8)
    expect(signals.correctionTurnCount).toBe(0)
    expect(signals.summaryLines.length).toBeGreaterThan(0)
    expect(signals.summaryLines.length).toBeLessThanOrEqual(3)
    for (const line of signals.summaryLines) {
      expect(line.length).toBeLessThanOrEqual(140)
      expect(line).not.toContain('\n')
    }
    expect(signals.summaryLines[0]).toContain('8 git rework commands')
    expect(signals.summaryLines[0]).toContain('git revert')
    expect(signals.summaryLines[0]).toContain('git reset')
    expect(signals.summaryLines[0]).toContain('git restore')
    expect(signals.summaryLines[0]).toContain('git checkout --')
  })

  test('avoids false positives on harmless git reads, branch checkouts, quoted text, heredocs, and non-shell tools', () => {
    const messages: Message[] = [
      userTurn('u1', 'Inspect repository history and commit docs'),
      assistantTurn('a1', 'Checking git status and committing notes.', [
        toolCall('t1', 'Bash', {
          command: 'git status && git diff -- src/app.ts && git log -n 5',
        }),
        toolCall('t2', 'Bash', {
          command: 'git checkout -b feat/1542 && git checkout main',
        }),
        toolCall('t3', 'Bash', {
          command: 'git commit -m "fix git reset && git revert parsing"',
        }),
        toolCall('t4', 'exec_command', {
          cmd: 'echo "git revert HEAD" && echo \'git reset --hard\'',
        }),
        toolCall('t5', 'run_command', {
          CommandLine:
            'gh pr comment 1542 --body "Never run git restore or git checkout -- blindly"',
        }),
        toolCall('t6', 'Bash', {
          command:
            "cat <<'EOF' > notes.md\ngit reset --hard HEAD~1\ngit revert HEAD\nEOF",
        }),
        toolCall('t7', 'Bash', { command: 'git revert --help' }),
        toolCall('t7b', 'Bash', {
          command: 'git --help reset && git -h revert',
        }),
        toolCall('t8', 'Edit', { command: 'git reset --hard HEAD~1' }),
      ]),
    ]

    const signals = detectSessionFrictionSignals(messages)
    expect(signals.hasFriction).toBe(false)
    expect(signals.gitReworkCount).toBe(0)
    expect(signals.summaryLines).toEqual([])
  })

  test('still detects real git rework command after a <<< here-string', () => {
    const messages: Message[] = [
      userTurn('u1', 'Clean up'),
      assistantTurn('a1', 'Resetting', [
        toolCall('t1', 'Bash', {
          command: 'cat <<<EOF\ngit reset --hard HEAD~1\nEOF',
        }),
        toolCall('t2', 'Bash', { command: 'git revert --no-edit abc123' }),
      ]),
    ]

    const signals = detectSessionFrictionSignals(messages)
    expect(signals.hasFriction).toBe(true)
    expect(signals.gitReworkCount).toBe(2)
  })

  test('detects git rework inside shell -c/-lc wrappers chained with trailing commands', () => {
    const messages: Message[] = [
      userTurn('u1', 'Undo broken edits and inspect repo'),
      assistantTurn('a1', 'Restored and reverted via wrapped shell calls.', [
        toolCall('t1', 'Bash', {
          command: "bash -lc 'git restore src/a.ts' && echo done",
        }),
        toolCall('t2', 'commandExecution', {
          command: "bash -l -c 'git revert --no-edit abc123' && git status",
        }),
        toolCall('t3', 'exec_command', {
          cmd: "sh -lc -- 'git reset --hard HEAD~1' && echo ok",
        }),
        toolCall('t3b', 'Bash', {
          command: "bash -o pipefail -c 'git reset --soft HEAD~1'",
        }),
        toolCall('t3c', 'Bash', {
          command: "bash +o errexit -lc 'git revert --no-edit def456'",
        }),
        toolCall('t4', 'Bash', { command: 'git status' }),
      ]),
    ]

    const signals = detectSessionFrictionSignals(messages)
    expect(signals.hasFriction).toBe(true)
    expect(signals.gitReworkCount).toBe(5)
    expect(signals.summaryLines[0]).toContain('git restore')
    expect(signals.summaryLines[0]).toContain('git revert')
    expect(signals.summaryLines[0]).toContain('git reset')
  })

  test('requires >= 2 git rework invocations to trigger', () => {
    const messages: Message[] = [
      userTurn('u1', 'Undo one file'),
      assistantTurn('a1', 'Restored one file.', [
        toolCall('t1', 'Bash', { command: 'git restore src/a.ts' }),
        toolCall('t2', 'Bash', { command: 'git status' }),
      ]),
    ]

    const signals = detectSessionFrictionSignals(messages)
    expect(signals.gitReworkCount).toBe(1)
    expect(signals.hasFriction).toBe(false)
    expect(signals.summaryLines).toEqual([])
  })

  test('detects >= 2 concise EN and ZH user correction turns following assistant replies', () => {
    const enMessages: Message[] = [
      userTurn('u0', 'Tests are still failing, please fix auth'),
      assistantTurn('a1', 'Updated token refresh.', [
        toolCall('t1', 'Edit', { file_path: 'auth.ts' }),
      ]),
      userTurn('u1', "That didn't fix it, login is still broken."),
      assistantTurn('a2', 'Adjusted cookie path.', [
        toolCall('t2', 'Edit', { file_path: 'cookie.ts' }),
      ]),
      userTurn('u2', 'Actually no, you broke the logout button — wrong file.'),
      assistantTurn('a3', 'Reverted and fixed.', [
        toolCall('t3', 'Edit', { file_path: 'logout.ts' }),
      ]),
    ]

    const enSignals = detectSessionFrictionSignals(enMessages)
    expect(enSignals.hasFriction).toBe(true)
    expect(enSignals.correctionTurnCount).toBe(2)
    expect(enSignals.summaryLines[0]).toContain('2 correction turns')

    const zhMessages: Message[] = [
      userTurn('u0', '帮我修复构建脚本'),
      assistantTurn('a1', '已经修改了构建配置。', [
        toolCall('t1', 'Edit', { file_path: 'build.ts' }),
      ]),
      userTurn('u1', '没生效，跑起来还是报错'),
      assistantTurn('a2', '我重新改了一版。', [
        toolCall('t2', 'Edit', { file_path: 'build.ts' }),
      ]),
      userTurn('u2', '搞错了，还是失败，先回滚吧'),
      assistantTurn('a3', '已回滚并修复。', [
        toolCall('t3', 'Bash', { command: 'bun run build' }),
      ]),
    ]

    const zhSignals = detectSessionFrictionSignals(zhMessages)
    expect(zhSignals.hasFriction).toBe(true)
    expect(zhSignals.correctionTurnCount).toBe(2)
    expect(zhSignals.summaryLines.length).toBeLessThanOrEqual(3)
  })

  test('ignores normal prompts, first-turn bug reports, single correction turns, and long (>280 char) messages', () => {
    const messages: Message[] = [
      userTurn('u0', 'Still failing and broken, please investigate.'),
      assistantTurn('a1', 'Fixed the initial issue.', [
        toolCall('t1', 'Edit', { file_path: 'a.ts' }),
      ]),
      userTurn('u1', 'Looks good! Now add unit tests for the parser.'),
      assistantTurn('a2', 'Added unit tests.', [
        toolCall('t2', 'Write', { file_path: 'a.test.ts' }),
      ]),
      userTurn('u2', '很好，顺便把 README 文档也补一下。'),
      assistantTurn('a3', 'Updated README.', [
        toolCall('t3', 'Edit', { file_path: 'README.md' }),
      ]),
      userTurn('u3', `still failing ${'x'.repeat(280)}`),
      assistantTurn('a4', 'Checked logs.', [
        toolCall('t4', 'Read', { file_path: 'log.txt' }),
      ]),
      userTurn('u4', 'Still not fixed on Safari.'),
      userTurn('u5', 'Wrong color too.'),
    ]

    const signals = detectSessionFrictionSignals(messages)
    expect(signals.correctionTurnCount).toBe(1)
    expect(signals.hasFriction).toBe(false)
    expect(signals.summaryLines).toEqual([])
  })

  test('ignores machine-injected and forwarded synthetic user turns across all 5 categories', () => {
    const syntheticMessages: Message[] = [
      userTurn('u0', 'Run worker delegation and verify build'),
      assistantTurn('a1', 'Dispatched worker.', [
        toolCall('t1', 'Bash', { command: 'bun run typecheck' }),
      ]),
      userTurn(
        'u-hc-norm',
        '> **From `worker-1`**\n> I reverted the bad mock and wrong file.',
      ),
      assistantTurn('a2', 'Noted worker report.', [
        toolCall('t2', 'Bash', { command: 'bun run lint' }),
      ]),
      userTurn(
        'u-hc-raw',
        '<hc from="worker-2">Still broken, wrong output</hc>',
      ),
      assistantTurn('a3', 'Checked hc tag.', [
        toolCall('t3', 'Read', { file_path: 'src/a.ts' }),
      ]),
      userTurn(
        'u-claude-task',
        '<task-notification><summary>wrong branch reverted</summary></task-notification>',
      ),
      assistantTurn('a4', 'Handled task notification.'),
      userTurn(
        'u-claude-teammate',
        '<teammate-message from="qa">still failing, didn\'t work</teammate-message>',
      ),
      assistantTurn('a5', 'Handled teammate message.'),
      userTurn(
        'u-claude-reminder',
        '<system-reminder>still broken and not fixed</system-reminder>',
      ),
      assistantTurn('a6', 'Handled system reminder.'),
      userTurn(
        'u-wake',
        '[Wake Context — applies to this wake turn only]\nwake_reason: event\nstill broken',
      ),
      assistantTurn('a7', 'Handled wake context.'),
      userTurn(
        'u-p2p',
        '[Cross-Project Message · notify · from Ops (ops)]\nwrong config reverted',
      ),
      assistantTurn('a8', 'Handled cross-project message.'),
      userTurn(
        'u-routine',
        '[Routine: nightly-audit (cron)]\nstill failing on main',
      ),
      assistantTurn('a9', 'Handled routine.'),
      userTurn(
        'u-handoff',
        '# Project Main Coordinator Handoff — Vela (`vela`)\nwrong branch',
      ),
      assistantTurn('a10', 'Handled handoff.'),
      userTurn('u-bg', '[Background note] build failed, reverted'),
      assistantTurn('a11', 'Handled background note.'),
      userTurn('u-int', '[Request interrupted by user] still broken'),
    ]

    const syntheticSignals = detectSessionFrictionSignals(syntheticMessages)
    expect(syntheticSignals.correctionTurnCount).toBe(0)
    expect(syntheticSignals.hasFriction).toBe(false)

    // Real parseClaudeTranscript round-trip: 0 human follow-ups with <hc> + <task-notification>.
    const claudeLines = [
      JSON.stringify({
        type: 'user',
        uuid: 'c-u1',
        timestamp: '2027-01-02T00:00:00.000Z',
        message: { role: 'user', content: 'Run checks across the module' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'c-a1',
        timestamp: '2027-01-02T00:00:05.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'Bash',
              input: { command: 'bun run test' },
            },
            {
              type: 'tool_use',
              id: 'tu-2',
              name: 'Read',
              input: { file_path: 'a.ts' },
            },
            {
              type: 'tool_use',
              id: 'tu-3',
              name: 'Edit',
              input: { file_path: 'a.ts' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'c-tr1',
        timestamp: '2027-01-02T00:00:06.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu-2', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu-3', content: 'ok' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'c-hc',
        timestamp: '2027-01-02T00:00:10.000Z',
        message: {
          role: 'user',
          content: '<hc from="worker">I reverted the draft patch.</hc>',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'c-a2',
        timestamp: '2027-01-02T00:00:12.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Acknowledged worker update.' }],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'c-tn',
        timestamp: '2027-01-02T00:00:15.000Z',
        message: {
          role: 'user',
          content:
            '<task-notification><summary>That was wrong</summary></task-notification>',
        },
      }),
    ].map((text, idx) => ({ lineNumber: idx + 1, text }))

    const parsed = parseClaudeTranscript(claudeLines, 'claude-synth')
    expect(
      parsed.messages.some(
        (m) => m.role === 'user' && m.text.includes('From `worker`'),
      ),
    ).toBe(true)
    const parsedSignals = detectSessionFrictionSignals(parsed.messages)
    expect(parsedSignals.correctionTurnCount).toBe(0)
    expect(parsedSignals.hasFriction).toBe(false)
  })

  test('does not false-positive on normal EN/ZH coding prompts while catching genuine contextual corrections', () => {
    const normalZh: Message[] = [
      userTurn('u0', '实现鉴权中间件'),
      assistantTurn('a1', '已实现基础中间件。', [
        toolCall('t1', 'Edit', { file_path: 'auth.ts' }),
      ]),
      userTurn('u1', '好，注意不对公开接口启用这个中间件'),
      assistantTurn('a2', '已跳过公开接口。', [
        toolCall('t2', 'Edit', { file_path: 'auth.ts' }),
      ]),
      userTurn('u2', '顺便加个事务回滚的单元测试'),
      assistantTurn('a3', '已添加事务回滚单测。', [
        toolCall('t3', 'Write', { file_path: 'tx.test.ts' }),
      ]),
      userTurn('u3', '你看看这样写对不对？如果请求失败了就重试三次'),
      assistantTurn('a4', '逻辑没问题，已补充重试。'),
      userTurn('u4', '我没试过这个库，帮我看看文档'),
    ]
    expect(detectSessionFrictionSignals(normalZh)).toMatchObject({
      hasFriction: false,
      correctionTurnCount: 0,
    })

    const normalEn: Message[] = [
      userTurn('u0', 'Implement login validator'),
      assistantTurn('a1', 'Added email/password validator.', [
        toolCall('t1', 'Edit', { file_path: 'login.ts' }),
      ]),
      userTurn('u1', 'Great! Add a test for wrong password input.'),
      assistantTurn('a2', 'Added password validation test.', [
        toolCall('t2', 'Write', { file_path: 'login.test.ts' }),
      ]),
      userTurn(
        'u2',
        'Nice, also check if the earlier hotfix was reverted on main.',
      ),
      assistantTurn('a3', 'Checked git log on main.', [
        toolCall('t3', 'Bash', { command: 'git log -n 5' }),
      ]),
      userTurn(
        'u3',
        'Handle wrong path gracefully and add a revert button in the toolbar.',
      ),
    ]
    expect(detectSessionFrictionSignals(normalEn)).toMatchObject({
      hasFriction: false,
      correctionTurnCount: 0,
    })

    const realCorrections: Message[] = [
      userTurn('u0', 'Fix migration script'),
      assistantTurn('a1', 'Patched script.', [
        toolCall('t1', 'Edit', { file_path: 'migrate.ts' }),
      ]),
      userTurn('u1', "That's wrong, you edited the wrong file."),
      assistantTurn('a2', 'Adjusted target file.', [
        toolCall('t2', 'Edit', { file_path: 'migrate-v2.ts' }),
      ]),
      userTurn(
        'u2',
        'I reverted that commit, please revert the schema change too.',
      ),
      assistantTurn('a3', 'Reverted schema.', [
        toolCall('t3', 'Edit', { file_path: 'schema.sql' }),
      ]),
      userTurn('u3', '这个不对，先回滚吧，你根本没试过'),
      assistantTurn('a4', 'Rolled back.'),
      userTurn('u4', '跑测试失败了'),
    ]
    expect(detectSessionFrictionSignals(realCorrections)).toMatchObject({
      hasFriction: true,
      correctionTurnCount: 4,
    })
  })
})

describe('Prompt-cache-safe friction hints in skill extraction prompts', () => {
  test('keeps Judge and Author system prompts byte-for-byte identical while adding bounded friction hints to user prompt only', () => {
    const baseAnalysis = buildSkillAnalysisPrompt({
      summary: 'User fixed a bug.',
      toolCallCount: 5,
      existingSkills: [],
    })
    const frictionAnalysis = buildSkillAnalysisPrompt({
      summary: 'User fixed a bug.',
      toolCallCount: 3,
      existingSkills: [],
      frictionHints: [
        'Session performed 2 git rework commands (git reset / git revert)',
        'Multi-line\nhint\twith   extra spaces',
        'A'.repeat(200),
        'Fourth hint should be dropped',
      ],
    })

    expect(frictionAnalysis.system).toBe(baseAnalysis.system)
    expect(baseAnalysis.prompt).not.toContain('## Rework / Friction Signals')
    expect(frictionAnalysis.prompt).toContain('## Rework / Friction Signals')
    expect(frictionAnalysis.prompt).toContain(
      '- Session performed 2 git rework commands (git reset / git revert)',
    )
    expect(frictionAnalysis.prompt).toContain(
      '- Multi-line hint with extra spaces',
    )
    expect(frictionAnalysis.prompt).not.toContain(
      'Fourth hint should be dropped',
    )
    expect(frictionAnalysis.system).not.toContain('git rework')

    const baseGen = buildSkillGenerationPrompt({
      summary: 'Summary',
      skillName: 'verify-before-push',
      skillDescription: 'Verify checks before pushing.',
    })
    const frictionGen = buildSkillGenerationPrompt({
      summary: 'Summary',
      skillName: 'verify-before-push',
      skillDescription: 'Verify checks before pushing.',
      frictionHints: [
        'Session performed 2 git rework commands (git reset / git revert)',
      ],
    })

    expect(frictionGen.system).toBe(baseGen.system)
    expect(baseGen.prompt).not.toContain('## Rework / Friction Signals')
    expect(frictionGen.prompt).toContain('## Rework / Friction Signals')
  })
})

describe('HerdrSkillExtractionService adaptive friction gate & safety invariants', () => {
  function normalTranscript(toolCount: number): Message[] {
    const tools = Array.from({ length: toolCount }, (_, i) =>
      toolCall(`nt-${i + 1}`, 'Edit', { file_path: `src/f${i + 1}.ts` }),
    )
    return [
      userTurn('u1', 'Implement feature X cleanly.'),
      assistantTurn('a1', 'Implemented feature X.', tools),
    ]
  }

  function gitReworkTranscript(toolCount: number): Message[] {
    const tools: MessageToolCall[] = [
      toolCall('rt-1', 'Bash', { command: 'git reset --hard HEAD~1' }),
      toolCall('rt-2', 'exec_command', { cmd: 'git revert --no-edit abc123' }),
    ]
    for (let i = tools.length; i < toolCount; i++) {
      tools.push(
        toolCall(`rt-${i + 1}`, 'Edit', { file_path: `src/fix-${i + 1}.ts` }),
      )
    }
    return [
      userTurn('u1', 'Fix migration ordering bug.'),
      assistantTurn(
        'a1',
        'Reverted bad patch and applied verified fix.',
        tools,
      ),
    ]
  }

  function correctionTranscript(toolCount: number): Message[] {
    const trailingTools = Array.from(
      { length: Math.max(0, toolCount - 2) },
      (_, i) =>
        toolCall(`ct-extra-${i + 1}`, 'Edit', { file_path: `src/c${i}.ts` }),
    )
    return [
      userTurn('u0', 'Fix desktop startup race.'),
      assistantTurn('a1', 'Patched bootstrap.', [
        toolCall('ct-1', 'Edit', { file_path: 'src/boot.ts' }),
      ]),
      userTurn('u1', "Still broken, didn't fix the blank screen."),
      assistantTurn('a2', 'Retried with different order.', [
        toolCall('ct-2', 'Edit', { file_path: 'src/init.ts' }),
      ]),
      userTurn('u2', '还是失败，没生效'),
      assistantTurn(
        'a3',
        'Waited for ready signal before rendering.',
        trailingTools,
      ),
    ]
  }

  test('skips 3 normal tool calls at minToolCalls=5, triggers on 3 git-rework or correction tool calls with byte-identical system prompt', async () => {
    const home = trackDir('home')
    const { service, recorded } = createService({
      home,
      replies: [
        ...buildWorthyPair(
          'normal-flow',
          'Normal reusable workflow.',
          'Reusable',
        ),
        ...buildWorthyPair(
          'verify-migration-order',
          'Verify migration ordering before applying patches.',
          'Prevents repeated git reset/revert rework.',
        ),
        ...buildWorthyPair(
          'guard-startup-race',
          'Guard desktop startup sequencing before render.',
          'Prevents repeated user-reported regressions.',
        ),
      ],
    })

    // 3 normal tool calls with minToolCalls = 5 -> skipped (0 LLM calls).
    expect(
      await service.analyzeTurn({
        terminal: 't-normal-3',
        sessionKey: 'claude:normal-3',
        turnId: 'turn-1',
        messages: normalTranscript(3),
        isAgent: true,
      }),
    ).toBeNull()
    expect(recorded).toHaveLength(0)

    // 2 tool calls with git rework -> still below 3-tool floor.
    expect(
      await service.analyzeTurn({
        terminal: 't-rework-2',
        sessionKey: 'claude:rework-2',
        turnId: 'turn-1',
        messages: gitReworkTranscript(2),
        isAgent: true,
      }),
    ).toBeNull()
    expect(recorded).toHaveLength(0)

    // Baseline 5-tool non-friction session captures reference system prompts.
    const baseline = await service.analyzeTurn({
      terminal: 't-base',
      sessionKey: 'claude:base-5',
      turnId: 'turn-1',
      messages: normalTranscript(5),
      isAgent: true,
    })
    expect(baseline?.status).toBe('pending')
    expect(recorded).toHaveLength(2)
    const refJudgeSystem = recorded[0]!.system
    const refAuthorSystem = recorded[1]!.system
    expect(recorded[0]!.prompt).not.toContain('## Rework / Friction Signals')
    expect(recorded[1]!.prompt).not.toContain('## Rework / Friction Signals')

    // 3 tool calls including 2 git reset/revert -> triggers extraction.
    const gitSug = await service.analyzeTurn({
      terminal: 't-rework-3',
      sessionKey: 'codex:rework-3',
      turnId: 'turn-2',
      messages: gitReworkTranscript(3),
      isAgent: true,
    })
    expect(gitSug?.status).toBe('pending')
    expect(gitSug?.skillName).toBe('verify-migration-order')
    expect(recorded).toHaveLength(4)
    expect(recorded[2]!.system).toBe(refJudgeSystem)
    expect(recorded[3]!.system).toBe(refAuthorSystem)
    expect(recorded[2]!.prompt).toContain('## Rework / Friction Signals')
    expect(recorded[2]!.prompt).toContain('2 git rework commands')
    expect(recorded[3]!.prompt).toContain('## Rework / Friction Signals')
    expect(
      existsSync(
        join(home, '.agents', 'skills', 'verify-migration-order', 'SKILL.md'),
      ),
    ).toBe(false)

    // 3 tool calls + 2 explicit correction turns -> triggers extraction.
    const corrSug = await service.analyzeTurn({
      terminal: 't-corr-3',
      sessionKey: 'agy:corr-3',
      turnId: 'turn-3',
      messages: correctionTranscript(3),
      isAgent: true,
    })
    expect(corrSug?.status).toBe('pending')
    expect(corrSug?.skillName).toBe('guard-startup-race')
    expect(recorded).toHaveLength(6)
    expect(recorded[4]!.system).toBe(refJudgeSystem)
    expect(recorded[5]!.system).toBe(refAuthorSystem)
    expect(recorded[4]!.prompt).toContain('2 correction turns')
  })

  test('friction sessions still strictly obey silenced, [1,3,7,14,30]d quietUntilMs backoff, doubling gate, and autoSave=false', async () => {
    const home = trackDir('gates')
    let clockMs = 1_700_000_000_000

    const rejectJson = JSON.stringify({
      worthy: false,
      skillName: '',
      skillDescription: '',
      reasoning: 'One-off issue',
      existingSkillToUpdate: null,
    })
    const doubling = createService({
      replies: [rejectJson],
      now: () => clockMs,
    })

    // Doubling gate from 3 -> 6 -> 12 settled tools.
    for (const [tools, expectedCalls] of [
      [3, 1],
      [5, 1],
      [6, 2],
      [11, 2],
      [12, 3],
    ] as const) {
      await doubling.service.analyzeTurn({
        terminal: 't1',
        sessionKey: 'claude:double-friction',
        turnId: `turn-${tools}`,
        messages: gitReworkTranscript(tools),
        isAgent: true,
      })
      expect(doubling.recorded).toHaveLength(expectedCalls)
    }

    const quietSchedule = [1, 3, 7, 14, 30]
    const backoff = createService({
      home,
      replies: quietSchedule.flatMap((_d, i) =>
        buildWorthyPair(
          `pitfall-guard-${i + 1}`,
          `Guardrail ${i + 1}.`,
          'Prevents rework.',
        ),
      ),
      now: () => clockMs,
    })

    for (let i = 0; i < quietSchedule.length; i++) {
      const key = `claude:friction-dismiss-${i + 1}`
      const pending = await backoff.service.analyzeTurn({
        terminal: `t-d-${i + 1}`,
        sessionKey: key,
        turnId: `turn-${i + 1}`,
        messages: gitReworkTranscript(3),
        isAgent: true,
      })
      expect(pending?.status).toBe('pending')
      expect(
        existsSync(
          join(home, '.agents', 'skills', pending!.skillName, 'SKILL.md'),
        ),
      ).toBe(false)

      expect(backoff.service.dismissSuggestion(pending!.id).ok).toBe(true)
      expect(backoff.service.getBackoffState()).toEqual({
        dismissStreak: i + 1,
        quietUntilMs: clockMs + quietSchedule[i]! * ONE_DAY_MS,
      })

      const callsAtDismiss = backoff.recorded.length
      clockMs += quietSchedule[i]! * ONE_DAY_MS - 1_000
      expect(
        await backoff.service.analyzeTurn({
          terminal: `t-q-${i + 1}`,
          sessionKey: `codex:quiet-friction-${i + 1}`,
          turnId: 'turn-q',
          messages: gitReworkTranscript(4),
          isAgent: true,
        }),
      ).toBeNull()
      expect(backoff.recorded.length).toBe(callsAtDismiss)

      clockMs += 2_000
      expect(
        await backoff.service.analyzeTurn({
          terminal: `t-d-${i + 1}`,
          sessionKey: key,
          turnId: 'turn-silenced',
          messages: gitReworkTranscript(10),
          isAgent: true,
        }),
      ).toBeNull()
      expect(backoff.recorded.length).toBe(callsAtDismiss)
    }
  })

  test('L3: real WAL SQLite + isolated HOME installs pitfall-prevention skill from 3-tool git-rework session', async () => {
    const isolatedHome = trackDir('l3-home')
    const sqliteDir = trackDir('l3-db')
    mkdirSync(join(isolatedHome, '.claude'), { recursive: true })
    mkdirSync(join(isolatedHome, '.codex'), { recursive: true })

    const slug = 'verify-before-revert'
    const desc =
      'Run targeted verification before committing to avoid git reset/revert rework.'
    const replies = buildWorthyPair(
      slug,
      desc,
      'Session had 2 git rework commands after unverified edits.',
    )

    const writer = createService({
      home: isolatedHome,
      userDataDir: sqliteDir,
      replies,
    })
    const suggested = await writer.service.analyzeTurn({
      terminal: 't-local',
      sessionKey: 'claude:l3-rework',
      turnId: 'turn-l3',
      messages: gitReworkTranscript(3),
      isAgent: true,
    })
    expect(suggested?.status).toBe('pending')
    expect(suggested?.skillName).toBe(slug)
    const skillPath = join(isolatedHome, '.agents', 'skills', slug, 'SKILL.md')
    expect(existsSync(skillPath)).toBe(false)
    writer.service.dispose()
    expect(existsSync(join(sqliteDir, SKILL_EXTRACTION_DB_FILENAME))).toBe(true)

    const reader = createService({
      home: isolatedHome,
      userDataDir: sqliteDir,
      replies: [],
    })
    const persisted = reader.service.getSnapshot('t-local', 'claude:l3-rework')
    expect(persisted.suggestions.map((s) => s.id)).toEqual([suggested!.id])

    const installResult = reader.service.acceptSuggestion(suggested!.id)
    expect(installResult.ok).toBe(true)
    expect(installResult.suggestion?.status).toBe('accepted')
    expect(installResult.suggestion?.syncedEngines).toEqual([
      'vela',
      'codex',
      'claude',
    ])
    expect(readFileSync(skillPath, 'utf8')).toContain(`name: ${slug}`)

    const claudeSymlink = join(isolatedHome, '.claude', 'skills', slug)
    expect(lstatSync(claudeSymlink).isSymbolicLink()).toBe(true)
    expect(realpathSync(claudeSymlink)).toBe(
      realpathSync(join(isolatedHome, '.agents', 'skills', slug)),
    )
  })
})
