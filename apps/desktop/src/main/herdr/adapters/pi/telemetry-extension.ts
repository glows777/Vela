/**
 * Lightweight bundled `pi` telemetry & `OSC 7599` live-streaming extension (`-e`).
 *
 * Emits `vela.session`, `vela.phase`, `vela.model`, and `vela.effort` labels via
 * `hc label` and lossless in-band `OSC 7599` v1 structured deltas (`s`/`k`/`t`/`u`/`v`/`e`)
 * to stdout in interactive TUI mode when `HC_TERMINAL_ID` is present.
 * Strictly fail-open (0 bytes written) outside `hc` or in non-TUI modes (`print`/`json`/`rpc`).
 */

import { randomBytes } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type {
  HerdrExecOptions,
  HerdrExecResult,
} from '../../../../shared/herdr.ts'

const PI_TELEMETRY_FILENAME = 'vela-pi-telemetry.mjs'
const REMOTE_MATERIALIZE_TIMEOUT_SEC = 5
const REMOTE_PATH_MAX_LEN = 512
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in remote path
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

const REMOTE_MATERIALIZE_SCRIPT = [
  'set -eu',
  `base="\${VELA_DIR:-$HOME/.vela}"`,
  `base="\${base%/}/herdr"`,
  `target="$base/${PI_TELEMETRY_FILENAME}"`,
  'case "$target" in /*) ;; *) exit 1 ;; esac',
  'mkdir -p "$base"',
  'if [ -L "$base" ] || [ -L "$target" ]; then exit 1; fi',
  'tmp="$base/.vela-pi-telemetry.$$.$1.tmp"',
  'trap \'rm -f "$tmp"\' EXIT INT TERM',
  'umask 022',
  'cat > "$tmp"',
  'chmod 644 "$tmp"',
  'mv -f "$tmp" "$target"',
  'trap - EXIT INT TERM',
  'printf \'%s\\n\' "$target"',
].join('\n')

