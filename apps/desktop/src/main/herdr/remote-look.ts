/**
 * 1-RTT POSIX-sh `LookScript` builder (with content-hashed lazy-cached Python
 * helper), strict parser, 5s per-machine TTL cache, microtask batch coalescing,
 * single-flight deduplication, and explicit invalidation helpers.
 */

import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { type HerdrSnapshot, unwrapHerdrShellArgv } from '../../shared/herdr.ts'
import {
  extractCodexOsc7577RefFromTerminal,
  parseHerdrSessionLabel,
} from '../../shared/herdr-resume.ts'
import {
  type CodexOpenFd,
  hasUnsafePathChars,
  normalizeRemoteHome,
} from './adapters/codex/fallback-select.ts'
import { MAX_FD_ENTRIES, MAX_LSOF_BYTES, scanLsofFieldOutput } from './lsof.ts'
import {
  allowedRootRelative,
  asRecord,
  detectTerminalEngine,
  isValidPid,
  isValidSessionId,
  UUID_RE,
} from './parsers/normalize.ts'
import type { BindingTerminal, TranscriptIO } from './parsers/types.ts'
import { shellQuote } from './remote-probe/exec.ts'
import { buildRemoteLookPyWrappers } from './remote-probe/runner.ts'
import { REMOTE_LOOK_PYTHON_HELPER } from './remote-probe/scripts.ts'
import { isZstdTranscriptPath } from './transcript-store/addressing.ts'

export { shellQuote }

export const REMOTE_LOOK_MAX_STDOUT_BYTES = 1024 * 1024
export const REMOTE_LOOK_TTL_MS = 5_000
const [VER, TO, MAX_M, MAX_PID, MAX_REQ, MISS] = [1, 5, 64, 0x7fffffff, 64, 92]
const [MAX_CL, MAX_CL_B, MAX_CH, MAX_TSK, MAX_LK, MAX_IDX] = [
  128, 65_536, 16, 256, 128, 512,
]
const AGY_DB_RE =
  /^\.gemini\/antigravity-cli\/conversations\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db(?:-wal|-shm)?$/i

export type RemoteClaudeSessionRecord = {
  pid: number
  sessionId: string
  cwd: string
}
export type RemoteAgyLookEntry =
  | { kind: 'locks'; paths: string[] }
  | { kind: 'dbs'; paths: string[] }
  | { kind: 'none' }
  | { kind: 'error' }
type FileIdx = { paths: string[]; complete: boolean }
export type RemoteMachineLook = {
  os: string
  remoteHome: string
  remoteNowSec: number | null
  probedClaudePids: Set<number>
  probedCodexPids: Set<number>
  probedAgyPids: Set<number>
  probedPiSessionIds: Set<string>
  claudeByPid: Map<number, RemoteClaudeSessionRecord>
  claudeSessionsComplete: boolean
  codex: {
    mode: 'proc' | 'lsof' | 'none'
    lsofOk: boolean
    alivePids: Set<number>
    gonePids: Set<number>
    overflowPids: Set<number>
    fdsByPid: Map<number, CodexOpenFd[]>
    childrenByPid: Map<number, number[] | null>
    appServerPid:
      | { kind: 'none' }
      | { kind: 'pid'; pid: number }
      | { kind: 'unknown' }
      | { kind: 'error' }
    lockMtimes: Map<string, number>
    lockMtimesState: 'ok' | 'error' | 'unavailable'
  }
  agyByPid: Map<number, RemoteAgyLookEntry>
  files: { claude: FileIdx; codex: FileIdx; pi: FileIdx }
}
type LookReq = {
  claudePids?: readonly number[]
  codexPids?: readonly number[]
  agyPids?: readonly number[]
  piSessionIds?: readonly string[]
}
type NormReq = {
  claudePids: number[]
  codexPids: number[]
  agyPids: number[]
  piSessionIds: string[]
}

const normP = (a?: readonly number[]) =>
  [...new Set((a ?? []).filter((p) => isValidPid(p) && p <= MAX_PID))]
    .slice(0, MAX_REQ)
    .sort((x, y) => x - y)
const normReq = (r: LookReq = {}): NormReq => ({
  claudePids: normP(r.claudePids),
  codexPids: normP(r.codexPids),
  agyPids: normP(r.agyPids),
  piSessionIds: [
    ...new Set(
      (r.piSessionIds ?? [])
        .map((s) => s.trim())
        .filter((s) => s && isValidSessionId(s)),
    ),
  ]
    .slice(0, MAX_REQ)
    .sort(),
})

const PY_LOOK = REMOTE_LOOK_PYTHON_HELPER(
  MAX_LK,
  MAX_FD_ENTRIES,
  MAX_LSOF_BYTES,
)

const PY_HASH = createHash('sha256')
  .update(PY_LOOK, 'utf8')
  .digest('hex')
  .slice(0, 16)
const PY_WRAPPERS = buildRemoteLookPyWrappers(PY_HASH, MISS)

