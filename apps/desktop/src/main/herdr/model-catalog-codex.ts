/**
 * Local and 1-RTT remote SSH Codex model catalog discovery (`config.toml`
 * `model_catalog_json` with active profile precedence, falling back to
 * `$CODEX_HOME/models_cache.json`). Kept free of `electron` imports.
 */

import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { HerdrModelChoice } from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from './safe-fs.ts'

const MAX_CODEX_CONFIG_BYTES = 512 * 1024
const MAX_CODEX_CATALOG_BYTES = 4 * 1024 * 1024

const TOML_TABLE_RE = /^\[\s*(.+?)\s*\]\s*(?:#.*)?$/
const TOML_KV_RE =
  /^([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/

export type CodexCatalogLookupResult = {
  models: HerdrModelChoice[]
  activeConfigModel?: string
  error?: string
}

/**
 * 1-RTT argv-only POSIX `/bin/sh -c` probe reading remote `$CODEX_HOME/config.toml`
 * (extracting `model_catalog_json` for active profile or top-level without leaking
 * `config.toml` contents) and emitting safely contained, size-bounded catalog JSON.
 */
export const CODEX_REMOTE_CATALOG_SCRIPT = `
real_dir() { (cd -P -- "$1" 2>/dev/null && pwd -P); }
r_home=$(real_dir "\${HOME:-}")
[ -n "$r_home" ] || exit 0
if [ -n "\${CODEX_HOME:-}" ]; then
  case "$CODEX_HOME" in
    "~") ch="$r_home" ;;
    "~/"*) ch="$r_home/\${CODEX_HOME#"~/"}" ;;
    *) ch="$CODEX_HOME" ;;
  esac
else
  ch="$r_home/.codex"
fi
r_ch=$(real_dir "$ch")
[ -n "$r_ch" ] || exit 0
is_contained() {
  d=$(real_dir "$(dirname -- "$1")") || return 1
  case "$d/" in "$r_ch/"*|"$r_home/"*) return 0 ;; esac
  return 1
}
emit_file() {
  tag="$1"; p="$2"; max="$3"
  [ -n "$p" ] && [ -f "$p" ] && [ ! -L "$p" ] && is_contained "$p" || return 0
  sz=$(wc -c < "$p" 2>/dev/null | tr -d ' \\t\\r\\n')
  case "$sz" in ''|*[!0-9]*) return 0 ;; esac
  [ "$sz" -gt 0 ] && [ "$sz" -le "$max" ] || return 0
  printf 'VELA_CODEX_FILE:%s:%s\\n' "$tag" "$sz"
  head -c "$sz" < "$p"
  printf '\\n'
}
cfg="$r_ch/config.toml"
custom=""
active_model=""
if [ -f "$cfg" ] && [ ! -L "$cfg" ] && command -v awk >/dev/null 2>&1; then
  csz=$(wc -c < "$cfg" 2>/dev/null | tr -d ' \\t\\r\\n')
  case "$csz" in ''|*[!0-9]*) csz=0 ;; esac
  if [ "$csz" -gt 0 ] && [ "$csz" -le ${MAX_CODEX_CONFIG_BYTES} ]; then
    meta=$(awk '
      function unq(s,  q, i, c, esc, res) {
        q = substr(s, 1, 1)
        if (q == "\\047") { s = substr(s, 2); i = index(s, "\\047"); return i > 0 ? substr(s, 1, i - 1) : "" }
        if (q != "\\"") return ""
        res = ""; esc = 0
        for (i = 2; i <= length(s); i++) {
          c = substr(s, i, 1)
          if (esc) { res = res c; esc = 0; continue }
          if (c == "\\\\") { esc = 1; continue }
          if (c == "\\"") return res
          res = res c
        }
        return ""
      }
      BEGIN { sec = "" }
      {
        line = $0; sub(/\\r$/, "", line); sub(/^[ \\t]+/, "", line)
        if (line == "" || substr(line, 1, 1) == "#") next
        if (substr(line, 1, 2) == "[[") { sec = "\\001"; next }
        if (substr(line, 1, 1) == "[") {
          s = line; sub(/^\\[[ \\t]*/, "", s); sub(/[ \\t]*\\][ \\t]*(#.*)?$/, "", s)
          gsub(/["\\047]/, "", s); sec = s; next
        }
        if (sec == "\\001") next
        if (line ~ /^(profile|model_catalog_json|model)[ \\t]*=/) {
          k = line; sub(/[ \\t]*=.*/, "", k)
          v = line; sub(/^[^=]*=[ \\t]*/, "", v)
          val = unq(v)
          if (val == "") next
          if (sec == "" && k == "profile") prof = val
          else if (sec == "" && k == "model_catalog_json") top_cat = val
          else if (sec == "" && k == "model") top_mod = val
          else if (k == "model_catalog_json") prof_cat[sec] = val
          else if (k == "model") prof_mod[sec] = val
        }
      }
      END {
        c = (prof != "" && ("profiles." prof) in prof_cat) ? prof_cat["profiles." prof] : top_cat
        m = (prof != "" && ("profiles." prof) in prof_mod) ? prof_mod["profiles." prof] : top_mod
        if (c != "") print "CAT=" c
        if (m != "") print "MOD=" m
      }
    ' "$cfg" 2>/dev/null || true)
    custom=$(printf '%s\\n' "$meta" | sed -n 's/^CAT=//p' | head -n 1)
    active_model=$(printf '%s\\n' "$meta" | sed -n 's/^MOD=//p' | head -n 1)
    case "$active_model" in *[!A-Za-z0-9._/:@-]*) active_model="" ;; esac
  fi
fi
if [ -n "$active_model" ]; then
  printf 'VELA_CODEX_MODEL:%s\\n' "$active_model"
fi
cache="$r_ch/models_cache.json"
if [ -n "$custom" ]; then
  case "$custom" in
    "~") custom="$r_home" ;;
    "~/"*) custom="$r_home/\${custom#"~/"}" ;;
    /*) ;;
    *) custom="$r_ch/$custom" ;;
  esac
  [ "$custom" != "$cache" ] && emit_file "CUSTOM" "$custom" ${MAX_CODEX_CATALOG_BYTES}
fi
emit_file "CACHE" "$cache" ${MAX_CODEX_CATALOG_BYTES}
`.trim()

function splitTomlTable(header: string): string {
  const parts: string[] = []
  let cur = ''
  let quote: '"' | "'" | '' = ''
  let esc = false
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!
    if (esc) {
      cur += ch
      esc = false
      continue
    }
    if (quote === '"' && ch === '\\') {
      esc = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '.') {
      parts.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  parts.push(cur.trim())
  return parts.join('.')
}

function parseCodexConfigMeta(configText: string): {
  catalogPath: string | null
  activeModel: string | null
} {
  let table: string | null = ''
  let activeProfile = ''
  let topCatalog = ''
  let topModel = ''
  const profileCatalogs = new Map<string, string>()
  const profileModels = new Map<string, string>()

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[[')) {
      table = null
      continue
    }
    const tblMatch = TOML_TABLE_RE.exec(line)
    if (tblMatch && !tblMatch[1]!.startsWith('[')) {
      table = splitTomlTable(tblMatch[1]!)
      continue
    }
    if (line.startsWith('[')) {
      table = null
      continue
    }
    if (table === null) continue
    const kv = TOML_KV_RE.exec(line)
    if (!kv) continue
    const key = kv[1]!
    const value = (
      kv[2] !== undefined ? kv[2].replace(/\\(.)/g, '$1') : (kv[3] ?? '')
    ).trim()
    if (!value) continue
    if (table === '' && key === 'profile') activeProfile = value
    else if (table === '' && key === 'model_catalog_json') topCatalog = value
    else if (table === '' && key === 'model') topModel = value
    else if (table.startsWith('profiles.') && key === 'model_catalog_json') {
      profileCatalogs.set(table, value)
    } else if (table.startsWith('profiles.') && key === 'model') {
      profileModels.set(table, value)
    }
  }

  const catalogPath =
    (activeProfile && profileCatalogs.get(`profiles.${activeProfile}`)) ||
    topCatalog ||
    null
  const activeModel =
    (activeProfile && profileModels.get(`profiles.${activeProfile}`)) ||
    topModel ||
    null
  return { catalogPath, activeModel }
}

/**
 * Extracts `model_catalog_json` from Codex `config.toml`, honoring the active
 * top-level `profile` (`[profiles.<name>]`) over top-level `model_catalog_json`.
 */
export function parseCodexConfigCatalogPath(configText: string): string | null {
  return parseCodexConfigMeta(configText).catalogPath
}

/** Parse sentinel-framed output from `CODEX_REMOTE_CATALOG_SCRIPT` (`CUSTOM` > `CACHE`). */
function parseRemoteCodexCatalogOutput(
  stdoutBytes: Uint8Array,
  parseModels: (jsonText: string) => HerdrModelChoice[],
): {
  models: HerdrModelChoice[]
  sawFile: boolean
  activeConfigModel?: string
} {
  const buf = Buffer.from(
    stdoutBytes.buffer,
    stdoutBytes.byteOffset,
    stdoutBytes.byteLength,
  )
  const sections = new Map<string, string>()
  let activeConfigModel: string | undefined
  let offset = 0
  while (offset < buf.byteLength) {
    const nl = buf.indexOf(0x0a, offset)
    if (nl < 0) break
    const header = buf.subarray(offset, nl).toString('utf8').trim()
    const modelMatch = /^VELA_CODEX_MODEL:(\S+)$/.exec(header)
    if (modelMatch) {
      activeConfigModel = modelMatch[1]!
      offset = nl + 1
      continue
    }
    const match = /^VELA_CODEX_FILE:(CUSTOM|CACHE):(\d+)$/.exec(header)
    if (!match) break
    const size = Number(match[2])
    const bodyStart = nl + 1
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > MAX_CODEX_CATALOG_BYTES ||
      bodyStart + size > buf.byteLength
    ) {
      break
    }
    sections.set(
      match[1]!,
      buf.subarray(bodyStart, bodyStart + size).toString('utf8'),
    )
    offset = bodyStart + size
    if (offset < buf.byteLength && buf[offset] === 0x0a) offset++
  }

  for (const tag of ['CUSTOM', 'CACHE'] as const) {
    const text = sections.get(tag)
    if (!text) continue
    const models = parseModels(text)
    if (models.length > 0) {
      return {
        models,
        sawFile: true,
        ...(activeConfigModel ? { activeConfigModel } : {}),
      }
    }
  }
  return {
    models: [],
    sawFile: sections.size > 0,
    ...(activeConfigModel ? { activeConfigModel } : {}),
  }
}

function expandTildePath(raw: string, homeDir: string): string {
  if (raw === '~') return homeDir
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homeDir, raw.slice(2))
  }
  return raw
}

function tryRealpath(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  return candidate === root || isStrictlyInside(root, candidate)
}

export function probeCodexLocalCatalog(opts: {
  localEnv: Record<string, string | undefined>
  localHomeDir: string
  parseModels: (jsonText: string) => HerdrModelChoice[]
}): CodexCatalogLookupResult {
  const { localEnv, localHomeDir, parseModels } = opts
  const rawCodexHome = localEnv.CODEX_HOME?.trim()
  const codexHome = rawCodexHome
    ? resolve(expandTildePath(rawCodexHome, localHomeDir))
    : join(localHomeDir, '.codex')
  const realCodexHome = tryRealpath(codexHome)
  if (!realCodexHome) {
    return {
      models: [],
      error: 'Codex model catalog not found (models_cache.json).',
    }
  }
  const realHome = tryRealpath(localHomeDir)
  const configText = readLocalBoundedNoFollow(
    join(realCodexHome, 'config.toml'),
    MAX_CODEX_CONFIG_BYTES,
    { rejectOversize: true },
  )
  const configMeta = configText
    ? parseCodexConfigMeta(configText)
    : { catalogPath: null, activeModel: null }
  const rawCustom = configMeta.catalogPath
  const activeConfigModel = configMeta.activeModel ?? undefined
  let sawReadableFile = false

  if (rawCustom && !rawCustom.includes('\0')) {
    const expanded = expandTildePath(rawCustom, localHomeDir)
    const resolved = isAbsolute(expanded)
      ? resolve(expanded)
      : resolve(realCodexHome, expanded)
    const realParent = tryRealpath(dirname(resolved))
    if (
      realParent !== null &&
      (isInsideOrEqual(realCodexHome, realParent) ||
        (realHome !== null && isInsideOrEqual(realHome, realParent)))
    ) {
      const text = readLocalBoundedNoFollow(
        join(realParent, basename(resolved)),
        MAX_CODEX_CATALOG_BYTES,
        { rejectOversize: true },
      )
      if (text !== null) {
        sawReadableFile = true
        const models = parseModels(text)
        if (models.length > 0) {
          return {
            models,
            ...(activeConfigModel ? { activeConfigModel } : {}),
          }
        }
      }
    }
  }

  const cacheText = readLocalBoundedNoFollow(
    join(realCodexHome, 'models_cache.json'),
    MAX_CODEX_CATALOG_BYTES,
    { rejectOversize: true },
  )
  if (cacheText !== null) {
    sawReadableFile = true
    const models = parseModels(cacheText)
    if (models.length > 0) {
      return {
        models,
        ...(activeConfigModel ? { activeConfigModel } : {}),
      }
    }
  }

  return {
    models: [],
    error: sawReadableFile
      ? 'No visible models found in Codex model catalog.'
      : 'Codex model catalog not found (models_cache.json).',
  }
}

export async function probeCodexRemoteCatalog(opts: {
  client: Pick<HerdrClient, 'machineExec'>
  machine: string
  timeoutSec: number
  parseModels: (jsonText: string) => HerdrModelChoice[]
}): Promise<CodexCatalogLookupResult> {
  const { client, machine, timeoutSec, parseModels } = opts
  try {
    const res = await client.machineExec({
      on: machine,
      argv: ['/bin/sh', '-c', CODEX_REMOTE_CATALOG_SCRIPT],
      timeout: timeoutSec,
    })
    if (res.timed_out) {
      return { models: [], error: 'Timed out discovering codex models.' }
    }
    if (res.truncated) {
      return {
        models: [],
        error: 'Codex model catalog output exceeded size limit.',
      }
    }
    const parsed = parseRemoteCodexCatalogOutput(res.stdoutBytes, parseModels)
    if (parsed.models.length > 0) {
      return {
        models: parsed.models,
        ...(parsed.activeConfigModel
          ? { activeConfigModel: parsed.activeConfigModel }
          : {}),
      }
    }
    if (res.code !== 0) {
      const detail = res.stderr.trim().split('\n')[0]?.trim()
      return {
        models: [],
        error: detail || `Failed to read codex catalog (exit ${res.code}).`,
      }
    }
    return {
      models: [],
      error: parsed.sawFile
        ? 'No visible models found in remote Codex model catalog.'
        : 'Codex model catalog not found on remote host.',
    }
  } catch (error) {
    return {
      models: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