export const PI_TELEMETRY_EXTENSION_SOURCE = `// Vela Herdr lightweight pi telemetry & OSC 7599 streaming extension (auto-materialized, fail-open).
import { execFile } from 'node:child_process'

export default function velaPiTelemetry(pi) {
  const terminalId = process.env.HC_TERMINAL_ID?.trim()
  if (!terminalId) return

  const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/
  const INVALID_OSC_ID = /[^!-~]/g
  const MAX_CHUNK_BYTES = 384
  let lastSessionId = ''
  let oscSeq = 0
  let turnSeq = 0
  let toolSeq = 0
  let turnOpen = false
  let sawDelta = false
  let activeTurnId = ''
  const openTools = new Map()
  const anonymousTools = []

  const hcLabel = (pairs) => {
    if (!pairs.length) return
    try {
      const child = execFile('hc', ['label', terminalId, ...pairs], { timeout: 3000 }, () => {})
      child.on('error', () => {})
      child.unref?.()
    } catch {
      // Fail-open when hc CLI is unavailable.
    }
  }

  const canEmitOsc = (ctx) => !ctx || ctx.mode === undefined || ctx.mode === 'tui'

  const writeOsc = (op, payload = '') => {
    try {
      if (typeof process.stdout?.write !== 'function') return
      const encoded =
        op === 'k' || op === 't' || op === 'c'
          ? Buffer.from(payload, 'utf8').toString('base64url')
          : String(payload).replace(INVALID_OSC_ID, '').slice(0, 64)
      process.stdout.write('\\x1b]7599;v1:' + op + ':' + ++oscSeq + ':' + encoded + '\\x07')
    } catch {
      // Fail-open: never disrupt the interactive pi TUI.
    }
  }

  const emitText = (op, text) => {
    if (!text) return
    let start = 0
    let idx = 0
    let chunkBytes = 0
    while (idx < text.length) {
      const cp = text.codePointAt(idx)
      const step = cp > 0xffff ? 2 : 1
      const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
      if (chunkBytes + cpBytes > MAX_CHUNK_BYTES && idx > start) {
        writeOsc(op, text.slice(start, idx))
        start = idx
        chunkBytes = 0
      }
      chunkBytes += cpBytes
      idx += step
    }
    if (start < text.length) writeOsc(op, text.slice(start))
  }

  const closeOpenTools = () => {
    if (openTools.size === 0 && anonymousTools.length === 0) return
    for (const wireId of openTools.values()) writeOsc('v', wireId)
    openTools.clear()
    while (anonymousTools.length > 0) writeOsc('v', anonymousTools.pop())
  }

  const openTurn = () => {
    closeOpenTools()
    turnOpen = true
    sawDelta = false
    activeTurnId = 'm' + ++turnSeq
    writeOsc('s', activeTurnId)
  }

  const endTurn = () => {
    closeOpenTools()
    if (!turnOpen) return
    turnOpen = false
    sawDelta = false
    const endedId = activeTurnId
    activeTurnId = ''
    writeOsc('e', endedId)
  }

  const formatModel = (model) => {
    if (!model || typeof model !== 'object') return ''
    const provider = typeof model.provider === 'string' ? model.provider.trim() : ''
    const id = typeof model.id === 'string' ? model.id.trim() : ''
    if (!id) return ''
    return provider && !id.startsWith(provider + '/') ? provider + '/' + id : id
  }

  pi.on('session_start', (_event, ctx) => {
    if (canEmitOsc(ctx)) endTurn()
    const pairs = ['vela.phase=idle']
    const sid = ctx?.sessionManager?.getSessionId?.()
    if (typeof sid === 'string' && VALID_ID.test(sid) && sid !== lastSessionId) {
      lastSessionId = sid
      pairs.push('vela.session=pi:id:' + sid)
    }
    const model = formatModel(ctx?.model)
    if (model) pairs.push('vela.model=' + model)
    const thinking = pi.getThinkingLevel?.()
    if (typeof thinking === 'string' && thinking) {
      pairs.push('vela.effort=' + thinking)
    }
    hcLabel(pairs)
  })

  pi.on('agent_start', () => {
    hcLabel(['vela.phase=working'])
  })

  pi.on('turn_start', (_event, ctx) => {
    hcLabel(['vela.phase=working'])
    if (canEmitOsc(ctx)) openTurn()
  })

  pi.on('message_start', (event, ctx) => {
    if (!canEmitOsc(ctx)) return
    if (event?.message?.role !== 'assistant') return
    openTurn()
  })

  pi.on('message_update', (event, ctx) => {
    if (!canEmitOsc(ctx)) return
    if (event?.message && event.message.role !== 'assistant') return
    const ame = event?.assistantMessageEvent
    if (!ame || typeof ame !== 'object') return
    if (ame.type === 'thinking_delta' && typeof ame.delta === 'string' && ame.delta) {
      if (!turnOpen) openTurn()
      sawDelta = true
      emitText('k', ame.delta)
    } else if (ame.type === 'text_delta' && typeof ame.delta === 'string' && ame.delta) {
      if (!turnOpen) openTurn()
      sawDelta = true
      emitText('t', ame.delta)
    }
  })

  pi.on('message_end', (event, ctx) => {
    if (!canEmitOsc(ctx)) return
    const msg = event?.message
    if (msg?.role !== 'assistant') return
    if (
      !sawDelta &&
      msg.stopReason !== 'error' &&
      msg.stopReason !== 'aborted' &&
      Array.isArray(msg.content)
    ) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          if (!turnOpen) openTurn()
          emitText('k', block.thinking)
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          if (!turnOpen) openTurn()
          emitText('t', block.text)
        }
      }
    }
  })

  pi.on('tool_execution_start', (event, ctx) => {
    if (!canEmitOsc(ctx)) return
    if (!turnOpen) openTurn()
    const rawId = typeof event?.toolCallId === 'string' ? event.toolCallId : ''
    if (rawId) {
      if (openTools.has(rawId)) return
      const wireId = 't' + ++toolSeq
      openTools.set(rawId, wireId)
      writeOsc('u', wireId)
    } else {
      const wireId = 't' + ++toolSeq
      anonymousTools.push(wireId)
      writeOsc('u', wireId)
    }
  })

  pi.on('tool_execution_end', (event, ctx) => {
    if (!canEmitOsc(ctx)) return
    const rawId = typeof event?.toolCallId === 'string' ? event.toolCallId : ''
    if (rawId) {
      const wireId = openTools.get(rawId)
      if (!wireId) return
      openTools.delete(rawId)
      writeOsc('v', wireId)
    } else {
      const wireId = anonymousTools.pop()
      if (!wireId) return
      writeOsc('v', wireId)
    }
  })

  pi.on('turn_end', (_event, ctx) => {
    if (canEmitOsc(ctx)) endTurn()
  })

  pi.on('ui_prompt_start', () => {
    hcLabel(['vela.phase=blocked'])
  })

  pi.on('ui_prompt_end', () => {
    hcLabel(['vela.phase=working'])
  })

  pi.on('agent_end', (_event, ctx) => {
    if (canEmitOsc(ctx)) endTurn()
    hcLabel(['vela.phase=done'])
  })

  pi.on('session_shutdown', (_event, ctx) => {
    if (canEmitOsc(ctx)) endTurn()
  })

  pi.on('model_select', (event) => {
    const model = formatModel(event?.model)
    if (model) hcLabel(['vela.model=' + model])
  })

  pi.on('thinking_level_select', (event) => {
    const raw = typeof event?.level === 'string' ? event.level : event?.thinkingLevel
    const level = typeof raw === 'string' ? raw.trim() : ''
    if (level) hcLabel(['vela.effort=' + level])
  })
}
`

