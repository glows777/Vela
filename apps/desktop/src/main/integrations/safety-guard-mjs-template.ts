/**
 * Standalone zero-dependency Node/Bun ESM guard runner template
 * (`<velaDir>/guards/vela-safety-guard.mjs`).
 *
 * Mirrors `safety-guard-rules.ts` (universal 2-rule evaluator) and
 * `safety-guard-custom.ts` (fail-closed `trusted-repos.json` allowlist +
 * POSIX uid/mode/exec checks) with zero external imports so it executes
 * cleanly under any Node/Bun runtime or Vela/Pi extension loader.
 */

import {
  SAFETY_GUARD_SENTINEL,
  TRUSTED_REPOS_FILENAME,
} from './safety-guard-custom.ts'
import { SAFETY_GUARD_SAFE_ENV_TEMPLATES } from './safety-guard-rules.ts'

export const SAFETY_GUARD_VERSION = '1.1.0'
export const SAFETY_GUARD_MJS_HEADER = `// managed-by: ${SAFETY_GUARD_SENTINEL}`
const CUSTOM_GUARD_TIMEOUT_MS = 3_000
const MANAGED_GUARD_PREFIX = `${SAFETY_GUARD_SENTINEL}.`

/** Generates the standalone zero-dependency Node/Bun ESM guard runner. */
export function buildSafetyGuardMjsSource(): string {
  const safeTemplatesJson = JSON.stringify(SAFETY_GUARD_SAFE_ENV_TEMPLATES)
  return `#!/usr/bin/env node
${SAFETY_GUARD_MJS_HEADER}
// version: ${SAFETY_GUARD_VERSION}
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const words = (s) => new Set(s.split(' '))
const SAFE_ENV_TEMPLATES = new Set(${safeTemplatesJson})
const MAX_NESTED_DEPTH = 4
const CUSTOM_TIMEOUT_MS = ${CUSTOM_GUARD_TIMEOUT_MS}
const CUSTOM_MAX_BUFFER = 256 * 1024
const CUSTOM_EXT_RE = /\\.(?:mjs|js|sh)$/i
const MANAGED_PREFIX = '${MANAGED_GUARD_PREFIX}'
const TRUSTED_REPOS_FILE = '${TRUSTED_REPOS_FILENAME}'
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const DIGITS_ONLY_RE = /^[0-9]+$/
const SHELL_BINS = words('sh bash zsh dash ksh ash')
const SHELL_TOOLS = words('bash shell run_command commandexecution command_execution local_shell exec_command shell_command')
const PPID_REF_RE = /(?:^|[^\\\\])\\$(?:\\{PPID(?:[^A-Za-z0-9_}][^}]*)?\\}|PPID(?![A-Za-z0-9_]))/
const HERDR_CORE_RE = /\\bherdr[-_.*[\\]()?+]*core\\b/i
const HERDR_EXACT_RE = /^herdr$/i
const PS_PPID_RE = /(?:^|[,\\s=])ppid(?:=|[,\\s]|$)/i
const PROC_STAT_RE = /\\/proc\\/(?:\\$\\$|self)\\/stat\\b/
const DOT_ENV_RE = /^\\.env(?:rc|[.*].*)?$/i
const GIT_ALL_FLAG_RE = /^--all(?:=(?:true|1|yes|on))?$/i
const GIT_GLOBAL_VAL = words('-C -c --git-dir --work-tree --namespace --super-prefix --config-env --exec-path')
const GIT_ADD_VAL = words('--chmod --pathspec-from-file')
const GIT_COMMIT_VAL = words('-m -F -C -c -t --message --file --reuse-message --reedit-message --fixup --squash --template --cleanup --author --date --pathspec-from-file --trailer')
const GIT_COMMIT_SHORT_VAL = words('m F C c t')
const WRAPPER_VAL = {
  sudo: words('-u -g -C -h -p -r -t -T -U'),
  env: words('-u -C -S --unset --chdir'),
  timeout: words('-s -k --signal --kill-after'),
  xargs: words('-n -I -J -L -P -s -d -E -a --max-args --replace --max-lines --max-procs --max-chars --delimiter --eof --arg-file'),
}
const PKILL_VAL = words('-u -U -G -P -g -s -t -F --signal')
const SHELL_KW = words('if then do else elif while until ! { }')
const PID_LOOKUP_CMDS = words('pgrep pidof ps grep egrep rg awk gawk mawk')

const blk = (ruleId, reason) => ({ action: 'block', ruleId, reason })
const cmdBase = (raw) => { const n = raw.replaceAll('\\\\', '/'); const idx = n.lastIndexOf('/'); return idx >= 0 ? n.slice(idx + 1) : n }

function readDollarParen(input, startIdx) {
  let depth = 0, quote = '', i = startIdx + 2
  const bodyStart = i
  while (i < input.length) {
    const ch = input[i]
    if (quote === "'") { if (ch === "'") quote = ''; i++; continue }
    if (ch === '\\\\' && i + 1 < input.length) { i += 2; continue }
    if (quote === '"') {
      if (ch === '"') quote = ''
      else if (ch === '$' && input[i + 1] === '(') { const n = readDollarParen(input, i); if (n) { i = n.endIdx + 1; continue } }
      i++; continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') { if (depth === 0) return { body: input.slice(bodyStart, i), endIdx: i }; depth-- }
    i++
  }
  return null
}

function readHeredocSpec(input, startIdx) {
  let i = startIdx + 2, stripTabs = false
  if (input[i] === '-') { stripTabs = true; i++ }
  while (i < input.length && (input[i] === ' ' || input[i] === '\\t')) i++
  let delim = '', quoted = false, q = ''
  while (i < input.length) {
    const ch = input[i]
    if (q) {
      if (ch === q) { q = ''; i++; continue }
      if (q === '"' && ch === '\\\\' && i + 1 < input.length) { delim += input[i + 1]; i += 2; continue }
      delim += ch; i++; continue
    }
    if (' \\t\\r\\n;&|()<>'.includes(ch)) break
    if (ch === "'" || ch === '"') { quoted = true; q = ch; i++; continue }
    if (ch === '\\\\' && i + 1 < input.length) { quoted = true; delim += input[i + 1]; i += 2; continue }
    delim += ch; i++
  }
  return { spec: delim ? { delim, stripTabs, quoted } : null, nextIdx: i }
}

function consumeHeredocs(input, startIdx, queue, subs) {
  let i = startIdx
  while (queue.length > 0 && i < input.length) {
    const hd = queue.shift(), bodyStart = i
    let bodyEnd = input.length
    while (i < input.length) {
      const lineStart = i, nl = input.indexOf('\\n', i), lineEnd = nl >= 0 ? nl : input.length
      let line = input.slice(lineStart, lineEnd)
      if (line.endsWith('\\r')) line = line.slice(0, -1)
      if (hd.stripTabs) line = line.replace(/^\\t+/, '')
      i = nl >= 0 ? nl + 1 : input.length
      if (line === hd.delim) { bodyEnd = lineStart; break }
    }
    if (!hd.quoted) {
      const body = input.slice(bodyStart, bodyEnd)
      for (let j = 0; j < body.length; ) {
        const ch = body[j]
        if (ch === '\\\\' && j + 1 < body.length) { j += 2; continue }
        if (ch === '$' && body[j + 1] === '(') { const n = readDollarParen(body, j); if (n) { subs.push(n.body); j = n.endIdx + 1; continue } }
        if (ch === '\`') { const end = body.indexOf('\`', j + 1); if (end > j) { subs.push(body.slice(j + 1, end)); j = end + 1; continue } }
        j++
      }
    }
  }
  return i
}

function parsePipelines(input) {
  const pipelines = [], subs = [], pendingHeredocs = []
  let pipe = [], toks = [], raw = '', value = '', hasTok = false, nonSingle = false, tokSubs = [], quote = '', skipNextRedir = false
  const clearBuf = () => { raw = ''; value = ''; hasTok = false; nonSingle = false; tokSubs = [] }
  const flushTok = () => {
    if (!hasTok) return
    if (skipNextRedir) { skipNextRedir = false; clearBuf(); return }
    toks.push({ raw, value, singleQuotedOnly: !nonSingle, substitutions: tokSubs })
    clearBuf()
  }
  const flushSeg = () => { flushTok(); skipNextRedir = false; if (toks.length) { pipe.push({ tokens: toks }); toks = [] } }
  const flushPipe = () => { flushSeg(); if (pipe.length) { pipelines.push(pipe); pipe = [] } }
  const consumeSub = (idx, inDQ) => {
    const ch = input[idx]
    if (ch === '$' && input[idx + 1] === '(') {
      const n = readDollarParen(input, idx); if (!n) return null
      if (!inDQ) { hasTok = true; nonSingle = true }
      const sl = input.slice(idx, n.endIdx + 1); raw += sl; value += sl; tokSubs.push(n.body); subs.push(n.body)
      return n.endIdx + 1
    }
    if (ch === '\`') {
      const end = input.indexOf('\`', idx + 1); if (end <= idx) return null
      if (!inDQ) { hasTok = true; nonSingle = true }
      const inner = input.slice(idx + 1, end), sl = input.slice(idx, end + 1)
      raw += sl; value += sl; tokSubs.push(inner); subs.push(inner)
      return end + 1
    }
    return null
  }
  for (let i = 0; i < input.length; ) {
    const ch = input[i]
    if (quote === "'") { if (ch === "'") quote = ''; else value += ch; raw += ch; i++; continue }
    if (quote === '"') {
      if (ch === '"') { quote = ''; raw += ch; i++; continue }
      if (ch === '\\\\' && i + 1 < input.length) {
        const nx = input[i + 1]; raw += ch + nx
        value += (nx === '"' || nx === '\\\\' || nx === '$' || nx === '\`') ? nx : (ch + nx)
        i += 2; continue
      }
      const ns = consumeSub(i, true); if (ns !== null) { i = ns; continue }
      raw += ch; value += ch; i++; continue
    }
    if (ch === '#' && !hasTok) { while (i < input.length && input[i] !== '\\n') i++; continue }
    if (ch === ' ' || ch === '\\t' || ch === '\\r') { flushTok(); i++; continue }
    if (ch === '\\n') { flushPipe(); i = consumeHeredocs(input, i + 1, pendingHeredocs, subs); continue }
    if (ch === ';' || ch === '(' || ch === ')') { flushPipe(); i++; continue }
    if (ch === '&') {
      if (input[i + 1] === '>') { flushTok(); i += input[i + 2] === '>' ? 3 : 2; skipNextRedir = true; continue }
      flushPipe(); i += input[i + 1] === '&' ? 2 : 1; continue
    }
    if (ch === '|') { if (input[i + 1] === '|') { flushPipe(); i += 2 } else { flushSeg(); i += input[i + 1] === '&' ? 2 : 1 }; continue }
    if (ch === '<' && input[i + 1] === '<' && input[i + 2] !== '<') {
      if (hasTok && DIGITS_ONLY_RE.test(raw)) clearBuf(); else flushTok()
      const hd = readHeredocSpec(input, i); if (hd.spec) pendingHeredocs.push(hd.spec); i = hd.nextIdx; continue
    }
    if (ch === '>' || ch === '<') {
      if (hasTok && DIGITS_ONLY_RE.test(raw)) clearBuf(); else flushTok()
      const nx = input[i + 1]
      if (ch === '<' && nx === '<' && input[i + 2] === '<') i += 3
      else if ((ch === '>' && (nx === '>' || nx === '&' || nx === '|')) || (ch === '<' && (nx === '&' || nx === '>'))) i += 2
      else i += 1
      skipNextRedir = true; continue
    }
    if (ch === "'") { hasTok = true; quote = "'"; raw += ch; i++; continue }
    if (ch === '"') { hasTok = true; nonSingle = true; quote = '"'; raw += ch; i++; continue }
    if (ch === '\\\\' && i + 1 < input.length) { hasTok = true; nonSingle = true; const nx = input[i + 1]; raw += ch + nx; if (nx !== '\\n') value += nx; i += 2; continue }
    const ns = consumeSub(i, false); if (ns !== null) { i = ns; continue }
    hasTok = true; nonSingle = true; raw += ch; value += ch; i++
  }
  flushPipe()
  return { pipelines, substitutions: subs }
}

function unwrapCommand(tokens) {
  let idx = 0
  for (let g = 0; g < 16 && idx < tokens.length; g++) {
    while (idx < tokens.length && (SHELL_KW.has(tokens[idx].value) || ENV_ASSIGN_RE.test(tokens[idx].value))) idx++
    if (idx >= tokens.length) return null
    const base = cmdBase(tokens[idx].value)
    if (base === 'builtin' || base === 'exec' || base === 'nohup' || base === 'time') {
      idx++; if (base === 'exec' && tokens[idx]?.value === '-a') idx += 2; if (tokens[idx]?.value === '--') idx++; continue
    }
    if (base === 'command') {
      idx++; let isQuery = false
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
        const fl = tokens[idx].value; idx++; if (fl === '--') break; if (fl.includes('v') || fl.includes('V')) isQuery = true
      }
      if (isQuery) return { cmd: 'command', args: tokens.slice(idx) }
      continue
    }
    const valSet = WRAPPER_VAL[base]
    if (valSet) {
      idx++
      while (idx < tokens.length) {
        const t = tokens[idx].value
        if (t === '--') { idx++; break }
        if (valSet.has(t)) { idx += 2; continue }
        if (t.startsWith('-') || (base === 'env' && ENV_ASSIGN_RE.test(t))) { idx++; continue }
        break
      }
      if (base === 'timeout' && idx < tokens.length) idx++; continue
    }
    if (base === 'nice') { idx++; if (tokens[idx]?.value === '-n') idx += 2; else if (tokens[idx]?.value.startsWith('-')) idx++; continue }
    return { cmd: base, args: tokens.slice(idx + 1) }
  }
  return null
}

const refsPpid = (p) => {
  const j = p.args.map((t) => t.value).join(' ')
  if ((p.cmd === 'ps' && PS_PPID_RE.test(j)) || PROC_STAT_RE.test(j)) return true
  return p.args.some((t) => !t.singleQuotedOnly && PPID_REF_RE.test(t.raw))
}
const targetsHerdrPid = (p) => PID_LOOKUP_CMDS.has(p.cmd) && HERDR_CORE_RE.test(p.args.map((t) => t.value).join(' '))

function checkHostProtection(parsed, prior) {
  if (parsed.cmd === 'kill') {
    for (const arg of parsed.args) {
      if (!arg.singleQuotedOnly && PPID_REF_RE.test(arg.raw)) {
        return blk('host-process-protection', 'Refusing to signal parent process ($PPID), which can terminate the host agent or terminal session.')
      }
      for (const sub of arg.substitutions) {
        const subParsed = parsePipelines(sub).pipelines.flatMap((p) => p.map((s) => unwrapCommand(s.tokens)).filter(Boolean))
        if (subParsed.some(refsPpid)) return blk('host-process-protection', 'Refusing to kill parent PID extracted via process inspection.')
        if (subParsed.some(targetsHerdrPid)) return blk('host-process-protection', 'Refusing to terminate herdr-core holder processes.')
      }
    }
    if (prior.some(refsPpid)) return blk('host-process-protection', 'Refusing to pipe parent PID (ppid) lookup into kill.')
    if (prior.some(targetsHerdrPid)) return blk('host-process-protection', 'Refusing to pipe herdr-core process lookup into kill.')
  }
  if (parsed.cmd === 'pkill' || parsed.cmd === 'killall') {
    let afterDD = false
    for (let i = 0; i < parsed.args.length; i++) {
      const val = parsed.args[i].value
      if (!afterDD && val === '--') { afterDD = true; continue }
      if (!afterDD && val.startsWith('-')) { if (PKILL_VAL.has(val)) i++; continue }
      if (HERDR_CORE_RE.test(val) || HERDR_EXACT_RE.test(val)) {
        return blk('host-process-protection', 'Refusing to run ' + parsed.cmd + ' targeting herdr-core holder processes.')
      }
    }
  }
  return null
}

function isBlanketPathspec(rawPath) {
  const tr = rawPath.trim().replaceAll('\\\\', '/')
  if (tr === ':/' || tr === '*' || tr === ':') return true
  let norm = tr
  while (norm.startsWith('./')) norm = norm.slice(2)
  norm = norm.replace(/\\/+$/, '')
  return norm === '' || norm === '.' || norm === '*'
}

function checkBlanketGit(parsed) {
  if (parsed.cmd !== 'git') return null
  const args = parsed.args
  let i = 0
  while (i < args.length) {
    const val = args[i].value
    if (val === '--') { i++; break }
    if (GIT_GLOBAL_VAL.has(val)) { i += 2; continue }
    if (val.startsWith('-')) { i++; continue }
    break
  }
  if (i >= args.length) return null
  const sub = args[i].value, subArgs = args.slice(i + 1)
  if (sub === 'add' || sub === 'stage') {
    let afterDD = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j].value
      if (!afterDD && val === '--') { afterDD = true; continue }
      if (!afterDD && val.startsWith('-')) {
        if (GIT_ALL_FLAG_RE.test(val) || val === '--no-ignore-removal' || (!val.startsWith('--') && val.slice(1).includes('A'))) {
          return blk('blanket-git-and-secrets', 'Blanket git staging ("git ' + sub + ' ' + val + '") is blocked; stage specific file paths instead.')
        }
        if (GIT_ADD_VAL.has(val)) j++; continue
      }
      if (isBlanketPathspec(val)) {
        return blk('blanket-git-and-secrets', 'Blanket git staging ("git ' + sub + ' ' + val + '") is blocked; stage specific file paths instead.')
      }
      const norm = val.trim().replaceAll('\\\\', '/').replace(/\\/+$/, '')
      const sl = norm.lastIndexOf('/'), base = sl >= 0 ? norm.slice(sl + 1) : norm
      if (DOT_ENV_RE.test(base) && !SAFE_ENV_TEMPLATES.has(base.toLowerCase())) {
        return blk('blanket-git-and-secrets', 'Staging secret file "' + base + '" via git ' + sub + ' is blocked (only template files like .env.example/.env.sample/.env.template/.env.schema are allowed).')
      }
    }
    return null
  }
  if (sub === 'commit') {
    let afterDD = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j].value
      if (!afterDD && val === '--') { afterDD = true; continue }
      if (afterDD || !val.startsWith('-')) continue
      if (GIT_ALL_FLAG_RE.test(val)) return blk('blanket-git-and-secrets', 'Blanket staging commit ("git commit ' + val + '") is blocked; stage specific files first.')
      if (GIT_COMMIT_VAL.has(val)) { j++; continue }
      if (!val.startsWith('--')) {
        const flags = val.slice(1)
        for (let k = 0; k < flags.length; k++) {
          const f = flags[k]
          if (f === 'a') return blk('blanket-git-and-secrets', 'Blanket staging commit ("git commit ' + val + '") is blocked; stage specific files first.')
          if (GIT_COMMIT_SHORT_VAL.has(f)) { if (k === flags.length - 1) j++; break }
        }
      }
    }
  }
  return null
}

function extractInlineShell(parsed) {
  if (!SHELL_BINS.has(parsed.cmd)) return null
  let foundC = false
  for (let i = 0; i < parsed.args.length; i++) {
    const val = parsed.args[i].value
    if (val === '--') return foundC ? (parsed.args[i + 1]?.value ?? null) : null
    if (!val.startsWith('-') && !val.startsWith('+')) return foundC ? val : null
    if (val === '-o' || val === '+o' || val === '--rcfile' || val === '--init-file') { i++; continue }
    if (val.startsWith('--')) continue
    const flags = val.slice(1)
    for (let k = 0; k < flags.length; k++) {
      const f = flags[k]
      if (val.startsWith('-') && f === 'c') foundC = true
      if (f === 'o') { if (k === flags.length - 1) i++; break }
    }
  }
  return null
}

function evalDepth(command, depth) {
  if (!command?.trim() || depth > MAX_NESTED_DEPTH) return { action: 'allow' }
  const { pipelines, substitutions } = parsePipelines(command)
  for (const pipeline of pipelines) {
    const prior = []
    for (const seg of pipeline) {
      const parsed = unwrapCommand(seg.tokens)
      if (!parsed) continue
      const h = checkHostProtection(parsed, prior); if (h) return h
      const g = checkBlanketGit(parsed); if (g) return g
      const inner = extractInlineShell(parsed)
      if (inner) { const r = evalDepth(inner, depth + 1); if (r.action === 'block') return r }
      prior.push(parsed)
    }
  }
  for (const sub of substitutions) { const r = evalDepth(sub, depth + 1); if (r.action === 'block') return r }
  return { action: 'allow' }
}

export function evaluateSafetyGuardCommand(command) { return evalDepth(command, 0) }

function lstatOrNull(p) { try { return { ok: true, stat: lstatSync(p) } } catch (e) { return e?.code === 'ENOENT' ? { ok: true, stat: null } : { ok: false, stat: null } } }
function realOrNull(p) { try { return realpathSync(p) } catch { return null } }
function strictlyInside(root, cand) { const rel = relative(root, cand); return Boolean(rel) && rel !== '.' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) }
function posixOwnedSafe(st) { return process.platform === 'win32' || typeof process.getuid !== 'function' ? true : (st.uid === process.getuid() && (st.mode & 0o022) === 0) }
function safeScriptStat(st, name) { return posixOwnedSafe(st) && (process.platform === 'win32' || !name.toLowerCase().endsWith('.sh') || (st.mode & 0o100) !== 0) }
function unsafeParents(target, boundary) {
  const rRoot = resolve(boundary), rel = relative(rRoot, dirname(resolve(target)))
  if (!rel || rel === '.' || rel.startsWith('..')) return false
  const realRoot = realOrNull(rRoot) ?? rRoot
  let cur = rRoot
  for (const seg of rel.split(sep).filter(Boolean)) {
    cur = join(cur, seg); const res = lstatOrNull(cur)
    if (!res.ok) return true; if (!res.stat) return false
    if (res.stat.isSymbolicLink() || !res.stat.isDirectory()) return true
    const rc = realOrNull(cur); if (!rc || !strictlyInside(realRoot, rc)) return true
  }
  return false
}
function readTrustedReposSet(velaDir, boundary) {
  const allowPath = join(velaDir, 'guards', TRUSTED_REPOS_FILE)
  if (unsafeParents(allowPath, boundary)) return new Set()
  const gStat = lstatOrNull(dirname(allowPath))
  if (gStat.ok && gStat.stat && (gStat.stat.isSymbolicLink() || !gStat.stat.isDirectory() || !posixOwnedSafe(gStat.stat))) return new Set()
  const st = lstatOrNull(allowPath)
  if (!st.ok || !st.stat || st.stat.isSymbolicLink() || !st.stat.isFile() || !posixOwnedSafe(st.stat)) return new Set()
  try {
    const doc = JSON.parse(readFileSync(allowPath, 'utf8'))
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.version !== 1 || !Array.isArray(doc.trustedRepos)) return new Set()
    return new Set(doc.trustedRepos.filter((r) => typeof r === 'string' && r.trim()).map((r) => resolve(r.trim())))
  } catch { return new Set() }
}
function scanGuardsDir(dir, boundary, seen) {
  if (unsafeParents(dir, boundary)) return []
  const parentVela = dirname(dir)
  if (strictlyInside(resolve(boundary), resolve(parentVela))) {
    const pSt = lstatOrNull(parentVela)
    if (!pSt.ok || !pSt.stat || pSt.stat.isSymbolicLink() || !pSt.stat.isDirectory() || !posixOwnedSafe(pSt.stat)) return []
  }
  const st = lstatOrNull(dir)
  if (!st.ok || !st.stat || st.stat.isSymbolicLink() || !st.stat.isDirectory() || !posixOwnedSafe(st.stat)) return []
  const realDir = realOrNull(dir); if (!realDir || seen.has(realDir)) return []
  seen.add(realDir)
  let names = []; try { names = readdirSync(dir).sort((a, b) => a.localeCompare(b)) } catch { return [] }
  const out = []
  for (const name of names) {
    if (name.startsWith('.') || name.startsWith(MANAGED_PREFIX) || !CUSTOM_EXT_RE.test(name)) continue
    const full = join(dir, name), fsRes = lstatOrNull(full)
    if (!fsRes.ok || !fsRes.stat || fsRes.stat.isSymbolicLink() || !fsRes.stat.isFile() || !safeScriptStat(fsRes.stat, name)) continue
    const rf = realOrNull(full); if (!rf || !strictlyInside(realDir, rf)) continue
    out.push(full)
  }
  return out
}
function findGitRoot(startDir) {
  let cur = resolve(startDir)
  for (let d = 0; d < 64; d++) {
    const m = lstatOrNull(join(cur, '.git')); if (m.ok && m.stat) return cur
    const parent = dirname(cur); if (parent === cur) break; cur = parent
  }
  return null
}

export function discoverCustomGuardScripts(opts = {}) {
  const homeDir = resolve(opts.homeDir || process.env.HOME || homedir())
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const inferredVela = basename(selfDir) === 'guards' ? dirname(selfDir) : ''
  const explicitVela = opts.velaDir || process.env.VELA_DIR || inferredVela
  const velaDir = explicitVela ? resolve(explicitVela) : join(homeDir, '.vela')
  const seen = new Set()
  const gBoundary = strictlyInside(homeDir, velaDir) ? homeDir : dirname(velaDir)
  const found = [...scanGuardsDir(join(velaDir, 'guards'), gBoundary, seen)]
  const trustedSet = readTrustedReposSet(velaDir, gBoundary)
  if (typeof opts.cwd === 'string' && opts.cwd.trim() && trustedSet.size > 0) {
    const rCwd = resolve(opts.cwd.trim()), st = lstatOrNull(rCwd)
    if (st.ok && st.stat?.isDirectory()) {
      const repoRoot = findGitRoot(rCwd)
      const realRoot = repoRoot ? realOrNull(repoRoot) : null
      const realCwd = realOrNull(rCwd)
      if (repoRoot && realRoot && trustedSet.has(realRoot)) {
        const list = []
        let cur = rCwd
        for (let d = 0; d < 64; d++) {
          list.push({ dir: join(cur, '.vela', 'guards'), boundary: cur })
          if (cur === repoRoot) break; const p = dirname(cur); if (p === cur) break; cur = p
        }
        list.reverse()
        for (const item of list) found.push(...scanGuardsDir(item.dir, item.boundary, seen))
      } else if (!repoRoot && realCwd && trustedSet.has(realCwd)) {
        found.push(...scanGuardsDir(join(rCwd, '.vela', 'guards'), rCwd, seen))
      }
    }
  }
  return found
}

function parseCustomJsonVerdict(raw, scriptName) {
  const trimmed = (raw || '').trim(); if (!trimmed) return null
  let doc; try { doc = JSON.parse(trimmed) } catch { return null }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null
  const ruleId = typeof doc.ruleId === 'string' && doc.ruleId.trim() ? doc.ruleId.trim() : 'custom-guard:' + scriptName
  if (doc.action === 'block' || doc.block === true || doc.decision === 'deny' || doc.decision === 'block') {
    return blk(ruleId, (typeof doc.reason === 'string' && doc.reason.trim()) || 'Blocked by custom guard "' + scriptName + '".')
  }
  const hso = doc.hookSpecificOutput
  if (hso && typeof hso === 'object' && hso.permissionDecision === 'deny') {
    return blk(ruleId, (typeof hso.permissionDecisionReason === 'string' && hso.permissionDecisionReason.trim()) || 'Blocked by custom guard "' + scriptName + '".')
  }
  return null
}

function runCustomGuard(scriptPath, ctx, timeoutMs) {
  const scriptName = basename(scriptPath)
  const isShell = scriptPath.toLowerCase().endsWith('.sh')
  const bin = isShell ? '/bin/sh' : process.execPath
  const childEnv = {
    ...process.env,
    VELA_GUARD_ENGINE: String(ctx.engine || ''),
    VELA_GUARD_TOOL: String(ctx.toolName || ''),
    VELA_GUARD_CWD: String(ctx.cwd || process.cwd()),
  }
  if (!isShell && process.versions?.electron) {
    childEnv.ELECTRON_RUN_AS_NODE = '1'
  }
  const payload = JSON.stringify({ version: 1, engine: ctx.engine || 'unknown', toolName: ctx.toolName || 'bash', command: ctx.command, cwd: ctx.cwd || process.cwd() })
  try {
    const stdout = execFileSync(bin, [scriptPath], {
      input: payload, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: CUSTOM_MAX_BUFFER,
      env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    return parseCustomJsonVerdict(stdout, scriptName)
  } catch (err) {
    if (err?.code === 'ETIMEDOUT' || err?.signal === 'SIGKILL') {
      return blk('custom-guard-timeout', 'Custom guard "' + scriptName + '" timed out after ' + timeoutMs + 'ms (' + scriptPath + '). Fix or remove the slow hook.')
    }
    const stderrText = typeof err?.stderr === 'string' ? err.stderr.trim() : Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8').trim() : ''
    const stdoutText = typeof err?.stdout === 'string' ? err.stdout.trim() : Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf8').trim() : ''
    const parsedOut = parseCustomJsonVerdict(stdoutText, scriptName); if (parsedOut) return parsedOut
    const detail = stderrText || stdoutText || (typeof err?.status === 'number' ? 'Custom guard "' + scriptName + '" exited with code ' + err.status + '.' : (err instanceof Error ? err.message : String(err)))
    return blk('custom-guard:' + scriptName, detail)
  }
}

export function evaluateSafetyGuard(input) {
  const command = typeof input?.command === 'string' ? input.command : ''
  const builtIn = evaluateSafetyGuardCommand(command); if (builtIn.action === 'block') return builtIn
  const timeoutMs = typeof input?.timeoutMs === 'number' && input.timeoutMs > 0 ? input.timeoutMs : CUSTOM_TIMEOUT_MS
  const scripts = discoverCustomGuardScripts({ cwd: input?.cwd, velaDir: input?.velaDir, homeDir: input?.homeDir })
  for (const scriptPath of scripts) {
    const decision = runCustomGuard(scriptPath, { command, cwd: input?.cwd, toolName: input?.toolName, engine: input?.engine }, timeoutMs)
    if (decision) return decision
  }
  return { action: 'allow' }
}

function parseEngineFlag(argv) {
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--engine' && argv[i + 1]) return argv[i + 1].trim().toLowerCase()
    if (argv[i].startsWith('--engine=')) return argv[i].slice('--engine='.length).trim().toLowerCase()
  }
  return ''
}

function isMainEntry() {
  if (!process.argv[1]) return false
  const selfPath = realOrNull(fileURLToPath(import.meta.url)) ?? resolve(fileURLToPath(import.meta.url))
  const argPath = realOrNull(process.argv[1]) ?? resolve(process.argv[1])
  return selfPath === argPath
}

if (isMainEntry()) {
  const cliEngine = parseEngineFlag(process.argv)
  let raw = ''
  if (!process.stdin.isTTY) { try { raw = readFileSync(0, 'utf8') } catch { raw = '' } }
  let doc = null
  if (raw.trim()) { try { doc = JSON.parse(raw) } catch { doc = null } }
  const isAgy = cliEngine === 'agy' || Boolean(doc && typeof doc === 'object' && doc.toolCall && typeof doc.toolCall === 'object')
  const engine = cliEngine || (isAgy ? 'agy' : 'claude')
  const toolName = isAgy
    ? (typeof doc?.toolCall?.name === 'string' ? doc.toolCall.name : '')
    : (typeof doc?.tool_name === 'string' ? doc.tool_name : typeof doc?.toolName === 'string' ? doc.toolName : '')
  const args = isAgy
    ? (doc?.toolCall?.args && typeof doc.toolCall.args === 'object' ? doc.toolCall.args : {})
    : (doc?.tool_input && typeof doc.tool_input === 'object' ? doc.tool_input : doc?.input && typeof doc.input === 'object' ? doc.input : {})
  const command = typeof args.CommandLine === 'string' ? args.CommandLine : typeof args.command === 'string' ? args.command : ''
  const rawCwd = [args.Cwd, args.cwd, args.workdir, doc?.cwd].find((v) => typeof v === 'string' && v.trim())
  const cwd = rawCwd ? rawCwd.trim() : process.cwd()
  if (!command.trim() || (toolName && !SHELL_TOOLS.has(toolName.toLowerCase()))) {
    if (isAgy) process.stdout.write('{"decision":"allow"}\\n')
    process.exit(0)
  }
  const decision = evaluateSafetyGuard({ command, cwd, toolName, engine })
  if (decision.action === 'block') {
    const msg = '[${SAFETY_GUARD_SENTINEL}:' + decision.ruleId + '] ' + decision.reason
    if (isAgy) { process.stdout.write(JSON.stringify({ decision: 'deny', reason: msg }) + '\\n'); process.exit(0) }
    process.stderr.write(msg + '\\n'); process.exit(2)
  }
  if (isAgy) process.stdout.write('{"decision":"allow"}\\n')
  process.exit(0)
}
`
}
