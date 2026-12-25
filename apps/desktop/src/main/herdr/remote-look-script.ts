/**
 * Pure 1-RTT POSIX-sh `LookScript` builder for remote SSH `herdr-core` machines.
 *
 * Strictly preserves Vela's `2A` binding discipline:
 * - Zero shell interpolation of dynamic values (validated PIDs/IDs are passed only
 *   as positional parameters `$1`..`$4` to `/bin/sh -c`).
 * - Bounded file/FD/task caps and versioned start/end sentinels (`V\t1`..`END\t1`).
 */

import { MAX_FD_ENTRIES, MAX_LSOF_BYTES } from './lsof.ts'
import { isValidPid, isValidSessionId } from './parsers/normalize.ts'
import {
  type NormalizedRemoteLookRequest,
  REMOTE_LOOK_VERSION,
} from './remote-look-parse.ts'

export const REMOTE_LOOK_TIMEOUT_SEC = 5

const MAX_PID = 0x7fffffff
const MAX_REQUESTED_PIDS = 64
const MAX_REQUESTED_IDS = 64
const MAX_CLAUDE_SESSIONS = 128
const MAX_CLAUDE_META_BYTES = 65_536
const MAX_CODEX_CHILDREN = 16
const MAX_CODEX_TASKS = 256
const MAX_CODEX_LOCKS = 128
const MAX_INDEX_FILES = 512

export type RemoteLookRequest = {
  claudePids?: readonly number[]
  codexPids?: readonly number[]
  agyPids?: readonly number[]
  piSessionIds?: readonly string[]
}

/** Strict POSIX single-quote shell escaping; rejects NUL bytes loudly. */
export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new TypeError('Shell argument cannot contain NUL byte')
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}

function normalizePidList(pids?: readonly number[]): number[] {
  if (!pids?.length) return []
  const out: number[] = []
  const seen = new Set<number>()
  for (const pid of pids) {
    if (!isValidPid(pid) || pid > MAX_PID || seen.has(pid)) continue
    seen.add(pid)
    out.push(pid)
    if (out.length >= MAX_REQUESTED_PIDS) break
  }
  out.sort((a, b) => a - b)
  return out
}

function normalizeSessionIdList(ids?: readonly string[]): string[] {
  if (!ids?.length) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    const trimmed = raw.trim()
    if (!trimmed || !isValidSessionId(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_REQUESTED_IDS) break
  }
  out.sort()
  return out
}

export function normalizeRemoteLookRequest(
  req: RemoteLookRequest = {},
): NormalizedRemoteLookRequest {
  return {
    claudePids: normalizePidList(req.claudePids),
    codexPids: normalizePidList(req.codexPids),
    agyPids: normalizePidList(req.agyPids),
    piSessionIds: normalizeSessionIdList(req.piSessionIds),
  }
}

