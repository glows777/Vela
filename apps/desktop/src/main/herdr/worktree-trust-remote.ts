/**
 * Remote SSH (`machine !== null`) workspace trust inheritance and cleanup helpers
 * for managed Git worktrees across all 5 engines (`claude`, `codex`, `agy`, `pi`, `vela`).
 *
 * Security invariants:
 * - Zero shell interpolation: all paths and modes travel as POSIX positional params.
 * - `claude` & `codex` config mutations use `O_CREAT|O_EXCL|O_NOFOLLOW` `0600` temp
 *   files + atomic `os.replace`, refusing symlink targets.
 * - Revocation strictly validates the worktree path lives under `$HOME/.vela/herdr-worktrees/`.
 * - Fail-open on remote errors so a missing Python/config never blocks launching an agent.
 */

import { requireEngineCapabilityDriver } from './adapters/engine-driver.ts'
import {
  execWorktreeCommand,
  type WorktreeExecContext,
} from './worktree-exec.ts'
import {
  type PrepareManagedTrustInput,
  type PrepareManagedTrustResult,
  withAsyncKeyLock,
} from './worktree-trust-toml.ts'

const REMOTE_TRUST_TIMEOUT_MS = 10_000

const REMOTE_TRUST_PYTHON = `
import json, os, re, sqlite3, sys
from urllib.parse import quote
try:
    import fcntl
except ImportError:
    fcntl = None

def darwin_canon(p):
    cur = p
    missing = []
    open_flags = os.O_RDONLY | getattr(os, 'O_NONBLOCK', 0)
    while True:
        try:
            fd = os.open(cur, open_flags)
            try:
                raw = fcntl.fcntl(fd, fcntl.F_GETPATH, b'\\x00' * 1024)
                got = raw.split(b'\\x00', 1)[0].decode('utf-8', 'surrogateescape')
                if got:
                    return os.path.join(got, *reversed(missing)) if missing else got
            finally:
                os.close(fd)
        except OSError:
            if os.path.islink(cur):
                return p
            parent = os.path.dirname(cur)
            if parent == cur:
                return p
            missing.append(os.path.basename(cur))
            cur = parent

def realp(p):
    rp = os.path.realpath(os.path.abspath(os.path.expanduser(p)))
    if sys.platform == 'darwin' and fcntl is not None and hasattr(fcntl, 'F_GETPATH'):
        return darwin_canon(rp)
    return rp

def has_untrusted_pr_sentinel(target_dir, wt_root):
    cur = target_dir
    while inside_dir(cur, wt_root):
        dot_git = os.path.join(cur, '.git')
        if os.path.islink(dot_git):
            return True
        if os.path.isfile(dot_git):
            raw = read_regular_text(dot_git)
            if raw:
                m = re.search(r'^gitdir:\\s*(.+)$', raw, re.M)
                if m:
                    raw_gdir = m.group(1).strip()
                    joined_gdir = raw_gdir if os.path.isabs(raw_gdir) else os.path.join(cur, raw_gdir)
                    canon_gdir = realp(joined_gdir)
                    if os.path.lexists(os.path.join(joined_gdir, 'vela-untrusted-pr')) or os.path.lexists(os.path.join(canon_gdir, 'vela-untrusted-pr')):
                        return True
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return False

def candidate_set(p):
    out = set()
    if not p:
        return out
    exp = os.path.abspath(os.path.expanduser(p))
    out.add(exp)
    out.add(exp.rstrip('/') or '/')
    rp = realp(exp)
    out.add(rp)
    out.add(rp.rstrip('/') or '/')
    return out

def inside_dir(cand, root):
    r = realp(root).rstrip('/') or '/'
    c = realp(cand).rstrip('/') or '/'
    if c == r:
        return False
    prefix = '/' if r == '/' else r + '/'
    return c.startswith(prefix)

def read_regular_text(file_path):
    if not os.path.isfile(file_path) or os.path.islink(file_path):
        return None
    with open(file_path, 'r', encoding='utf-8') as f:
        return f.read()

def atomic_write_0600(file_path, text):
    if os.path.islink(file_path) or (os.path.lexists(file_path) and not os.path.isfile(file_path)):
        raise RuntimeError('refusing symlink or non-regular target')
    parent = os.path.dirname(file_path)
    os.makedirs(parent, exist_ok=True)
    tmp = os.path.join(parent, f'.{os.path.basename(file_path)}.{os.getpid()}.{os.urandom(6).hex()}.tmp')
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(tmp, flags, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(text)
        os.replace(tmp, file_path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise

def toml_basic(s):
    return json.dumps(s, ensure_ascii=False).replace('\\x7f', '\\\\u007f')

def decode_toml_basic(inner):
    out = []
    i = 0
    n = len(inner)
    simple = {'"': '"', '\\\\': '\\\\', 'b': '\\b', 't': '\\t', 'n': '\\n', 'f': '\\f', 'r': '\\r', 'e': '\\x1b'}
    while i < n:
        ch = inner[i]
        if ch != '\\\\':
            if ch == '"':
                return None
            out.append(ch)
            i += 1
            continue
        if i + 1 >= n:
            return None
        esc = inner[i + 1]
        if esc in simple:
            out.append(simple[esc])
            i += 2
        elif esc in ('x', 'u', 'U'):
            ln = 2 if esc == 'x' else (4 if esc == 'u' else 8)
            hx = inner[i + 2:i + 2 + ln]
            if len(hx) != ln or not re.match(r'^[0-9a-fA-F]+$', hx):
                return None
            cp = int(hx, 16)
            if cp > 0x10FFFF or (0xD800 <= cp <= 0xDFFF):
                return None
            out.append(chr(cp))
            i += 2 + ln
        else:
            return None
    return ''.join(out)

def strip_toml_comment(line):
    in_d = False
    in_s = False
    esc = False
    for i, ch in enumerate(line):
        if in_d:
            if esc:
                esc = False
            elif ch == '\\\\':
                esc = True
            elif ch == '"':
                in_d = False
        elif in_s:
            if ch == '\\x27':
                in_s = False
        elif ch == '"':
            in_d = True
        elif ch == '\\x27':
            in_s = True
        elif ch == '#':
            return line[:i]
    return line

def valid_table_inner(inner):
    if not inner:
        return False
    in_d = False
    in_s = False
    esc = False
    for ch in inner:
        if in_d:
            if esc:
                esc = False
            elif ch == '\\\\':
                esc = True
            elif ch == '"':
                in_d = False
        elif in_s:
            if ch == '\\x27':
                in_s = False
        elif ch == '"':
            in_d = True
        elif ch == '\\x27':
            in_s = True
        elif not re.match(r'[A-Za-z0-9_.\\-\\s]', ch):
            return False
    return not in_d and not in_s

def advance_multiline(line, state):
    cur = state
    in_d = False
    in_s = False
    esc = False
    i = 0
    n = len(line)
    while i < n:
        if cur == '"""':
            if esc:
                esc = False
                i += 1
            elif line[i] == '\\\\':
                esc = True
                i += 1
            elif line[i:i+3] == '"""':
                cur = None
                i += 3
            else:
                i += 1
            continue
        if cur == "\\x27\\x27\\x27":
            if line[i:i+3] == "\\x27\\x27\\x27":
                cur = None
                i += 3
            else:
                i += 1
            continue
        ch = line[i]
        if in_d:
            if esc:
                esc = False
            elif ch == '\\\\':
                esc = True
            elif ch == '"':
                in_d = False
            i += 1
            continue
        if in_s:
            if ch == '\\x27':
                in_s = False
            i += 1
            continue
        if ch == '#':
            break
        if line[i:i+3] == '"""':
            cur = '"""'
            i += 3
        elif line[i:i+3] == "\\x27\\x27\\x27":
            cur = "\\x27\\x27\\x27"
            i += 3
        elif ch == '"':
            in_d = True
            i += 1
        elif ch == '\\x27':
            in_s = True
            i += 1
        else:
            i += 1
    return cur

def parse_toml_sections(content):
    lines = content.replace('\\r\\n', '\\n').split('\\n')
    if lines and lines[-1] == '':
        lines.pop()
    sections = []
    cur = None
    ml_state = None
    has_unparseable_proj = False
    hdr_re = re.compile(r'^\\[\\s*projects\\s*\\.\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|\\x27([^\\x27]*)\\x27)\\s*\\]$')
    any_proj_re = re.compile(r'^\\[\\s*projects\\s*\\.')
    lvl_re = re.compile(r'^trust_level\\s*=\\s*(?:"([^"]*)"|\\x27([^\\x27]*)\\x27)$')
    for i, ln in enumerate(lines):
        if ml_state is not None:
            ml_state = advance_multiline(ln, ml_state)
            if cur is not None and cur['path'] is not None:
                cur['has_other'] = True
            continue
        code = strip_toml_comment(ln).strip()
        is_hdr = False
        hdr_path = None
        if code.startswith('[[') and code.endswith(']]') and valid_table_inner(code[2:-2].strip()):
            is_hdr = True
        elif code.startswith('[') and code.endswith(']') and valid_table_inner(code[1:-1].strip()):
            is_hdr = True
            m = hdr_re.match(code)
            if m:
                if m.group(1) is not None:
                    hdr_path = decode_toml_basic(m.group(1))
                    if hdr_path is None:
                        has_unparseable_proj = True
                else:
                    hdr_path = m.group(2)
            elif any_proj_re.match(code):
                has_unparseable_proj = True
        if is_hdr:
            if cur is not None:
                cur['end'] = i
            cur = {'start': i, 'end': len(lines), 'path': hdr_path, 'level': None, 'level_line': None, 'level_lines': [], 'has_other': False}
            sections.append(cur)
            continue
        ml_state = advance_multiline(ln, None)
        if cur is not None and cur['path'] is not None:
            if not code:
                continue
            lm = lvl_re.match(code)
            if lm:
                cur['level'] = lm.group(1) if lm.group(1) is not None else lm.group(2)
                cur['level_line'] = i
                cur['level_lines'].append(i)
            else:
                cur['has_other'] = True
    return lines, sections, has_unparseable_proj

def emit(obj):
    print(json.dumps(obj, ensure_ascii=False))

op = sys.argv[1]
home = os.path.expanduser('~')

if op == 'revoke':
    wt = realp(sys.argv[2])
    wt_root = os.path.join(home, '.vela', 'herdr-worktrees')
    if not inside_dir(wt, wt_root):
        emit({'revoked': False, 'reason': 'outside_managed_root'})
        sys.exit(0)
    cands = candidate_set(sys.argv[2]) | candidate_set(wt)
    # Claude
    cdir = os.environ.get('CLAUDE_CONFIG_DIR')
    cfile = os.path.join(cdir, '.claude.json') if cdir else os.path.join(home, '.claude.json')
    raw_c = read_regular_text(cfile)
    if raw_c is not None:
        try:
            data = json.loads(raw_c)
            projs = data.get('projects')
            if isinstance(projs, dict):
                removed = False
                for k in list(projs.keys()):
                    if k in cands or (isinstance(k, str) and os.path.isabs(k) and realp(k) in cands):
                        del projs[k]
                        removed = True
                if removed:
                    atomic_write_0600(cfile, json.dumps(data, indent=2, ensure_ascii=False) + '\\n')
        except Exception:
            pass
    # Codex
    chome = os.environ.get('CODEX_HOME') or os.path.join(home, '.codex')
    tfile = os.path.join(chome, 'config.toml')
    raw_t = read_regular_text(tfile)
    if raw_t is not None:
        try:
            lines, sections, _ = parse_toml_sections(raw_t)
            drop = set()
            for sec in sections:
                sp = sec['path']
                if sp is not None and (sp in cands or (os.path.isabs(sp) and realp(sp) in cands)):
                    if sec['has_other']:
                        for idx in sec['level_lines']:
                            drop.add(idx)
                    else:
                        trim_end = sec['end']
                        while trim_end > sec['start'] + 1:
                            t = lines[trim_end - 1].strip()
                            if t == '' or t.startswith('#'):
                                trim_end -= 1
                            else:
                                break
                        for idx in range(sec['start'], trim_end):
                            drop.add(idx)
                        if trim_end < sec['end'] and lines[trim_end].strip() == '' and (trim_end + 1 >= sec['end'] or not lines[trim_end + 1].strip().startswith('#')):
                            drop.add(trim_end)
            if drop:
                kept = [ln for idx, ln in enumerate(lines) if idx not in drop]
                while kept and kept[-1].strip() == '':
                    kept.pop()
                nxt = ('\\n'.join(kept) + '\\n') if kept else ''
                atomic_write_0600(tfile, nxt)
        except Exception:
            pass
    emit({'revoked': True})
    sys.exit(0)

direct = (op == 'prepare-project-worktree')
engine, target_raw = sys.argv[2], sys.argv[3]
parent_raw = '' if direct else sys.argv[4]
abs_raw = os.path.abspath(os.path.expanduser(target_raw))
target = realp(target_raw)
wt_root = os.path.join(home, '.vela', 'herdr-worktrees')
if os.path.islink(target) or (os.path.islink(abs_raw) and not os.path.exists(target)) or not inside_dir(target, wt_root):
    emit({'trusted': False, 'reason': 'outside_managed_root'})
    sys.exit(0)
if has_untrusted_pr_sentinel(target, wt_root):
    emit({'trusted': False, 'reason': 'untrusted_pr_worktree'})
    sys.exit(0)
parent_cands = set() if direct else candidate_set(parent_raw)

if engine == 'claude':
    cdir = os.environ.get('CLAUDE_CONFIG_DIR')
    cfile = os.path.join(cdir, '.claude.json') if cdir else os.path.join(home, '.claude.json')
    raw_c = read_regular_text(cfile)
    if raw_c is None:
        emit({'trusted': False, 'reason': 'config_missing'})
        sys.exit(0)
    data = json.loads(raw_c)
    if not isinstance(data, dict):
        emit({'trusted': False, 'reason': 'config_invalid'})
        sys.exit(0)
    projs = data.get('projects')
    if not isinstance(projs, dict):
        if not direct:
            emit({'trusted': False, 'reason': 'parent_not_trusted'})
            sys.exit(0)
        projs = {}
        data['projects'] = projs
    if not direct:
        parent_ok = any(
            isinstance(v, dict) and v.get('hasTrustDialogAccepted') is True and (k in parent_cands or (isinstance(k, str) and os.path.isabs(k) and realp(k) in parent_cands))
            for k, v in projs.items()
        )
        if not parent_ok:
            emit({'trusted': False, 'reason': 'parent_not_trusted'})
            sys.exit(0)
    cur = projs.get(target)
    if not (isinstance(cur, dict) and cur.get('hasTrustDialogAccepted') is True):
        nxt_entry = dict(cur) if isinstance(cur, dict) else {}
        nxt_entry['hasTrustDialogAccepted'] = True
        projs[target] = nxt_entry
        atomic_write_0600(cfile, json.dumps(data, indent=2, ensure_ascii=False) + '\\n')
    emit({'trusted': True, 'mode': 'config_write', 'target': target})
elif engine == 'codex':
    chome = os.environ.get('CODEX_HOME') or os.path.join(home, '.codex')
    tfile = os.path.join(chome, 'config.toml')
    raw = read_regular_text(tfile)
    if raw is None:
        if not direct:
            emit({'trusted': False, 'reason': 'config_missing'})
            sys.exit(0)
        atomic_write_0600(tfile, f'[projects.{toml_basic(target)}]\\ntrust_level = "trusted"\\n')
        emit({'trusted': True, 'mode': 'config_write', 'target': target})
        sys.exit(0)
    lines, sections, has_unparseable_proj = parse_toml_sections(raw)
    if not direct:
        parent_ok = False
        for sec in sections:
            sp = sec['path']
            if sp is not None and (sp in parent_cands or (os.path.isabs(sp) and realp(sp) in parent_cands)):
                parent_ok = (sec['level'] == 'trusted')
        if not parent_ok:
            emit({'trusted': False, 'reason': 'parent_not_trusted'})
            sys.exit(0)
    matching = [sec for sec in sections if sec['path'] == target]
    if matching:
        last = matching[-1]
        if last['level'] != 'trusted':
            if last['level_line'] is not None:
                lines[last['level_line']] = 'trust_level = "trusted"'
            else:
                lines.insert(last['start'] + 1, 'trust_level = "trusted"')
            atomic_write_0600(tfile, '\\n'.join(lines) + '\\n')
    elif has_unparseable_proj:
        emit({'trusted': False, 'reason': 'config_unparseable_header'})
        sys.exit(0)
    else:
        while lines and lines[-1].strip() == '':
            lines.pop()
        if lines:
            lines.append('')
        lines.append(f'[projects.{toml_basic(target)}]')
        lines.append('trust_level = "trusted"')
        atomic_write_0600(tfile, '\\n'.join(lines) + '\\n')
    emit({'trusted': True, 'mode': 'config_write', 'target': target})
elif engine == 'agy':
    if direct:
        emit({'trusted': True, 'mode': 'cli_flag', 'target': target})
        sys.exit(0)
    sfile = os.path.join(home, '.gemini', 'antigravity-cli', 'settings.json')
    raw_s = read_regular_text(sfile)
    if raw_s is None:
        emit({'trusted': False, 'reason': 'config_missing'})
        sys.exit(0)
    data = json.loads(raw_s)
    ws = data.get('trustedWorkspaces')
    ok = isinstance(ws, list) and any(isinstance(x, str) and x.strip() and (x in parent_cands or realp(x) in parent_cands) for x in ws)
    emit({'trusted': ok, 'mode': 'cli_flag' if ok else 'none', 'target': target})
elif engine == 'pi':
    if direct:
        emit({'trusted': True, 'mode': 'cli_flag', 'target': target})
        sys.exit(0)
    pdir = os.environ.get('PI_CODING_AGENT_DIR') or os.path.join(home, '.pi', 'agent')
    tfile = os.path.join(pdir, 'trust.json')
    raw_p = read_regular_text(tfile)
    if raw_p is None:
        emit({'trusted': False, 'reason': 'config_missing'})
        sys.exit(0)
    data = json.loads(raw_p)
    ok = False
    if isinstance(data, dict):
        norm = {}
        for k, v in data.items():
            if isinstance(k, str) and k.strip() and isinstance(v, bool):
                norm[realp(k)] = v
        cur = realp(parent_raw)
        while True:
            val = norm.get(cur)
            if isinstance(val, bool):
                ok = val
                break
            nxt = os.path.dirname(cur)
            if nxt == cur:
                break
            cur = nxt
    emit({'trusted': ok, 'mode': 'cli_flag' if ok else 'none', 'target': target})
elif engine == 'vela':
    if direct:
        emit({'trusted': True, 'mode': 'cli_flag', 'target': target})
        sys.exit(0)
    vdir = os.environ.get('VELA_AGENT_DIR') or os.environ.get('VELA_DIR') or os.path.join(home, '.vela')
    dbp = os.path.join(vdir, 'vela.db')
    if not os.path.isfile(dbp) or os.path.islink(dbp):
        emit({'trusted': False, 'reason': 'config_missing'})
        sys.exit(0)
    has_wal = os.path.exists(dbp + '-wal') or os.path.exists(dbp + '-shm')
    def read_rows(immutable):
        uri = f'file:{quote(dbp)}?mode=ro' + ('&immutable=1' if immutable else '')
        conn = sqlite3.connect(uri, uri=True)
        try:
            out = {}
            for r in conn.execute('SELECT path, trusted FROM trusted_paths'):
                if isinstance(r[0], str) and r[0].strip():
                    out[realp(r[0])] = (r[1] == 1)
            return out
        finally:
            conn.close()
    try:
        rows = read_rows(not has_wal)
    except sqlite3.OperationalError:
        if not (os.path.exists(dbp + '-wal') or os.path.exists(dbp + '-shm')):
            rows = read_rows(True)
        else:
            raise
    ok = False
    cur = realp(parent_raw)
    while True:
        if cur in rows:
            ok = rows[cur]
            break
        nxt = os.path.dirname(cur)
        if nxt == cur:
            break
        cur = nxt
    emit({'trusted': ok, 'mode': 'cli_flag' if ok else 'none', 'target': target})
else:
    emit({'trusted': False, 'reason': 'unsupported_engine'})
`.trim()