function buildLookSh(pyMode: 'none' | 'cold' | 'warm'): string {
  const pyInit =
    pyMode === 'none'
      ? 'run_py() { return 1; }'
      : pyMode === 'warm'
        ? `pyf="$HOME/.cache/vela-remote/l-${PY_HASH}.py"; if [ "$has_py" -eq 1 ]; then [ ! -L "$HOME/.cache" ] && [ ! -L "$HOME/.cache/vela-remote" ] && [ -f "$pyf" ] && [ ! -L "$pyf" ] || exit ${MISS}; fi; run_py() { python3 -I -c ${shellQuote(PY_WRAPPERS.warm)} "$@" 2>/dev/null; }`
        : `py_h=${shellQuote(PY_LOOK)}; run_py() { python3 -I -c ${shellQuote(PY_WRAPPERS.cold)} "$py_h" "$@" 2>/dev/null; }`
  return [
    'export LC_ALL=C',
    `printf 'V\\t${VER}\\nOS\\t%s\\nHOME\\t%s\\nNOW\\t%s\\n' "$(uname -s 2>/dev/null || true)" "$HOME" "$(date +%s 2>/dev/null || true)"`,
    'os=$(uname -s 2>/dev/null || true); claude_pids="$1"; codex_pids="$2"; agy_pids="$3"; pi_ids="$4"; nl=\'\n\'; has_py=0; command -v python3 >/dev/null 2>&1 && has_py=1',
    pyInit,
    `cdir="$HOME/.claude/sessions"; if [ ! -L "$HOME/.claude" ] && [ -d "$cdir" ] && [ ! -L "$cdir" ]; then ccnt=0; ccomp=1; emit_c() { f="$1"; p="$2"; [ -f "$f" ] && [ ! -L "$f" ] || return 1; sz=$(wc -c < "$f" 2>/dev/null | tr -d " "); case "$sz" in ""|*[!0-9]*) return 1 ;; esac; [ "$sz" -le ${MAX_CL_B} ] || return 1; printf 'C\\t%s\\t%s\\n' "$p" "$(tr "\\r\\n" "  " < "$f" 2>/dev/null)"; ccnt=$((ccnt + 1)); }; for p in $claude_pids; do emit_c "$cdir/$p.json" "$p" || true; done; for f in "$cdir"/[0-9]*.json; do [ -f "$f" ] && [ ! -L "$f" ] || continue; if [ "$ccnt" -ge ${MAX_CL} ]; then ccomp=0; break; fi; base=\${f##*/}; p=\${base%.json}; case "$p" in ""|*[!0-9]*) continue ;; esac; case " $claude_pids " in *" $p "*) continue ;; esac; emit_c "$f" "$p" || true; done; printf 'CL_SESS_COMPLETE\\t%s\\n' "$ccomp"; elif [ ! -e "$cdir" ] && [ ! -L "$cdir" ]; then printf 'CL_SESS_COMPLETE\\t1\\n'; fi`,
    `if [ -n "$codex_pids" ]; then daemon_pid=""; if [ "$has_py" -eq 1 ]; then py_cx=$(run_py cx); py_rc=$?; if [ "$py_rc" -eq ${MISS} ]; then exit ${MISS}; fi; if [ "$py_rc" -eq 0 ] && [ -n "$py_cx" ]; then printf '%s\\n' "$py_cx"; daemon_pid=$(printf '%s\\n' "$py_cx" | sed -n 's/^CX_DAEMON\tpid\t\\([0-9][0-9]*\\)$/\\1/p' | head -n 1); else printf 'CX_DAEMON\\tunknown\\nCX_LM_ERR\\t1\\n'; fi; else printf 'CX_DAEMON\\tunknown\\nCX_LM_UNAVAILABLE\\t1\\n'; fi; add_cx() { case " $all_cx " in *" $1 "*) ;; *) all_cx="$all_cx $1" ;; esac; }; if [ -d /proc/$$/fd ]; then printf 'CX_MODE\\tproc\\n'; all_cx=""; ` +
      `for p in $codex_pids; do if [ -d "/proc/$p/fd" ] && [ -r "/proc/$p/fd" ]; then printf 'CX_ALIVE\\t%s\\n' "$p"; add_cx "$p"; tcnt=0; tover=0; ch=""; chcnt=0; for tf in /proc/"$p"/task/*/children; do [ -r "$tf" ] || continue; tcnt=$((tcnt + 1)); if [ "$tcnt" -gt ${MAX_TSK} ]; then tover=1; break; fi; for c in $(cat "$tf" 2>/dev/null); do case "$c" in ""|*[!0-9]*) continue ;; esac; [ "$c" != "$p" ] || continue; case " $ch " in *" $c "*) continue ;; esac; if [ "$chcnt" -lt ${MAX_CH} ]; then ch="$ch $c"; chcnt=$((chcnt + 1)); fi; done; done; if [ "$tover" -eq 1 ]; then printf 'CX_CH_OVERFLOW\\t%s\\n' "$p"; else printf 'CX_CH\\t%s\\t%s\\n' "$p" "\${ch# }"; for c in $ch; do add_cx "$c"; done; fi; else printf 'CX_GONE\\t%s\\n' "$p"; fi; done; ` +
      `[ -n "$daemon_pid" ] && add_cx "$daemon_pid"; for q in $all_cx; do [ -d "/proc/$q/fd" ] && [ -r "/proc/$q/fd" ] || continue; fcnt=0; for d in "/proc/$q/fd"/*; do [ -L "$d" ] || continue; n=\${d##*/}; case "$n" in ""|*[!0-9]*) continue ;; esac; fcnt=$((fcnt + 1)); if [ "$fcnt" -gt ${MAX_FD_ENTRIES} ]; then printf 'CX_FD_OVERFLOW\\t%s\\n' "$q"; break; fi; t=$(readlink "$d" 2>/dev/null) || continue; case "$t" in *"$nl"*) continue ;; *"/.codex/"*) ;; *) continue ;; esac; fl=""; [ -r "/proc/$q/fdinfo/$n" ] && { while read -r k v _; do if [ "$k" = "flags:" ]; then fl=$v; break; fi; done < "/proc/$q/fdinfo/$n"; } 2>/dev/null; printf 'CX_FD\\t%s\\t%s\\t%s\\n' "$q" "$fl" "$t"; done; done; ` +
      `elif [ "$os" = "Darwin" ]; then printf 'CX_MODE\\tlsof\\n'; all_cx=""; for p in $codex_pids; do add_cx "$p"; ch=""; chcnt=0; for c in $(pgrep -P "$p" 2>/dev/null || true); do case "$c" in ""|*[!0-9]*) continue ;; esac; [ "$c" != "$p" ] || continue; case " $ch " in *" $c "*) continue ;; esac; if [ "$chcnt" -lt ${MAX_CH} ]; then ch="$ch $c"; chcnt=$((chcnt + 1)); fi; done; printf 'CX_CH\\t%s\\t%s\\n' "$p" "\${ch# }"; for c in $ch; do add_cx "$c"; done; done; ` +
      `[ -n "$daemon_pid" ] && add_cx "$daemon_pid"; lsof_bin=/usr/sbin/lsof; [ -x "$lsof_bin" ] || lsof_bin=$(command -v lsof 2>/dev/null || true); csv=""; for q in $all_cx; do csv="\${csv:+$csv,}$q"; done; if [ -n "$lsof_bin" ] && [ -n "$csv" ]; then lsof_out=$("$lsof_bin" -nPbw -a -p "$csv" -d 0-9999 -Ffan 2>/dev/null); lsof_rc=$?; if [ "$lsof_rc" -eq 0 ] || [ "$lsof_rc" -eq 1 ]; then printf 'CX_LSOF_OK\\t1\\n'; [ -n "$lsof_out" ] && printf '%s\\n' "$lsof_out" | while IFS= read -r l; do [ -n "$l" ] && printf 'CX_LSOF\\t%s\\n' "$l"; done; else printf 'CX_LSOF_OK\\t0\\n'; fi; else printf 'CX_LSOF_OK\\t0\\n'; fi; fi; fi`,
    `if [ -n "$agy_pids" ] && [ "$has_py" -eq 1 ]; then if [ -d /proc/$$/fd ]; then run_py agy-linux $agy_pids; py_rc=$?; if [ "$py_rc" -eq ${MISS} ]; then exit ${MISS}; fi; elif [ "$os" = "Darwin" ] && [ -x /usr/sbin/lsof ]; then run_py agy-darwin $agy_pids; py_rc=$?; if [ "$py_rc" -eq ${MISS} ]; then exit ${MISS}; fi; fi; fi`,
    `idx_sub() { root="$1"; rel="$2"; ftag="$3"; ctag="$4"; cnt=0; comp=1; for d in "$root"/*; do [ -d "$d" ] && [ ! -L "$d" ] || continue; sub=\${d##*/}; for f in "$d"/*.jsonl; do [ -f "$f" ] && [ ! -L "$f" ] || continue; if [ "$cnt" -ge ${MAX_IDX} ]; then comp=0; break 2; fi; printf '%s\\t%s/%s/%s\\n' "$ftag" "$rel" "$sub" "\${f##*/}"; cnt=$((cnt + 1)); done; done; printf '%s\\t%s\\n' "$ctag" "$comp"; }`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX sh parameter expansion
    'pdir="$HOME/.pi/agent/sessions"; if [ ! -L "$HOME/.pi" ] && [ ! -L "$HOME/.pi/agent" ] && [ -d "$pdir" ] && [ ! -L "$pdir" ]; then for sid in $pi_ids; do for d in "$pdir"/*; do [ -d "$d" ] && [ ! -L "$d" ] || continue; sub=${d##*/}; for f in "$d"/*_"$sid".jsonl; do [ -f "$f" ] && [ ! -L "$f" ] || continue; printf \'PI_FILE\\t.pi/agent/sessions/%s/%s\\n\' "$sub" "${f##*/}"; done; done; done; idx_sub "$pdir" ".pi/agent/sessions" "PI_FILE" "PI_COMPLETE"; elif [ ! -e "$pdir" ] && [ ! -L "$pdir" ]; then printf \'PI_COMPLETE\\t1\\n\'; fi',
    'cldir="$HOME/.claude/projects"; if [ ! -L "$HOME/.claude" ] && [ -d "$cldir" ] && [ ! -L "$cldir" ]; then idx_sub "$cldir" ".claude/projects" "CL_FILE" "CL_COMPLETE"; elif [ ! -e "$cldir" ] && [ ! -L "$cldir" ]; then printf \'CL_COMPLETE\\t1\\n\'; fi',
    `cxdir="$HOME/.codex/sessions"; if [ ! -L "$HOME/.codex" ] && [ -d "$cxdir" ] && [ ! -L "$cxdir" ]; then cx_list=$(cd "$HOME" 2>/dev/null && find .codex/sessions -maxdepth 4 -type f \\( -name "rollout-*.jsonl" -o -name "rollout-*.jsonl.zst" \\) 2>/dev/null | head -n ${MAX_IDX + 1} || true); if [ -n "$cx_list" ]; then printf '%s\\n' "$cx_list" | { cxcnt=0; cxcomp=1; while IFS= read -r rel; do [ -n "$rel" ] || continue; if [ "$cxcnt" -ge ${MAX_IDX} ]; then cxcomp=0; break; fi; [ ! -L "$HOME/$rel" ] || continue; printf 'CX_FILE\\t%s\\n' "$rel"; cxcnt=$((cxcnt + 1)); done; printf 'CX_COMPLETE\\t%s\\n' "$cxcomp"; }; else printf 'CX_COMPLETE\\t1\\n'; fi; elif [ ! -e "$cxdir" ] && [ ! -L "$cxdir" ]; then printf 'CX_COMPLETE\\t1\\n'; fi`,
    `printf 'END\\t${VER}\\n'`,
  ].join('\n')
}