const PY_CODEX_DAEMON_AND_LOCKS = `
import json, os, stat, sys
home = os.path.realpath(os.path.expanduser("~"))
if not os.path.isabs(home):
    print("CX_DAEMON\\terror")
    print("CX_LM_ERR\\t1")
    sys.exit(0)
root = os.path.join(home, ".codex")
if os.path.lexists(root):
    croot = os.path.realpath(root)
    if not croot.startswith(home + "/"):
        print("CX_DAEMON\\terror")
        print("CX_LM_ERR\\t1")
        sys.exit(0)
else:
    croot = None

def read_daemon():
    if not croot:
        print("CX_DAEMON\\tnone")
        return
    ddir = os.path.join(root, "app-server-daemon")
    for name in ("app-server.pid", "daemon.pid"):
        p = os.path.join(ddir, name)
        if not os.path.lexists(p):
            continue
        try:
            st = os.lstat(p)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or os.path.realpath(p) != p:
                print("CX_DAEMON\\terror")
                return
            if not (0 < st.st_size <= 4096):
                print("CX_DAEMON\\terror")
                return
            with os.fdopen(os.open(p, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | os.O_NONBLOCK), "rb") as f:
                raw = f.read(4097).decode("utf-8", "replace")
            if len(raw.encode("utf-8")) > 4096:
                print("CX_DAEMON\\terror")
                return
            rec = json.loads(raw)
            pid = rec.get("pid") if isinstance(rec, dict) else None
            if isinstance(pid, int) and not isinstance(pid, bool) and 0 < pid <= 2147483647:
                print(f"CX_DAEMON\\tpid\\t{pid}")
                return
            print("CX_DAEMON\\terror")
            return
        except Exception:
            print("CX_DAEMON\\terror")
            return
    print("CX_DAEMON\\tnone")

def read_locks():
    ldir = os.path.join(root, "thread-writer-locks")
    if not croot or not os.path.isdir(ldir):
        print("CX_LM_OK\\t1")
        return
    try:
        if os.path.islink(ldir):
            print("CX_LM_ERR\\t1")
            return
        allowed = os.path.realpath(ldir)
        if not allowed.startswith(croot + "/"):
            print("CX_LM_ERR\\t1")
            return
        names = [n for n in os.listdir(ldir) if n.endswith(".lock")]
        if len(names) > ${MAX_CODEX_LOCKS}:
            print("CX_LM_ERR\\t1")
            return
        rows = []
        for n in names:
            raw_p = os.path.join(os.path.expanduser("~"), ".codex", "thread-writer-locks", n)
            st = os.lstat(raw_p)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                print("CX_LM_ERR\\t1")
                return
            real = os.path.realpath(raw_p)
            if os.path.dirname(real) != allowed or os.path.basename(real) != n:
                print("CX_LM_ERR\\t1")
                return
            ms = max(st.st_mtime_ns, st.st_ctime_ns) / 1e6
            rows.append(f"CX_LM\\t{ms:.3f}\\t{raw_p}")
            if real != raw_p:
                rows.append(f"CX_LM\\t{ms:.3f}\\t{real}")
        for r in rows:
            print(r)
        print("CX_LM_OK\\t1")
    except Exception:
        print("CX_LM_ERR\\t1")

read_daemon()
read_locks()
`.trim()