const remoteTrustQueues = new Map<string, Promise<void>>()

function withRemoteTrustLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return withAsyncKeyLock(remoteTrustQueues, key, fn)
}

function buildRemoteArgv(args: readonly string[]): string[] {
  return ['python3', '-c', REMOTE_TRUST_PYTHON, ...args]
}

export async function prepareRemoteManagedDirectoryTrust(
  ctx: WorktreeExecContext,
  input: PrepareManagedTrustInput & { machine: string },
): Promise<PrepareManagedTrustResult> {
  if (
    input.policy.kind !== 'inherit' &&
    input.policy.kind !== 'vela_project_worktree'
  ) {
    return {
      trusted: false,
      mode: 'none',
      extraArgv: [],
      reason: 'remote_project_dir_unsupported',
    }
  }
  const remoteArgs =
    input.policy.kind === 'vela_project_worktree'
      ? ['prepare-project-worktree', input.engine, input.targetPath]
      : ['prepare', input.engine, input.targetPath, input.policy.parentRepoPath]
  const runExec = () =>
    execWorktreeCommand(ctx, {
      machine: input.machine,
      cwd: '',
      argv: buildRemoteArgv(remoteArgs),
      timeoutMs: REMOTE_TRUST_TIMEOUT_MS,
    })
  const driver = requireEngineCapabilityDriver(input.engine)
  const res = driver.trust.needsRemoteWriteLock
    ? await withRemoteTrustLock(input.machine, runExec)
    : await runExec()
  if (res.timedOut || res.code !== 0) {
    const detail = res.stderr.trim() || `exit code ${res.code ?? 1}`
    return {
      trusted: false,
      mode: 'none',
      extraArgv: [],
      reason: res.timedOut ? 'remote_timeout' : 'remote_probe_failed',
      error: detail,
    }
  }
  let parsed: {
    trusted?: unknown
    mode?: unknown
    target?: unknown
    reason?: unknown
  }
  try {
    parsed = JSON.parse(res.stdout.trim()) as typeof parsed
  } catch {
    return {
      trusted: false,
      mode: 'none',
      extraArgv: [],
      reason: 'remote_invalid_json',
    }
  }
  if (parsed.trusted !== true) {
    return {
      trusted: false,
      mode: 'none',
      extraArgv: [],
      reason:
        typeof parsed.reason === 'string'
          ? parsed.reason
          : 'parent_not_trusted',
    }
  }
  const canonicalTarget =
    typeof parsed.target === 'string' && parsed.target.trim()
      ? parsed.target.trim()
      : input.targetPath
  return {
    trusted: true,
    mode: driver.trust.mode,
    extraArgv: driver.trust.buildCliTrustFlags(canonicalTarget),
  }
}

export async function revokeRemoteManagedWorktreeTrust(
  ctx: WorktreeExecContext,
  machine: string,
  worktreePath: string,
): Promise<void> {
  await withRemoteTrustLock(machine, () =>
    execWorktreeCommand(ctx, {
      machine,
      cwd: '',
      argv: buildRemoteArgv(['revoke', worktreePath]),
      timeoutMs: REMOTE_TRUST_TIMEOUT_MS,
    }),
  )
}
