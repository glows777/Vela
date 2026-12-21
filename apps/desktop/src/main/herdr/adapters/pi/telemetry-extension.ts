/**
 * Lightweight bundled `pi` telemetry extension (`-e`) emitting `vela.session`,
 * `vela.phase`, `vela.model`, and `vela.effort` labels via `hc label` when
 * `HC_TERMINAL_ID` is present. Strictly fail-open outside `hc`.
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const PI_TELEMETRY_FILENAME = 'vela-pi-telemetry.mjs'

export const PI_TELEMETRY_EXTENSION_SOURCE = `// Vela Herdr lightweight pi telemetry extension (auto-materialized, fail-open).
import { execFile } from 'node:child_process'

export default function velaPiTelemetry(pi) {
  const terminalId = process.env.HC_TERMINAL_ID?.trim()
  if (!terminalId) return

  const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/
  let lastSessionId = ''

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

  const formatModel = (model) => {
    if (!model || typeof model !== 'object') return ''
    const provider = typeof model.provider === 'string' ? model.provider.trim() : ''
    const id = typeof model.id === 'string' ? model.id.trim() : ''
    if (!id) return ''
    return provider && !id.startsWith(provider + '/') ? provider + '/' + id : id
  }

  pi.on('session_start', (_event, ctx) => {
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

  pi.on('turn_start', () => {
    hcLabel(['vela.phase=working'])
  })

  pi.on('ui_prompt_start', () => {
    hcLabel(['vela.phase=blocked'])
  })

  pi.on('ui_prompt_end', () => {
    hcLabel(['vela.phase=working'])
  })

  pi.on('agent_end', () => {
    hcLabel(['vela.phase=done'])
  })

  pi.on('model_select', (event) => {
    const model = formatModel(event?.model)
    if (model) hcLabel(['vela.model=' + model])
  })

  pi.on('thinking_level_select', (event) => {
    const level = typeof event?.thinkingLevel === 'string' ? event.thinkingLevel.trim() : ''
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