const PY_AGY_LINUX_BATCH = `
import errno, os, re, stat, sys
home = os.path.expanduser("~")
if not os.path.isabs(home):
    for a in sys.argv[1:]:
        print(f"AGY_ERR\\t{a}")
    sys.exit(0)
allowed = os.path.realpath(os.path.join(home, ".gemini", "antigravity-cli", "presence"))
allowed_db = os.path.realpath(os.path.join(home, ".gemini", "antigravity-cli", "conversations"))
lock_re = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.lock$", re.I)
db_re = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.db(?:-wal|-shm)?$", re.I)
def is_p(p): return os.path.basename(os.path.dirname(p)) == "presence" and bool(lock_re.match(os.path.basename(p)))
def is_db(p): return os.path.basename(os.path.dirname(p)) == "conversations" and bool(db_re.match(os.path.basename(p)))

def probe(pid):
    try:
        entries = os.listdir(f"/proc/{pid}/fd")
    except OSError:
        print(f"AGY_ERR\\t{pid}")
        return
    if len(entries) > ${MAX_FD_ENTRIES}:
        print(f"AGY_ERR\\t{pid}")
        return
    out = []
    dbs = []
    db_bad = False
    for fd in entries:
        fp = f"/proc/{pid}/fd/{fd}"
        try:
            tgt = os.readlink(fp)
        except OSError as e:
            if e.errno == errno.ENOENT:
                continue
            print(f"AGY_ERR\\t{pid}")
            return
        if tgt.endswith(" (deleted)"):
            dp = tgt[:-10]
            if is_p(dp):
                print(f"AGY_ERR\\t{pid}")
                return
            if is_db(dp) and os.path.dirname(dp) == allowed_db:
                db_bad = True
            continue
        if not is_p(tgt):
            if is_db(tgt):
                if os.path.islink(tgt):
                    if os.path.dirname(os.path.abspath(tgt)) == allowed_db:
                        db_bad = True
                    continue
                try:
                    hs, fs = os.stat(fp), os.lstat(tgt)
                    real = os.path.realpath(tgt)
                    base = os.path.basename(real)
                    if os.path.dirname(real) == allowed_db:
                        if stat.S_ISREG(fs.st_mode) and fs.st_nlink == 1 and fs.st_dev == hs.st_dev and fs.st_ino == hs.st_ino and db_re.match(base):
                            dbs.append(f".gemini/antigravity-cli/conversations/{base}")
                        else:
                            db_bad = True
                except OSError:
                    if os.path.dirname(os.path.abspath(tgt)) == allowed_db:
                        db_bad = True
            continue
        try:
            hs, fs = os.stat(fp), os.stat(tgt)
            if not stat.S_ISREG(fs.st_mode) or fs.st_nlink != 1 or fs.st_dev != hs.st_dev or fs.st_ino != hs.st_ino:
                print(f"AGY_ERR\\t{pid}")
                return
            info = open(f"/proc/{pid}/fdinfo/{fd}").read()
            pat = re.compile(rf"^lock:\\s+\\d+:\\s+(?:FLOCK|POSIX)\\s+ADVISORY\\s+WRITE\\s+{pid}\\s+[0-9a-fA-F]+:[0-9a-fA-F]+:{fs.st_ino}\\s+0\\s+EOF\\s*$", re.M)
            if not pat.search(info) or os.readlink(fp) != tgt or os.path.islink(tgt):
                print(f"AGY_ERR\\t{pid}")
                return
            real = os.path.realpath(tgt)
            if os.path.dirname(real) != allowed:
                print(f"AGY_ERR\\t{pid}")
                return
            out.append(f".gemini/antigravity-cli/presence/{os.path.basename(real)}")
        except OSError:
            print(f"AGY_ERR\\t{pid}")
            return
    if out:
        for p in out:
            print(f"AGY_LOCK\\t{pid}\\t{p}")
    elif db_bad:
        print(f"AGY_ERR\\t{pid}")
    elif dbs:
        for d in dbs:
            print(f"AGY_DB\\t{pid}\\t{d}")
    else:
        print(f"AGY_NONE\\t{pid}")

for a in sys.argv[1:]:
    if a.isdigit():
        probe(int(a))
`.trim()