const SCRIPTS = {
  none: buildLookSh('none'),
  cold: buildLookSh('cold'),
  warm: buildLookSh('warm'),
} as const

export function buildRemoteLookCommand(
  req: LookReq = {},
  options?: { cachedPy?: boolean },
): { argv: string[]; requested: NormReq } {
  const r = normReq(req)
  const sc =
    !r.codexPids.length && !r.agyPids.length
      ? SCRIPTS.none
      : options?.cachedPy
        ? SCRIPTS.warm
        : SCRIPTS.cold
  return {
    argv: [
      '/bin/sh',
      '-c',
      sc,
      '_',
      r.claudePids.join(' '),
      r.codexPids.join(' '),
      r.agyPids.join(' '),
      r.piSessionIds.join(' '),
    ],
    requested: r,
  }
}

export function parseClaudePidSessionJson(
  text: string | null | undefined,
  expectedPid: number,
  options?: { allowWindowsAbs?: boolean },
): RemoteClaudeSessionRecord | null {
  if (!text || text.length > MAX_CL_B) return null
  let rec: Record<string, unknown> | null = null
  try {
    rec = asRecord(JSON.parse(text))
  } catch {
    return null
  }
  if (
    !rec ||
    (rec.pid !== undefined && rec.pid !== expectedPid) ||
    typeof rec.sessionId !== 'string' ||
    !isValidSessionId(rec.sessionId) ||
    typeof rec.cwd !== 'string'
  )
    return null
  const ok = options?.allowWindowsAbs
    ? posix.isAbsolute(rec.cwd) || /^[A-Za-z]:[\\/]/.test(rec.cwd)
    : posix.isAbsolute(rec.cwd) && !hasUnsafePathChars(rec.cwd)
  return ok
    ? { pid: expectedPid, sessionId: rec.sessionId, cwd: rec.cwd }
    : null
}