function resolveTelemetryBaseDir(options?: {
  home?: string
  env?: Record<string, string | undefined>
  dir?: string
}): string {
  if (options?.dir?.trim()) return resolve(options.dir.trim())
  const velaDir = options?.env?.VELA_DIR?.trim() ?? process.env.VELA_DIR?.trim()
  if (velaDir) return join(resolve(velaDir), 'herdr')
  const home =
    options?.home?.trim() ??
    options?.env?.HOME?.trim() ??
    process.env.HOME?.trim() ??
    homedir()
  return join(resolve(home), '.vela', 'herdr')
}

function validateRemotePiTelemetryPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > REMOTE_PATH_MAX_LEN ||
    !trimmed.startsWith('/') ||
    !trimmed.endsWith(`/${PI_TELEMETRY_FILENAME}`) ||
    CONTROL_CHARS_RE.test(trimmed)
  ) {
    return null
  }
  const segments = trimmed.split('/')
  if (segments.some((seg) => seg === '..' || seg === '.')) return null
  return trimmed
}

/**
 * Materializes `vela-pi-telemetry.mjs` atomically on a remote `herdr-core` machine
 * over `machine.exec` (stdin piped, zero shell interpolation, symlink-safe, bounded timeout).
 * Strictly fail-open: returns `null` on any failure so remote `pi` falls back to Tier 2 PTY.
 */
export async function ensureRemotePiTelemetryExtensionFile(
  exec: (opts: HerdrExecOptions) => Promise<HerdrExecResult>,
  machine: string,
  options?: { timeoutSec?: number },
): Promise<string | null> {
  const targetMachine = machine.trim()
  if (!targetMachine) return null
  try {
    const suffix = randomBytes(6).toString('hex')
    const res = await exec({
      on: targetMachine,
      argv: ['/bin/sh', '-c', REMOTE_MATERIALIZE_SCRIPT, '_', suffix],
      input: PI_TELEMETRY_EXTENSION_SOURCE,
      timeout: options?.timeoutSec ?? REMOTE_MATERIALIZE_TIMEOUT_SEC,
    })
    if (res.code !== 0 || res.timed_out) return null
    return validateRemotePiTelemetryPath(res.stdout)
  } catch {
    return null
  }
}

/**
 * Materializes `vela-pi-telemetry.mjs` idempotently on the local filesystem so
 * `pi -e <path>` works both from source checkouts and packaged `app.asar` builds.
 * Returns `null` on write failure (fail-open).
 */
export function ensurePiTelemetryExtensionFile(options?: {
  home?: string
  env?: Record<string, string | undefined>
  dir?: string
}): string | null {
  try {
    const dir = resolveTelemetryBaseDir(options)
    const targetPath = join(dir, PI_TELEMETRY_FILENAME)
    try {
      if (readFileSync(targetPath, 'utf8') === PI_TELEMETRY_EXTENSION_SOURCE) {
        return targetPath
      }
    } catch {
      // File missing or unreadable; materialize below.
    }
    mkdirSync(dir, { recursive: true })
    const tmpPath = join(
      dir,
      `.${PI_TELEMETRY_FILENAME}.${process.pid}.${Date.now()}.tmp`,
    )
    writeFileSync(tmpPath, PI_TELEMETRY_EXTENSION_SOURCE, {
      encoding: 'utf8',
      mode: 0o644,
    })
    try {
      renameSync(tmpPath, targetPath)
    } catch (renameErr) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // Ignore cleanup failure.
      }
      throw renameErr
    }
    return targetPath
  } catch {
    return null
  }
}