const PY_AGY_DARWIN_BATCH = `
import errno, os, re, stat, subprocess, sys
home = os.path.expanduser("~")
if not os.path.isabs(home):
    for a in sys.argv[1:]:
        print(f"AGY_ERR\\t{a}")
    sys.exit(0)
allowed_p = os.path.realpath(os.path.join(home, ".gemini", "antigravity-cli", "presence"))
allowed_db = os.path.realpath(os.path.join(home, ".gemini", "antigravity-cli", "conversations"))
lock_re = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.lock$", re.I)
db_re = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.db(?:-wal|-shm)?$", re.I)
def is_p(p): return os.path.basename(os.path.dirname(p)) == "presence" and bool(lock_re.match(os.path.basename(p)))
def is_db(p): return os.path.basename(os.path.dirname(p)) == "conversations" and bool(db_re.match(os.path.basename(p)))

def parse_lsof(text):
    if not text or len(text) > ${MAX_LSOF_BYTES} or not text.endswith("\\n"):
        return None
    recs = []
    pid = None
    cur = None
    def flush():
        nonlocal cur
        if cur is None:
            return True
        if cur["fd"].isdigit() and "n" not in cur:
            return False
        recs.append(cur)
        cur = None
        return len(recs) <= ${MAX_FD_ENTRIES} * 16
    for line in text[:-1].split("\\n"):
        if not line:
            continue
        t, v = line[0], line[1:]
        if t == "p":
            if not flush() or not v.isdigit():
                return None
            pid = int(v)
        elif t == "f":
            if pid is None or not flush():
                return None
            cur = {"pid": pid, "fd": v}
        elif cur is not None and t in ("D", "i", "n"):
            cur[t] = v
    return recs if flush() else None

def check_darwin_lock(p, dev_s, ino_s):
    try:
        ls = os.lstat(p)
        if stat.S_ISLNK(ls.st_mode) or not stat.S_ISREG(ls.st_mode) or ls.st_nlink != 1:
            return None
        if ls.st_dev != int(dev_s, 0) or ls.st_ino != int(ino_s, 10):
            return None
        try:
            fd = os.open(p, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | os.O_NONBLOCK | 0x10)
            os.close(fd)
            return None
        except OSError as e:
            if e.errno != errno.EAGAIN:
                return None
        real = os.path.realpath(p)
        if os.path.dirname(real) != allowed_p:
            return None
        return f".gemini/antigravity-cli/presence/{os.path.basename(real)}"
    except Exception:
        return None

pids = [a for a in sys.argv[1:] if a.isdigit()]
if not pids:
    sys.exit(0)
try:
    res = subprocess.run(["/usr/sbin/lsof", "-nPwX", "-FpfDin", "-a", "-p", ",".join(pids), "-d", "0-9999"], capture_output=True, text=True, timeout=3)
except Exception:
    for a in pids:
        print(f"AGY_ERR\\t{a}")
    sys.exit(0)
if res.returncode not in (0, 1):
    for a in pids:
        print(f"AGY_ERR\\t{a}")
    sys.exit(0)
all_recs = parse_lsof(res.stdout) if res.stdout else []
if all_recs is None:
    for a in pids:
        print(f"AGY_ERR\\t{a}")
    sys.exit(0)
by_pid = {}
for r in all_recs:
    by_pid.setdefault(r["pid"], []).append(r)

for a in pids:
    pid = int(a)
    recs = by_pid.get(pid)
    if not recs or len(recs) > ${MAX_FD_ENTRIES}:
        print(f"AGY_ERR\\t{pid}")
        continue
    locks = [r for r in recs if r["fd"].isdigit() and "n" in r and is_p(r["n"])]
    if locks:
        verified = []
        ok = True
        for r in locks:
            name, dev_s, ino_s = r.get("n"), r.get("D"), r.get("i")
            if not name or not dev_s or not ino_s:
                ok = False
                break
            c1 = check_darwin_lock(name, dev_s, ino_s)
            if not c1:
                ok = False
                break
            try:
                ow = subprocess.run(["/usr/sbin/lsof", "-nPwX", "-FpfDin", "--", name], capture_output=True, text=True, timeout=3)
            except Exception:
                ok = False
                break
            owners = parse_lsof(ow.stdout) if ow.returncode == 0 else None
            if not owners or len(owners) != 1 or owners[0] != r:
                ok = False
                break
            c2 = check_darwin_lock(name, dev_s, ino_s)
            if not c2 or c2 != c1:
                ok = False
                break
            verified.append(c2)
        if ok and verified:
            for v in verified:
                print(f"AGY_LOCK\\t{pid}\\t{v}")
        else:
            print(f"AGY_ERR\\t{pid}")
        continue
    db_paths = sorted({r["n"] for r in recs if r["fd"].isdigit() and "n" in r and is_db(r["n"])})
    if len(db_paths) > 128:
        print(f"AGY_ERR\\t{pid}")
        continue
    dbs = []
    ok = True
    for p in db_paths:
        if not os.path.isabs(p):
            continue
        parent_real = os.path.realpath(os.path.dirname(p))
        try:
            ls = os.lstat(p)
            if stat.S_ISLNK(ls.st_mode):
                if parent_real == allowed_db:
                    ok = False
                    break
                continue
            real = os.path.realpath(p)
            base = os.path.basename(real)
            if os.path.dirname(real) != allowed_db:
                continue
            if not stat.S_ISREG(ls.st_mode) or ls.st_nlink != 1 or not db_re.match(base):
                ok = False
                break
            dbs.append(f".gemini/antigravity-cli/conversations/{base}")
        except OSError:
            if parent_real == allowed_db:
                ok = False
                break
    if not ok:
        print(f"AGY_ERR\\t{pid}")
    elif dbs:
        for d in dbs:
            print(f"AGY_DB\\t{pid}\\t{d}")
    else:
        print(f"AGY_NONE\\t{pid}")
`.trim()