const toPid = (s: string) => {
  const n = /^\d+$/.test(s) ? Number(s) : 0
  return isValidPid(n) && n <= MAX_PID ? n : null
}
const splitTab = (s: string): [string, string] | null => {
  const i = s.indexOf('\t')
  return i > 0 ? [s.slice(0, i), s.slice(i + 1)] : null
}

function parseCodexLsof(
  lines: readonly string[],
  cx: RemoteMachineLook['codex'],
): boolean {
  if (!lines.length) return true
  const out = `${lines.join('\n')}\n`
  if (out.length > MAX_LSOF_BYTES) return false
  const cnts = new Map<number, number>()
  const ok = scanLsofFieldOutput(out, {
    rejectOrphanTags: new Set(['a', 'n']),
    onDescriptor: (r) => {
      cx.alivePids.add(r.pid)
      if (!/^\d+$/.test(r.fd) || !r.name || r.name.endsWith(' (deleted)'))
        return true
      const n = (cnts.get(r.pid) ?? 0) + 1
      cnts.set(r.pid, n)
      if (n > MAX_FD_ENTRIES) {
        cx.overflowPids.add(r.pid)
        return true
      }
      if (r.name.includes('/.codex/')) {
        const l = cx.fdsByPid.get(r.pid) ?? []
        l.push({
          path: r.name,
          writable: r.access === 'w' || r.access === 'u',
        })
        cx.fdsByPid.set(r.pid, l)
      }
      return true
    },
  })
  if (!ok) return false
  for (const l of lines) {
    const p = l.startsWith('p') ? toPid(l.slice(1)) : null
    if (p) cx.alivePids.add(p)
  }
  return true
}

