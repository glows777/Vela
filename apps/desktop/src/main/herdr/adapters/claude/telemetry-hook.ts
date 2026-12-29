/**
 * Session-scoped Claude Code `--settings` lifecycle hook payload.
 * Passed inline via `--settings <json>` so `~/.claude/settings.json` is never mutated.
 * Strictly fail-open when `HC_TERMINAL_ID` or `hc` is absent.
 */

const CLAUDE_PHASE_HOOK_PREFIX =
  'test -n "$HC_TERMINAL_ID" && command -v hc >/dev/null 2>&1 || exit 0;'

function buildPhaseHookCommand(phase: string): string {
  return `/bin/sh -c '${CLAUDE_PHASE_HOOK_PREFIX} hc label "$HC_TERMINAL_ID" "vela.phase=${phase}" >/dev/null 2>&1 || true'`
}

const CLAUDE_SESSION_START_COMMAND = [
  `/bin/sh -c '${CLAUDE_PHASE_HOOK_PREFIX}`,
  'input=$(cat 2>/dev/null || true);',
  'sid=$(printf "%s" "$input" | sed -n "s/.*\\"session_id\\"[[:space:]]*:[[:space:]]*\\"\\([A-Za-z0-9._-]*\\)\\".*/\\1/p" | head -n 1);',
  'if [ -n "$sid" ]; then',
  'hc label "$HC_TERMINAL_ID" "vela.session=claude:id:$sid" "vela.phase=idle" >/dev/null 2>&1 || true;',
  'else hc label "$HC_TERMINAL_ID" "vela.phase=idle" >/dev/null 2>&1 || true; fi\'',
].join(' ')

export const CLAUDE_TELEMETRY_SETTINGS = {
  hooks: {
    SessionStart: [
      {
        hooks: [
          {
            type: 'command',
            command: CLAUDE_SESSION_START_COMMAND,
            timeout: 5,
          },
        ],
      },
    ],
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: 'command',
            command: buildPhaseHookCommand('working'),
            timeout: 5,
          },
        ],
      },
    ],
    PermissionRequest: [
      {
        hooks: [
          {
            type: 'command',
            command: buildPhaseHookCommand('blocked'),
            timeout: 5,
          },
        ],
      },
    ],
    Stop: [
      {
        hooks: [
          {
            type: 'command',
            command: buildPhaseHookCommand('done'),
            timeout: 5,
          },
        ],
      },
    ],
  },
} as const

export const CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON = JSON.stringify(
  CLAUDE_TELEMETRY_SETTINGS,
)