const REMOTE_LOOK_SH_SCRIPT = [
  'export LC_ALL=C',
  `printf 'V\\t${REMOTE_LOOK_VERSION}\\n'`,
  'os=$(uname -s 2>/dev/null || true)',
  'printf \'OS\\t%s\\n\' "$os"',
  'printf \'HOME\\t%s\\n\' "$HOME"',
  'printf \'NOW\\t%s\\n\' "$(date +%s 2>/dev/null || true)"',
  'claude_pids="$1"',
  'codex_pids="$2"',
  'agy_pids="$3"',
  'pi_ids="$4"',
  "nl='\n'",
  'has_py=0',
  'command -v python3 >/dev/null 2>&1 && has_py=1',
  'cdir="$HOME/.claude/sessions"',
  'if [ ! -L "$HOME/.claude" ] && [ -d "$cdir" ] && [ ! -L "$cdir" ]; then',
  '  ccnt=0',
  '  ccomp=1',
  '  for p in $claude_pids; do',
  '    f="$cdir/$p.json"',
  '    if [ -f "$f" ] && [ ! -L "$f" ]; then',
  '      sz=$(wc -c < "$f" 2>/dev/null | tr -d " ")',
  '      case "$sz" in ""|*[!0-9]*) continue ;; esac',
  `      if [ "$sz" -le ${MAX_CLAUDE_META_BYTES} ]; then`,
  '        printf \'C\\t%s\\t%s\\n\' "$p" "$(tr "\\r\\n" "  " < "$f" 2>/dev/null)"',
  '        ccnt=$((ccnt + 1))',
  '      fi',
  '    fi',
  '  done',
  '  for f in "$cdir"/[0-9]*.json; do',
  '    [ -f "$f" ] && [ ! -L "$f" ] || continue',
  `    if [ "$ccnt" -ge ${MAX_CLAUDE_SESSIONS} ]; then ccomp=0; break; fi`,
  `    base=\${f##*/}`,
  `    p=\${base%.json}`,
  '    case "$p" in ""|*[!0-9]*) continue ;; esac',
  '    case " $claude_pids " in *" $p "*) continue ;; esac',
  '    sz=$(wc -c < "$f" 2>/dev/null | tr -d " ")',
  '    case "$sz" in ""|*[!0-9]*) continue ;; esac',
  `    if [ "$sz" -le ${MAX_CLAUDE_META_BYTES} ]; then`,
  '      printf \'C\\t%s\\t%s\\n\' "$p" "$(tr "\\r\\n" "  " < "$f" 2>/dev/null)"',
  '      ccnt=$((ccnt + 1))',
  '    fi',
  '  done',
  '  printf \'CL_SESS_COMPLETE\\t%s\\n\' "$ccomp"',
  'elif [ ! -e "$cdir" ] && [ ! -L "$cdir" ]; then',
  "  printf 'CL_SESS_COMPLETE\\t1\\n'",
  'fi',
  'if [ -n "$codex_pids" ]; then',
  '  daemon_pid=""',
  '  if [ "$has_py" -eq 1 ]; then',
  `    py_cx=$(python3 -I -c ${shellQuote(PY_CODEX_DAEMON_AND_LOCKS)} 2>/dev/null || true)`,
  '    if [ -n "$py_cx" ]; then',
  '      printf \'%s\\n\' "$py_cx"',
  "      daemon_pid=$(printf '%s\\n' \"$py_cx\" | sed -n 's/^CX_DAEMON\tpid\t\\([0-9][0-9]*\\)$/\\1/p' | head -n 1)",
  '    else',
  "      printf 'CX_DAEMON\\tunknown\\nCX_LM_ERR\\t1\\n'",
  '    fi',
  '  else',
  "    printf 'CX_DAEMON\\tunknown\\nCX_LM_UNAVAILABLE\\t1\\n'",
  '  fi',
  '  if [ -d /proc/$$/fd ]; then',
  "    printf 'CX_MODE\\tproc\\n'",
  '    all_cx=""',
  '    for p in $codex_pids; do',
  '      if [ -d "/proc/$p/fd" ] && [ -r "/proc/$p/fd" ]; then',
  '        printf \'CX_ALIVE\\t%s\\n\' "$p"',
  '        case " $all_cx " in *" $p "*) ;; *) all_cx="$all_cx $p" ;; esac',
  '        tcnt=0; tover=0; ch=""; chcnt=0',
  '        for tf in /proc/"$p"/task/*/children; do',
  '          [ -r "$tf" ] || continue',
  '          tcnt=$((tcnt + 1))',
  `          if [ "$tcnt" -gt ${MAX_CODEX_TASKS} ]; then tover=1; break; fi`,
  '          for c in $(cat "$tf" 2>/dev/null); do',
  '            case "$c" in ""|*[!0-9]*) continue ;; esac',
  '            [ "$c" != "$p" ] || continue',
  '            case " $ch " in *" $c "*) continue ;; esac',
  `            if [ "$chcnt" -lt ${MAX_CODEX_CHILDREN} ]; then ch="$ch $c"; chcnt=$((chcnt + 1)); fi`,
  '          done',
  '        done',
  '        if [ "$tover" -eq 1 ]; then',
  '          printf \'CX_CH_OVERFLOW\\t%s\\n\' "$p"',
  '        else',
  `          printf 'CX_CH\\t%s\\t%s\\n' "$p" "\${ch# }"`,
  '          for c in $ch; do case " $all_cx " in *" $c "*) ;; *) all_cx="$all_cx $c" ;; esac; done',
  '        fi',
  '      else',
  '        printf \'CX_GONE\\t%s\\n\' "$p"',
  '      fi',
  '    done',
  '    if [ -n "$daemon_pid" ]; then case " $all_cx " in *" $daemon_pid "*) ;; *) all_cx="$all_cx $daemon_pid" ;; esac; fi',
  '    for q in $all_cx; do',
  '      [ -d "/proc/$q/fd" ] && [ -r "/proc/$q/fd" ] || continue',
  '      fcnt=0',
  '      for d in "/proc/$q/fd"/*; do',
  '        [ -L "$d" ] || continue',
  `        n=\${d##*/}`,
  '        case "$n" in ""|*[!0-9]*) continue ;; esac',
  '        fcnt=$((fcnt + 1))',
  `        if [ "$fcnt" -gt ${MAX_FD_ENTRIES} ]; then printf 'CX_FD_OVERFLOW\\t%s\\n' "$q"; break; fi`,
  '        t=$(readlink "$d" 2>/dev/null) || continue',
  '        case "$t" in *"$nl"*) continue ;; *"/.codex/"*) ;; *) continue ;; esac',
  '        fl=""',
  '        if [ -r "/proc/$q/fdinfo/$n" ]; then',
  '          { while read -r k v _; do if [ "$k" = "flags:" ]; then fl=$v; break; fi; done < "/proc/$q/fdinfo/$n"; } 2>/dev/null',
  '        fi',
  '        printf \'CX_FD\\t%s\\t%s\\t%s\\n\' "$q" "$fl" "$t"',
  '      done',
  '    done',
  '  elif [ "$os" = "Darwin" ]; then',
  "    printf 'CX_MODE\\tlsof\\n'",
  '    all_cx=""',
  '    for p in $codex_pids; do',
  '      case " $all_cx " in *" $p "*) ;; *) all_cx="$all_cx $p" ;; esac',
  '      ch=""; chcnt=0',
  '      for c in $(pgrep -P "$p" 2>/dev/null || true); do',
  '        case "$c" in ""|*[!0-9]*) continue ;; esac',
  '        [ "$c" != "$p" ] || continue',
  '        case " $ch " in *" $c "*) continue ;; esac',
  `        if [ "$chcnt" -lt ${MAX_CODEX_CHILDREN} ]; then ch="$ch $c"; chcnt=$((chcnt + 1)); fi`,
  '      done',
  `      printf 'CX_CH\\t%s\\t%s\\n' "$p" "\${ch# }"`,
  '      for c in $ch; do case " $all_cx " in *" $c "*) ;; *) all_cx="$all_cx $c" ;; esac; done',
  '    done',
  '    if [ -n "$daemon_pid" ]; then case " $all_cx " in *" $daemon_pid "*) ;; *) all_cx="$all_cx $daemon_pid" ;; esac; fi',
  '    lsof_bin=/usr/sbin/lsof',
  '    [ -x "$lsof_bin" ] || lsof_bin=$(command -v lsof 2>/dev/null || true)',
  '    csv=""',
  `    for q in $all_cx; do csv="\${csv:+$csv,}$q"; done`,
  '    if [ -n "$lsof_bin" ] && [ -n "$csv" ]; then',
  '      lsof_out=$("$lsof_bin" -nPbw -a -p "$csv" -d 0-9999 -Ffan 2>/dev/null)',
  '      lsof_rc=$?',
  '      if [ "$lsof_rc" -eq 0 ] || [ "$lsof_rc" -eq 1 ]; then',
  "        printf 'CX_LSOF_OK\\t1\\n'",
  '        if [ -n "$lsof_out" ]; then',
  '          printf \'%s\\n\' "$lsof_out" | while IFS= read -r l; do [ -n "$l" ] && printf \'CX_LSOF\\t%s\\n\' "$l"; done',
  '        fi',
  "      else printf 'CX_LSOF_OK\\t0\\n'; fi",
  "    else printf 'CX_LSOF_OK\\t0\\n'; fi",
  '  fi',
  'fi',
  'if [ -n "$agy_pids" ] && [ "$has_py" -eq 1 ]; then',
  '  if [ -d /proc/$$/fd ]; then',
  `    python3 -I -c ${shellQuote(PY_AGY_LINUX_BATCH)} $agy_pids 2>/dev/null || true`,
  '  elif [ "$os" = "Darwin" ] && [ -x /usr/sbin/lsof ]; then',
  `    python3 -I -c ${shellQuote(PY_AGY_DARWIN_BATCH)} $agy_pids 2>/dev/null || true`,
  '  fi',
  'fi',
  'pdir="$HOME/.pi/agent/sessions"',
  'if [ ! -L "$HOME/.pi" ] && [ ! -L "$HOME/.pi/agent" ] && [ -d "$pdir" ] && [ ! -L "$pdir" ]; then',
  '  pcnt=0; pcomp=1',
  '  for sid in $pi_ids; do',
  '    for d in "$pdir"/*; do',
  '      [ -d "$d" ] && [ ! -L "$d" ] || continue',
  `      sub=\${d##*/}`,
  '      for f in "$d"/*_"$sid".jsonl; do',
  '        [ -f "$f" ] && [ ! -L "$f" ] || continue',
  `        printf 'PI_FILE\\t.pi/agent/sessions/%s/%s\\n' "$sub" "\${f##*/}"`,
  '      done',
  '    done',
  '  done',
  '  for d in "$pdir"/*; do',
  '    [ -d "$d" ] && [ ! -L "$d" ] || continue',
  `    sub=\${d##*/}`,
  '    for f in "$d"/*.jsonl; do',
  '      [ -f "$f" ] && [ ! -L "$f" ] || continue',
  `      if [ "$pcnt" -ge ${MAX_INDEX_FILES} ]; then pcomp=0; break 2; fi`,
  `      printf 'PI_FILE\\t.pi/agent/sessions/%s/%s\\n' "$sub" "\${f##*/}"`,
  '      pcnt=$((pcnt + 1))',
  '    done',
  '  done',
  '  printf \'PI_COMPLETE\\t%s\\n\' "$pcomp"',
  'elif [ ! -e "$pdir" ] && [ ! -L "$pdir" ]; then',
  "  printf 'PI_COMPLETE\\t1\\n'",
  'fi',
  'cldir="$HOME/.claude/projects"',
  'if [ ! -L "$HOME/.claude" ] && [ -d "$cldir" ] && [ ! -L "$cldir" ]; then',
  '  clcnt=0; clcomp=1',
  '  for d in "$cldir"/*; do',
  '    [ -d "$d" ] && [ ! -L "$d" ] || continue',
  `    sub=\${d##*/}`,
  '    for f in "$d"/*.jsonl; do',
  '      [ -f "$f" ] && [ ! -L "$f" ] || continue',
  `      if [ "$clcnt" -ge ${MAX_INDEX_FILES} ]; then clcomp=0; break 2; fi`,
  `      printf 'CL_FILE\\t.claude/projects/%s/%s\\n' "$sub" "\${f##*/}"`,
  '      clcnt=$((clcnt + 1))',
  '    done',
  '  done',
  '  printf \'CL_COMPLETE\\t%s\\n\' "$clcomp"',
  'elif [ ! -e "$cldir" ] && [ ! -L "$cldir" ]; then',
  "  printf 'CL_COMPLETE\\t1\\n'",
  'fi',
  'cxdir="$HOME/.codex/sessions"',
  'if [ ! -L "$HOME/.codex" ] && [ -d "$cxdir" ] && [ ! -L "$cxdir" ]; then',
  `  cx_list=$(cd "$HOME" 2>/dev/null && find .codex/sessions -maxdepth 4 -type f -name "rollout-*.jsonl" 2>/dev/null | head -n ${MAX_INDEX_FILES + 1} || true)`,
  '  if [ -n "$cx_list" ]; then',
  '    printf \'%s\\n\' "$cx_list" | {',
  '      cxcnt=0; cxcomp=1',
  '      while IFS= read -r rel; do',
  '        [ -n "$rel" ] || continue',
  `        if [ "$cxcnt" -ge ${MAX_INDEX_FILES} ]; then cxcomp=0; break; fi`,
  '        [ ! -L "$HOME/$rel" ] || continue',
  '        printf \'CX_FILE\\t%s\\n\' "$rel"',
  '        cxcnt=$((cxcnt + 1))',
  '      done',
  '      printf \'CX_COMPLETE\\t%s\\n\' "$cxcomp"',
  '    }',
  "  else printf 'CX_COMPLETE\\t1\\n'; fi",
  'elif [ ! -e "$cxdir" ] && [ ! -L "$cxdir" ]; then',
  "  printf 'CX_COMPLETE\\t1\\n'",
  'fi',
  `printf 'END\\t${REMOTE_LOOK_VERSION}\\n'`,
].join('\n')

/** Builds the `/bin/sh -c` argv for a single 1-RTT remote `LookScript` batch discovery call. */
export function buildRemoteLookCommand(req: RemoteLookRequest = {}): {
  argv: string[]
  requested: NormalizedRemoteLookRequest
} {
  const requested = normalizeRemoteLookRequest(req)
  return {
    argv: [
      '/bin/sh',
      '-c',
      REMOTE_LOOK_SH_SCRIPT,
      '_',
      requested.claudePids.join(' '),
      requested.codexPids.join(' '),
      requested.agyPids.join(' '),
      requested.piSessionIds.join(' '),
    ],
    requested,
  }
}