export function parseRemoteLookOutput(
  stdout: string,
  req: NormReq,
): RemoteMachineLook | null {
  if (
    !stdout ||
    stdout.length > REMOTE_LOOK_MAX_STDOUT_BYTES ||
    !stdout.endsWith('\n')
  )
    return null
  const lines = stdout.slice(0, -1).split('\n')
  if (
    lines.length < 3 ||
    lines[0] !== `V\t${VER}` ||
    lines.at(-1) !== `END\t${VER}`
  )
    return null

  let os = ''
  let remoteHome: string | null = null
  let remoteNowSec: number | null = null
  let claudeSessionsComplete = false
  const claudeByPid = new Map<number, RemoteClaudeSessionRecord>()
  const cx: RemoteMachineLook['codex'] = {
    mode: 'none',
    lsofOk: false,
    alivePids: new Set(),
    gonePids: new Set(),
    overflowPids: new Set(),
    fdsByPid: new Map(),
    childrenByPid: new Map(),
    appServerPid: { kind: 'unknown' },
    lockMtimes: new Map(),
    lockMtimesState: 'unavailable',
  }
  const lsofLines: string[] = []
  const agyByPid = new Map<number, RemoteAgyLookEntry>()
  const seen = {
    claude: new Set<string>(),
    codex: new Set<string>(),
    pi: new Set<string>(),
  }
  const files = {
    claude: { paths: [] as string[], complete: false },
    codex: { paths: [] as string[], complete: false },
    pi: { paths: [] as string[], complete: false },
  }
  const addFile = (k: keyof typeof files, raw: string, pfx: string) => {
    if (
      raw &&
      !hasUnsafePathChars(raw) &&
      raw.startsWith(pfx) &&
      !seen[k].has(raw)
    ) {
      seen[k].add(raw)
      files[k].paths.push(raw)
    }
  }
  const addPid = (s: Set<number>, v: string) => {
    const p = toPid(v)
    if (p) s.add(p)
  }

  for (let i = 1; i < lines.length - 1; i++) {
    const pair = splitTab(lines[i]!)
    if (!pair) continue
    const [tag, v] = pair
    if (tag === 'OS') os = v.trim()
    else if (tag === 'HOME') remoteHome = normalizeRemoteHome(v)
    else if (tag === 'NOW') {
      const n = /^\d+$/.test(v.trim()) ? Number(v.trim()) : 0
      if (Number.isSafeInteger(n) && n > 0) remoteNowSec = n
    } else if (tag === 'CL_SESS_COMPLETE')
      claudeSessionsComplete = v.trim() === '1'
    else if (tag === 'C') {
      const s = splitTab(v)
      const p = s ? toPid(s[0]) : null
      const r = p ? parseClaudePidSessionJson(s![1], p) : null
      if (r) claudeByPid.set(r.pid, r)
    } else if (tag === 'CX_DAEMON') {
      if (v === 'none' || v === 'unknown' || v === 'error')
        cx.appServerPid = { kind: v }
      else {
        const p = v.startsWith('pid\t') ? toPid(v.slice(4)) : null
        cx.appServerPid = p ? { kind: 'pid', pid: p } : { kind: 'error' }
      }
    } else if (tag === 'CX_MODE' && (v === 'proc' || v === 'lsof')) cx.mode = v
    else if (tag === 'CX_ALIVE') addPid(cx.alivePids, v)
    else if (tag === 'CX_GONE') addPid(cx.gonePids, v)
    else if (tag === 'CX_FD_OVERFLOW') addPid(cx.overflowPids, v)
    else if (tag === 'CX_CH_OVERFLOW') {
      const p = toPid(v)
      if (p) cx.childrenByPid.set(p, null)
    } else if (tag === 'CX_CH') {
      const t = v.indexOf('\t')
      const p = toPid(t >= 0 ? v.slice(0, t) : v)
      if (p && cx.childrenByPid.get(p) !== null) {
        const raw = t >= 0 ? v.slice(t + 1).trim() : ''
        cx.childrenByPid.set(
          p,
          raw
            ? [
                ...new Set(
                  raw
                    .split(/\s+/)
                    .map(toPid)
                    .filter((c): c is number => c !== null && c !== p)
                    .slice(0, MAX_CH),
                ),
              ]
            : [],
        )
      }
    } else if (tag === 'CX_FD') {
      const p1 = splitTab(v)
      const p = p1 ? toPid(p1[0]) : null
      const t3 = p1 ? p1[1].indexOf('\t') : -1
      const fp = t3 >= 0 ? p1![1].slice(t3 + 1) : ''
      if (p && t3 >= 0 && !hasUnsafePathChars(fp)) {
        const l = cx.fdsByPid.get(p) ?? []
        if (l.length >= MAX_FD_ENTRIES) cx.overflowPids.add(p)
        else {
          const ft = p1![1].slice(0, t3).trim()
          const fl = /^[0-7]{1,17}$/.test(ft)
            ? Number.parseInt(ft, 8)
            : Number.NaN
          l.push({
            path: fp,
            writable:
              Number.isSafeInteger(fl) && ((fl & 3) === 1 || (fl & 3) === 2),
          })
          cx.fdsByPid.set(p, l)
        }
      }
    } else if (tag === 'CX_LSOF_OK') cx.lsofOk = v.trim() === '1'
    else if (tag === 'CX_LSOF') lsofLines.push(v)
    else if (tag === 'CX_LM') {
      const s = splitTab(v)
      const ms = s ? Number(s[0]) : Number.NaN
      if (
        s &&
        Number.isFinite(ms) &&
        ms >= 0 &&
        s[1] &&
        !hasUnsafePathChars(s[1])
      )
        cx.lockMtimes.set(posix.normalize(s[1]), ms)
    } else if (tag === 'CX_LM_OK') {
      if (v.trim() === '1' && cx.lockMtimesState !== 'error')
        cx.lockMtimesState = 'ok'
    } else if (tag === 'CX_LM_ERR') cx.lockMtimesState = 'error'
    else if (tag === 'CX_LM_UNAVAILABLE' && cx.lockMtimesState !== 'error')
      cx.lockMtimesState = 'unavailable'
    else if (tag === 'AGY_ERR' || tag === 'AGY_NONE') {
      const p = toPid(v)
      if (p && (tag === 'AGY_ERR' || !agyByPid.has(p)))
        agyByPid.set(p, { kind: tag === 'AGY_ERR' ? 'error' : 'none' })
    } else if (tag === 'AGY_LOCK' || tag === 'AGY_DB') {
      const s = splitTab(v)
      const p = s ? toPid(s[0]) : null
      const rel = s?.[1].trim() ?? ''
      const kind = tag === 'AGY_LOCK' ? 'locks' : 'dbs'
      const prev = p ? agyByPid.get(p) : undefined
      if (
        p &&
        rel &&
        !hasUnsafePathChars(rel) &&
        prev?.kind !== 'error' &&
        !(kind === 'dbs' && prev?.kind === 'locks')
      ) {
        if (prev?.kind === kind) prev.paths.push(rel)
        else agyByPid.set(p, { kind, paths: [rel] })
      }
    } else if (tag === 'PI_FILE') addFile('pi', v, '.pi/agent/sessions/')
    else if (tag === 'PI_COMPLETE') files.pi.complete = v.trim() === '1'
    else if (tag === 'CL_FILE') addFile('claude', v, '.claude/projects/')
    else if (tag === 'CL_COMPLETE') files.claude.complete = v.trim() === '1'
    else if (tag === 'CX_FILE') addFile('codex', v, '.codex/sessions/')
    else if (tag === 'CX_COMPLETE') files.codex.complete = v.trim() === '1'
  }
  if (!os || !remoteHome) return null
  if (cx.mode === 'lsof' && cx.lsofOk && !parseCodexLsof(lsofLines, cx))
    cx.lsofOk = false
  for (const [pid, e] of agyByPid) {
    const bad =
      e.kind === 'locks'
        ? !e.paths.every((p) => {
            const b = posix.basename(p)
            return (
              p.startsWith('.gemini/antigravity-cli/presence/') &&
              b.endsWith('.lock') &&
              UUID_RE.test(b.slice(0, -5))
            )
          })
        : e.kind === 'dbs' && !e.paths.every((p) => AGY_DB_RE.test(p))
    if (bad) agyByPid.set(pid, { kind: 'error' })
  }
  return {
    os,
    remoteHome,
    remoteNowSec,
    probedClaudePids: new Set(req.claudePids),
    probedCodexPids: new Set(req.codexPids),
    probedAgyPids: new Set(req.agyPids),
    probedPiSessionIds: new Set(req.piSessionIds),
    claudeByPid,
    claudeSessionsComplete,
    codex: cx,
    agyByPid,
    files,
  }
}

