/**
 * Lightweight bundled `pi` telemetry, `OSC 7599` live-streaming, and interactive
 * `tool_call` approval extension (`-e`).
 *
 * Emits `vela.session`, `vela.phase`, `vela.model`, and `vela.effort` labels via
 * `HC_TERMINAL_SOCKET` / `hc label`, lossless in-band `OSC 7599` v1 structured deltas
 * (`s`/`k`/`t`/`u`/`v`/`e`), and presents a synthetic `ctx.ui.select` approval dialog
 * for mutating/shell tools when running in `ask` permission mode (`VELA_PI_PERMISSION_MODE=ask`
 * or `vela.permission_mode=ask` label) while never blocking in `bypass` mode.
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

export const PI_TELEMETRY_EXTENSION_SOURCE = `// Vela Herdr lightweight pi telemetry, OSC 7599 streaming & tool_call approval extension (auto-materialized, fail-open).
import { execFile } from 'node:child_process'
import { createConnection } from 'node:net'

export default function velaPiTelemetry(pi) {
  const terminalId = process.env.HC_TERMINAL_ID?.trim()
  if (!terminalId) return

  const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/
  const INVALID_OSC_ID = /[^!-~]/g
  const CONTROL_CHARS = /[\\x00-\\x1f\\x7f-\\x9f]+/g
  const PIPE_RE = /^[\\\\/]{2}[.?][\\\\/]pipe[\\\\/]/i
  const READONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls'])
  const ALLOW_ONCE = 'Allow once'
  const ALLOW_SESSION = 'Allow for session'
  const DENY = 'Deny'
  const PERM_ENV_KEY = 'VELA_PI_PERMISSION_MODE'
  const PERM_LABEL_KEY = 'vela.permission_mode'
  const MAX_CHUNK_BYTES = 384
  const MAX_OSC_7501_MSG_BYTES = 2048
  const HC_RPC_TIMEOUT_MS = 400
  const MAX_RPC_BUF_BYTES = 1024 * 1024
  const MAX_DETAIL_CHARS = 240
  const INLINE_DETAIL_CHARS = 100
  let lastSessionId = ''
  let oscSeq = 0
  let rpcSeq = 0
  let rpcSock = null
  let rpcEndpoint = ''
  let rpcBuf = ''
  const rpcPending = new Map()
  let turnSeq = 0
  let toolSeq = 0
  let turnOpen = false
  let sawDelta = false
  let activeTurnId = ''
  let sessionBypass = false
  let sessionBypassRestoresAsk = false
  let pendingAskRestore = false
  let lastObservedLabelMode = ''
  let pendingPermLabelWrite = Promise.resolve()
  let pendingApprovals = 0
  let approvalChain = Promise.resolve()
  const openTools = new Map()
  const anonymousTools = []

  const hcSocketEndpoint = () => {
    const raw =
      process.env.HC_TERMINAL_SOCKET?.trim() ||
      process.env.HC_SOCKET?.trim() ||
      ''
    if (!raw) return ''
    return process.platform === 'win32' && !PIPE_RE.test(raw) ? '\\\\\\\\.\\\\pipe\\\\' + raw : raw
  }

  const settlePendingRpcs = (value) => {
    for (const entry of rpcPending.values()) {
      clearTimeout(entry.timer)
      entry.resolve(value)
    }
    rpcPending.clear()
  }

  const resetHcSocket = () => {
    const sock = rpcSock
    rpcSock = null
    rpcEndpoint = ''
    rpcBuf = ''
    settlePendingRpcs(null)
    try {
      sock?.destroy()
    } catch {}
  }

  const closeHcSocket = () => {
    if (rpcPending.size === 0) {
      resetHcSocket()
      return
    }
    const sock = rpcSock
    rpcSock = null
    rpcEndpoint = ''
    rpcBuf = ''
    settlePendingRpcs({ shutdown: true })
    try {
      sock?.end()
      sock?.unref?.()
    } catch {}
  }

  const ensureHcSocket = (endpoint) => {
    if (rpcSock && !rpcSock.destroyed && rpcEndpoint === endpoint) return rpcSock
    resetHcSocket()
    try {
      const sock = createConnection(endpoint)
      sock.unref?.()
      rpcSock = sock
      rpcEndpoint = endpoint
      const onDrop = () => {
        if (rpcSock === sock) resetHcSocket()
      }
      sock.on('error', onDrop)
      sock.on('end', onDrop)
      sock.on('close', onDrop)
      sock.on('data', (chunk) => {
        if (rpcSock !== sock) return
        rpcBuf += chunk.toString('utf8')
        if (rpcBuf.length > MAX_RPC_BUF_BYTES) {
          resetHcSocket()
          return
        }
        let nl = rpcBuf.indexOf('\\n')
        while (nl >= 0) {
          const line = rpcBuf.slice(0, nl)
          rpcBuf = rpcBuf.slice(nl + 1)
          try {
            const msg = JSON.parse(line)
            const entry =
              msg && typeof msg.id === 'string' ? rpcPending.get(msg.id) : null
            if (entry) {
              rpcPending.delete(msg.id)
              clearTimeout(entry.timer)
              entry.resolve(msg)
            }
          } catch {
            resetHcSocket()
            return
          }
          nl = rpcBuf.indexOf('\\n')
        }
      })
      return sock
    } catch {
      resetHcSocket()
      return null
    }
  }

  const hcSocketRpc = (method, params, timeoutMs = HC_RPC_TIMEOUT_MS) => {
    const endpoint = hcSocketEndpoint()
    if (!endpoint) return Promise.resolve(null)
    const sock = ensureHcSocket(endpoint)
    if (!sock) return Promise.resolve(null)
    const id = 'vela-pi:' + process.pid + ':' + ++rpcSeq
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!rpcPending.delete(id)) return
        resolve(null)
        if (rpcPending.size === 0) resetHcSocket()
      }, timeoutMs)
      timer.unref?.()
      rpcPending.set(id, { resolve, timer })
      try {
        sock.write(
          JSON.stringify({ id, jsonrpc: '2.0', method, params }) + '\\n',
        )
      } catch {
        if (rpcPending.delete(id)) {
          clearTimeout(timer)
          resolve(null)
        }
        resetHcSocket()
      }
    })
  }

  const hcLabelCli = (pairs) => {
    try {
      const child = execFile('hc', ['label', terminalId, ...pairs], { timeout: 3000 }, () => {})
      child.on('error', () => {})
      child.unref?.()
    } catch {
      // Fail-open when hc CLI is unavailable.
    }
  }

  const hcLabel = (pairs) => {
    if (!pairs.length) return
    const endpoint = hcSocketEndpoint()
    if (endpoint) {
      const labels = {}
      for (const pair of pairs) {
        const eq = pair.indexOf('=')
        if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1)
      }
      if (Object.keys(labels).length > 0) {
        void hcSocketRpc('terminal.label', { terminal: terminalId, labels }, 1500).then((res) => {
          if (!res) hcLabelCli(pairs)
        })
        return
      }
    }
    hcLabelCli(pairs)
  }

  const normalizePermMode = (raw) => {
    if (typeof raw !== 'string') return ''
    const v = raw.trim().toLowerCase()
    return v === 'ask' || v === 'bypass' ? v : ''
  }

  const writePermLabel = (mode, restoreAsk = false) => {
    const pair = PERM_LABEL_KEY + '=' + mode
    const endpoint = hcSocketEndpoint()
    if (!endpoint) {
      hcLabelCli([pair])
      return
    }
    const run = pendingPermLabelWrite.then(async () => {
      const res = await hcSocketRpc(
        'terminal.label',
        { terminal: terminalId, labels: { [PERM_LABEL_KEY]: mode } },
        1500,
      )
      if (res && !res.error && !res.shutdown) {
        if (restoreAsk) pendingAskRestore = false
      } else if (!res) {
        hcLabelCli([pair])
      }
    })
    pendingPermLabelWrite = run.catch(() => undefined)
  }

  const readTerminalPermMode = async () => {
    await pendingPermLabelWrite
    if (pendingAskRestore) {
      writePermLabel('ask', true)
      await pendingPermLabelWrite
      if (pendingAskRestore) return 'ask'
    }
    const res = await hcSocketRpc('terminal.get', { terminal: terminalId }, HC_RPC_TIMEOUT_MS)
    if (res && !res.error && res.result && typeof res.result === 'object') {
      const labels = res.result.labels
      const observed =
        labels && typeof labels === 'object' ? normalizePermMode(labels[PERM_LABEL_KEY]) : ''
      lastObservedLabelMode = observed
      return observed
    }
    return lastObservedLabelMode
  }

  const effectivePermMode = async () => {
    const fromEnv = normalizePermMode(process.env[PERM_ENV_KEY])
    if (fromEnv) return fromEnv
    if (sessionBypass) {
      // Honor explicit live chip switch back to 'ask' via terminal label.
      const observed = await readTerminalPermMode()
      if (observed === 'ask') {
        sessionBypass = false
        sessionBypassRestoresAsk = false
        return 'ask'
      }
      return 'bypass'
    }
    return (await readTerminalPermMode()) || 'bypass'
  }

  const resetSessionBypass = () => {
    sessionBypass = false
    if (sessionBypassRestoresAsk) {
      sessionBypassRestoresAsk = false
      lastObservedLabelMode = 'ask'
      pendingAskRestore = true
      writePermLabel('ask', true)
    }
  }

  const canEmitOsc = (ctx) => !ctx || ctx.mode === undefined || ctx.mode === 'tui'

  const truncateUtf8 = (text, maxBytes) => {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
    let bytes = 0
    let end = 0
    for (const ch of text) {
      const sz = Buffer.byteLength(ch, 'utf8')
      if (bytes + sz > maxBytes) break
      bytes += sz
      end += ch.length
    }
    return text.slice(0, end)
  }

  const writeOsc7501 = (state, kind = '', msg = '') => {
    try {
      if (typeof process.stdout?.write !== 'function') return
      const pairs = ['state=' + state, 'app=pi']
      if (state === 'blocked' && kind) pairs.push('kind=' + kind)
      const cleaned = truncateUtf8(String(msg || '').replace(CONTROL_CHARS, ' ').trim(), MAX_OSC_7501_MSG_BYTES)
      if (cleaned) pairs.push('msg=' + Buffer.from(cleaned, 'utf8').toString('base64'))
      process.stdout.write('\\x1b]7501;' + pairs.join(':') + '\\x1b\\\\')
    } catch {
      // Fail-open: never disrupt the interactive pi TUI.
    }
  }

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

  const formatToolPrompt = (event) => {
    const rawName = typeof event?.toolName === 'string' ? event.toolName : ''
    const cleanName = rawName.replace(CONTROL_CHARS, ' ').replace(/\\s+/g, ' ').trim()
    const name = cleanName ? cleanName.slice(0, 64) : 'tool'
    const input = event && typeof event.input === 'object' && event.input ? event.input : {}
    let detail = ''
    for (const key of ['command', 'path', 'file_path', 'url']) {
      if (typeof input[key] === 'string' && input[key].trim()) {
        detail = input[key].trim()
        break
      }
    }
    detail = detail.replace(CONTROL_CHARS, ' ').replace(/\\s+/g, ' ').trim()
    if (detail.length > MAX_DETAIL_CHARS) detail = detail.slice(0, MAX_DETAIL_CHARS - 3) + '...'
    if (!detail) return 'Allow ' + name + '?'
    if (detail.length <= INLINE_DETAIL_CHARS) return 'Allow ' + name + ': ' + detail
    return 'Allow ' + name + '?\\n\\n  ' + detail
  }

  const runSerializedApproval = (fn) => {
    const next = approvalChain.then(fn, fn)
    approvalChain = next.then(() => undefined, () => undefined)
    return next
  }

  const syncSessionLabels = (ctx, includePhase) => {
    const pairs = includePhase ? ['vela.phase=idle'] : []
    const isPersisted = ctx?.sessionManager?.isPersisted?.()
    if (isPersisted === false) {
      pairs.push('vela.session_saved=0')
    } else {
      const sid = ctx?.sessionManager?.getSessionId?.()
      if (typeof sid === 'string' && VALID_ID.test(sid) && sid !== lastSessionId) {
        lastSessionId = sid
        pairs.push('vela.session=pi:id:' + sid)
      }
      const sfile = ctx?.sessionManager?.getSessionFile?.()
      if (typeof sfile === 'string' && sfile.trim() && !CONTROL_CHARS.test(sfile)) {
        pairs.push('pi.session_file=' + sfile.trim())
      }
    }
    const model = formatModel(ctx?.model)
    if (model) pairs.push('vela.model=' + model)
    const thinking = pi.getThinkingLevel?.()
    if (typeof thinking === 'string' && thinking) {
      pairs.push('vela.effort=' + thinking)
    }
    hcLabel(pairs)
  }

  pi.on('session_start', (_event, ctx) => {
    resetSessionBypass()
    if (canEmitOsc(ctx)) endTurn()
    syncSessionLabels(ctx, true)
    if (!normalizePermMode(process.env[PERM_ENV_KEY])) {
      void readTerminalPermMode()
    }
  })

  pi.on('session_switch', (_event, ctx) => {
    resetSessionBypass()
    if (canEmitOsc(ctx)) endTurn()
    syncSessionLabels(ctx, false)
  })

  pi.on('tool_call', async (event, ctx) => {
    if (!canEmitOsc(ctx)) return undefined
    if (ctx?.hasUI === false || typeof ctx?.ui?.select !== 'function') return undefined
    const name = typeof event?.toolName === 'string' ? event.toolName.trim() : ''
    if (!name || READONLY_TOOLS.has(name)) return undefined

    return runSerializedApproval(async () => {
      const mode = await effectivePermMode()
      if (mode !== 'ask') return undefined

      const prompt = formatToolPrompt(event)
      const statusMsg = prompt.split(/\\r?\\n/, 1)[0] || 'Allow tool?'
      let notifiedBlocked = false
      pendingApprovals++

      let choice
      try {
        const selectPromise = ctx.ui.select(
          prompt,
          [ALLOW_ONCE, ALLOW_SESSION, DENY],
          { blockedKind: 'permission' },
        )
        notifiedBlocked = true
        hcLabel(['vela.phase=blocked'])
        writeOsc7501('blocked', 'permission', statusMsg)
        choice = await selectPromise
      } catch {
        // Fail-open if ctx.ui.select is unsupported or throws in a headless host.
        return undefined
      } finally {
        pendingApprovals = Math.max(0, pendingApprovals - 1)
        if (notifiedBlocked && pendingApprovals === 0) {
          hcLabel(['vela.phase=working'])
          writeOsc7501('working')
        }
      }

      if (choice === ALLOW_ONCE) return undefined
      if (choice === ALLOW_SESSION) {
        sessionBypass = true
        sessionBypassRestoresAsk = true
        pendingAskRestore = false
        lastObservedLabelMode = 'bypass'
        writePermLabel('bypass')
        return undefined
      }
      return { block: true, reason: 'Denied by user' }
    })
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
    closeHcSocket()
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