type Batch = {
  c: Set<number>
  x: Set<number>
  a: Set<number>
  p: Set<string>
  promise: Promise<RemoteMachineLook | null>
  resolve: (v: RemoteMachineLook | null) => void
}
type MState = {
  gen: number
  pyCached: boolean
  cached?: { look: RemoteMachineLook; exp: number }
  inFlight?: {
    req: NormReq
    gen: number
    promise: Promise<RemoteMachineLook | null>
  }
  pending?: Batch
}
const cacheByKey = new WeakMap<object, Map<string, MState>>()

function getState(key: object, m: string): MState {
  let map = cacheByKey.get(key)
  if (!map) {
    map = new Map()
    cacheByKey.set(key, map)
  }
  let st = map.get(m)
  if (!st) {
    if (map.size >= MAX_M) {
      const k = map.keys().next().value
      if (k !== undefined) map.delete(k)
    }
    st = { gen: 0, pyCached: false }
    map.set(m, st)
  }
  return st
}

const addReq = (b: Batch, r: NormReq) => {
  for (const p of r.claudePids) b.c.add(p)
  for (const p of r.codexPids) b.x.add(p)
  for (const p of r.agyPids) b.a.add(p)
  for (const s of r.piSessionIds) b.p.add(s)
}

export function collectRemoteLookRequestForTerminal(
  t: BindingTerminal,
): LookReq {
  const eng = detectTerminalEngine(t)
  const pid =
    t.foreground?.pid ?? ((t.state ?? 'live') === 'live' ? t.pid : null) ?? null
  if (eng === 'claude' && isValidPid(pid)) return { claudePids: [pid] }
  if (
    eng === 'codex' &&
    isValidPid(pid) &&
    !extractCodexOsc7577RefFromTerminal(t)
  )
    return { codexPids: [pid] }
  if (eng === 'agy' && isValidPid(pid)) return { agyPids: [pid] }
  if (eng !== 'pi') return {}
  const ids: string[] = []
  for (const raw of [t.labels['vela.session'], t.labels['alma.session']]) {
    const p = raw ? parseHerdrSessionLabel(raw, 'pi', false) : null
    if (p?.engine === 'pi' && p.sessionId) ids.push(p.sessionId)
  }
  const argv = unwrapHerdrShellArgv(
    t.foreground?.argv.length ? t.foreground.argv : t.argv,
  )
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') break
    if (a === '--session-id' || a === '--session') {
      const n = argv[i + 1]
      if (n && !n.includes('/') && !n.endsWith('.jsonl') && isValidSessionId(n))
        ids.push(n)
      break
    }
    if (a.startsWith('--session-id=') && isValidSessionId(a.slice(13))) {
      ids.push(a.slice(13))
      break
    }
  }
  return ids.length ? { piSessionIds: ids } : {}
}

const lookCovers = (l: RemoteMachineLook, r: NormReq) =>
  r.claudePids.every(
    (p) =>
      l.claudeByPid.has(p) ||
      l.claudeSessionsComplete ||
      l.probedClaudePids.has(p),
  ) &&
  r.codexPids.every((p) => l.probedCodexPids.has(p)) &&
  r.agyPids.every((p) => l.probedAgyPids.has(p)) &&
  r.piSessionIds.every(
    (s) => l.files.pi.complete || l.probedPiSessionIds.has(s),
  )
const reqCovers = (sup: NormReq, sub: NormReq) =>
  sub.claudePids.every((p) => sup.claudePids.includes(p)) &&
  sub.codexPids.every((p) => sup.codexPids.includes(p)) &&
  sub.agyPids.every((p) => sup.agyPids.includes(p)) &&
  sub.piSessionIds.every((s) => sup.piSessionIds.includes(s))

export async function getRemoteMachineLook(
  machine: string,
  io: Pick<TranscriptIO, 'exec' | 'listRemoteTerminals' | 'remoteLookKey'>,
  req: LookReq = {},
  options?: { now?: () => number; ttlMs?: number },
): Promise<RemoteMachineLook | null> {
  const m = machine.trim()
  if (!m) return null
  const [nowFn, ttlMs, norm] = [
    options?.now ?? Date.now,
    options?.ttlMs ?? REMOTE_LOOK_TTL_MS,
    normReq(req),
  ]
  const st = getState(io.remoteLookKey ?? io, m)
  if (st.cached && st.cached.exp > nowFn() && lookCovers(st.cached.look, norm))
    return st.cached.look
  if (st.inFlight && reqCovers(st.inFlight.req, norm))
    return st.inFlight.promise
  if (!st.pending) {
    let resolve!: (v: RemoteMachineLook | null) => void
    const promise = new Promise<RemoteMachineLook | null>((r) => {
      resolve = r
    })
    const batch: Batch = {
      c: new Set(),
      x: new Set(),
      a: new Set(),
      p: new Set(),
      promise,
      resolve,
    }
    st.pending = batch
    queueMicrotask(() => {
      if (st.pending === batch) st.pending = undefined
      for (const t of io.listRemoteTerminals?.(m) ?? [])
        if (t.machine === m)
          addReq(batch, normReq(collectRemoteLookRequestForTerminal(t)))
      const merged = normReq({
        claudePids: [...batch.c],
        codexPids: [...batch.x],
        agyPids: [...batch.a],
        piSessionIds: [...batch.p],
      })
      if (
        st.cached &&
        st.cached.exp > nowFn() &&
        lookCovers(st.cached.look, merged)
      )
        return batch.resolve(st.cached.look)
      if (st.inFlight && reqCovers(st.inFlight.req, merged)) {
        void st.inFlight.promise.then(batch.resolve, () => batch.resolve(null))
        return
      }
      const gen = st.gen
      const rpc = (async () => {
        const warm = st.pyCached
        const cmd = buildRemoteLookCommand(merged, { cachedPy: warm })
        let res = await io
          .exec({ on: m, argv: cmd.argv, timeout: TO })
          .catch(() => null)
        if (warm && res?.code === MISS && !res.timedOut) {
          st.pyCached = false
          res = await io
            .exec({
              on: m,
              argv: buildRemoteLookCommand(merged, { cachedPy: false }).argv,
              timeout: TO,
            })
            .catch(() => null)
        }
        if (res?.code !== 0 || res.timedOut || res.truncated) return null
        if (res.stdout.includes(`\nPY_CACHED\t${PY_HASH}\n`)) st.pyCached = true
        const look = parseRemoteLookOutput(res.stdout, cmd.requested)
        if (look && st.gen === gen) st.cached = { look, exp: nowFn() + ttlMs }
        return look
      })()
      const flight = { req: merged, gen, promise: rpc }
      st.inFlight = flight
      void rpc
        .finally(() => {
          if (st.inFlight === flight) st.inFlight = undefined
        })
        .then(batch.resolve, () => batch.resolve(null))
    })
  }
  addReq(st.pending, norm)
  return st.pending.promise
}

export function invalidateRemoteMachineLook(
  ioOrKey: object,
  machine?: string | null,
): void {
  const rk = (ioOrKey as { remoteLookKey?: unknown }).remoteLookKey
  const map = cacheByKey.get(
    typeof rk === 'object' && rk !== null ? rk : ioOrKey,
  )
  if (!map) return
  const list =
    machine === undefined
      ? [...map.values()]
      : machine?.trim() && map.get(machine.trim())
        ? [map.get(machine.trim())!]
        : []
  for (const st of list) {
    st.gen += 1
    st.cached = undefined
    st.inFlight = undefined
  }
}

export const lookupRemoteClaudeSession = (
  look: RemoteMachineLook | undefined,
  pid: number,
): { hit: true; record: RemoteClaudeSessionRecord | null } | { hit: false } =>
  !look
    ? { hit: false }
    : look.claudeByPid.has(pid)
      ? { hit: true, record: look.claudeByPid.get(pid)! }
      : look.claudeSessionsComplete || look.probedClaudePids.has(pid)
        ? { hit: true, record: null }
        : { hit: false }

export const lookupRemoteAgyEntry = (
  look: RemoteMachineLook | undefined,
  pid: number,
): RemoteAgyLookEntry | null => look?.agyByPid.get(pid) ?? null

export function syncRemoteLookInvalidation(
  io: object,
  sigs: Map<string, string>,
  snap: HerdrSnapshot,
): void {
  const [inv, seen] = [new Set<string>(), new Set<string>()]
  for (const t of snap.terminals) {
    if (!t.machine) continue
    seen.add(t.address)
    const sig = `${t.machine}\0${t.state}\0${t.pid ?? ''}\0${t.foreground?.pid ?? ''}`
    if (sigs.has(t.address) && sigs.get(t.address) !== sig) inv.add(t.machine)
    sigs.set(t.address, sig)
  }
  for (const [addr, prev] of [...sigs]) {
    if (seen.has(addr)) continue
    sigs.delete(addr)
    const m = prev.slice(0, prev.indexOf('\0'))
    if (m) inv.add(m)
  }
  for (const m of inv) invalidateRemoteMachineLook(io, m)
}

export function lookupRemoteUniqueEngineFile(
  look: RemoteMachineLook | undefined,
  engine: 'pi' | 'codex' | 'claude',
  matchesName: (name: string) => boolean,
  subDir?: string,
  sessionId?: string,
): { hit: true; path: string | null } | { hit: false } {
  if (!look) return { hit: false }
  const idx = look.files[engine]
  const ex =
    idx.complete ||
    (engine === 'pi' &&
      sessionId !== undefined &&
      look.probedPiSessionIds.has(sessionId))
  const pfx = `${allowedRootRelative(engine)}/${subDir ? `${subDir}/` : ''}`
  const hits = idx.paths.filter(
    (rel) =>
      rel.startsWith(pfx) &&
      (!subDir || !rel.slice(pfx.length).includes('/')) &&
      matchesName(posix.basename(rel)),
  )
  if (hits.length > 1) {
    if (engine === 'codex') {
      const plain = hits.filter((p) => !isZstdTranscriptPath(p))
      if (plain.length === 1)
        return ex ? { hit: true, path: plain[0]! } : { hit: false }
    }
    return { hit: true, path: null }
  }
  return ex ? { hit: true, path: hits[0] ?? null } : { hit: false }
}
