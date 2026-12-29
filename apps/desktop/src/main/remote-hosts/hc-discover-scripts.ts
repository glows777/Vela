/**
 * Read-only 1-RTT Python 3 and Node probe scripts executed via shell-free
 * `hc exec --on <machine> --timeout 10` to safely inspect remote
 * `~/.vela/mobile-bridge.json` and local Tailscale endpoints.
 */

/**
 * Verifies `~/.vela/mobile-bridge.json` is a regular, non-symlink, non-hardlink
 * (`nlink === 1`), owner-matched, `0600` file via `lstat` + `O_NOFOLLOW` + `fstat`
 * + `realpath` containment, then collects Tailscale Serve JSON and Tailnet IPv4
 * using `subprocess.run(..., shell=False)`.
 */
export const REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT = `
import json, os, platform, socket, stat, subprocess, sys

def emit(obj):
  print(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))
  sys.exit(0)

def run_tailscale(args):
  bins = ["tailscale"]
  if platform.system() == "Darwin":
    for p in ("/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"):
      if os.path.exists(p):
        bins.append(p)
  else:
    for p in ("/usr/bin/tailscale", "/usr/local/bin/tailscale"):
      if os.path.exists(p):
        bins.append(p)
  for b in bins:
    try:
      proc = subprocess.run([b] + args, capture_output=True, text=True, timeout=3, shell=False)
      if proc.returncode == 0:
        return proc.stdout
    except FileNotFoundError:
      continue
    except Exception:
      return None
  return None

home = os.path.realpath(os.path.expanduser("~"))
vela_dir = os.path.join(home, ".vela")
try:
  dir_st = os.lstat(vela_dir)
except FileNotFoundError:
  emit({"ok": False, "status": "not_configured", "reason": "missing_config"})
except OSError as e:
  emit({"ok": False, "status": "io_error", "reason": str(e)})
if stat.S_ISLNK(dir_st.st_mode) or not stat.S_ISDIR(dir_st.st_mode):
  emit({"ok": False, "status": "security_error", "reason": "vela_dir_unsafe"})

cfg_path = os.path.join(vela_dir, "mobile-bridge.json")
try:
  lst = os.lstat(cfg_path)
except FileNotFoundError:
  emit({"ok": False, "status": "not_configured", "reason": "missing_config"})
except OSError as e:
  emit({"ok": False, "status": "io_error", "reason": str(e)})

if stat.S_ISLNK(lst.st_mode):
  emit({"ok": False, "status": "security_error", "reason": "symlink_rejected"})
if not stat.S_ISREG(lst.st_mode):
  emit({"ok": False, "status": "security_error", "reason": "non_regular_file"})
if lst.st_nlink != 1:
  emit({"ok": False, "status": "security_error", "reason": "hardlink_rejected"})

flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
  fd = os.open(cfg_path, flags)
except OSError as e:
  emit({"ok": False, "status": "security_error", "reason": "open_failed", "detail": str(e)})

try:
  fst = os.fstat(fd)
  if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1 or fst.st_dev != lst.st_dev or fst.st_ino != lst.st_ino:
    emit({"ok": False, "status": "security_error", "reason": "stat_mismatch"})
  if hasattr(os, "getuid") and fst.st_uid != os.getuid():
    emit({"ok": False, "status": "security_error", "reason": "owner_mismatch"})
  mode = stat.S_IMODE(fst.st_mode)
  if (mode & 0o077) != 0:
    emit({"ok": False, "status": "security_error", "reason": "unsafe_permissions", "mode": format(mode, "04o")})
  if fst.st_size > 262144:
    emit({"ok": False, "status": "security_error", "reason": "file_too_large"})
  real_cfg = os.path.realpath(cfg_path)
  if os.path.commonpath([vela_dir, real_cfg]) != vela_dir or real_cfg == vela_dir:
    emit({"ok": False, "status": "security_error", "reason": "symlink_rejected"})
  chunks = []
  total = 0
  while True:
    chunk = os.read(fd, 65536)
    if not chunk:
      break
    total += len(chunk)
    if total > 262144:
      emit({"ok": False, "status": "security_error", "reason": "file_too_large"})
    chunks.append(chunk)
finally:
  os.close(fd)

try:
  cfg = json.loads(b"".join(chunks).decode("utf-8"))
except Exception as e:
  emit({"ok": False, "status": "invalid_config", "reason": str(e)})

if not isinstance(cfg, dict):
  emit({"ok": False, "status": "invalid_config", "reason": "expected_object"})

port_env = os.environ.get("VELA_MOBILE_BRIDGE_PORT") or os.environ.get("VELA_BRIDGE_PORT") or ""
configured_port = int(port_env) if port_env.isdigit() and 1 <= int(port_env) <= 65535 else None
ts_serve = run_tailscale(["serve", "status", "--json"])
ts_ip_out = run_tailscale(["ip", "-4"])
ts_ips = [ln.strip() for ln in ts_ip_out.splitlines() if ln.strip()] if ts_ip_out else []

emit({
  "ok": True,
  "serverId": cfg.get("serverId"),
  "serverName": cfg.get("serverName"),
  "token": cfg.get("token"),
  "hostname": socket.gethostname(),
  "configuredPort": configured_port,
  "tailscaleServeJson": ts_serve,
  "tailscaleIpv4s": ts_ips,
})
`.trim()

/** Node fallback when `python3` is absent on the remote host; enforces identical safety checks. */
export const REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const emit = (obj) => { process.stdout.write(JSON.stringify(obj) + '\\n'); process.exit(0); };
const runTs = (args) => {
  const bins = ['tailscale'];
  const extra = process.platform === 'darwin'
    ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
    : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
  for (const p of extra) { if (fs.existsSync(p)) bins.push(p); }
  for (const bin of bins) {
    try {
      return cp.execFileSync(bin, args, { encoding: 'utf8', timeout: 3000, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      return null;
    }
  }
  return null;
};
const home = fs.realpathSync(os.homedir());
const velaDir = path.join(home, '.vela');
let dirSt;
try { dirSt = fs.lstatSync(velaDir); } catch (e) {
  if (e && e.code === 'ENOENT') emit({ ok: false, status: 'not_configured', reason: 'missing_config' });
  emit({ ok: false, status: 'io_error', reason: String(e && e.message || e) });
}
if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) emit({ ok: false, status: 'security_error', reason: 'vela_dir_unsafe' });
const cfgPath = path.join(velaDir, 'mobile-bridge.json');
let lst;
try { lst = fs.lstatSync(cfgPath); } catch (e) {
  if (e && e.code === 'ENOENT') emit({ ok: false, status: 'not_configured', reason: 'missing_config' });
  emit({ ok: false, status: 'io_error', reason: String(e && e.message || e) });
}
if (lst.isSymbolicLink()) emit({ ok: false, status: 'security_error', reason: 'symlink_rejected' });
if (!lst.isFile()) emit({ ok: false, status: 'security_error', reason: 'non_regular_file' });
if (lst.nlink !== 1) emit({ ok: false, status: 'security_error', reason: 'hardlink_rejected' });
const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
let fd;
try { fd = fs.openSync(cfgPath, flags); } catch (e) {
  emit({ ok: false, status: 'security_error', reason: 'open_failed', detail: String(e && e.message || e) });
}
let rawText;
try {
  const fst = fs.fstatSync(fd);
  if (!fst.isFile() || fst.nlink !== 1 || fst.dev !== lst.dev || fst.ino !== lst.ino) emit({ ok: false, status: 'security_error', reason: 'stat_mismatch' });
  if (typeof process.getuid === 'function' && fst.uid !== process.getuid()) emit({ ok: false, status: 'security_error', reason: 'owner_mismatch' });
  const mode = fst.mode & 0o777;
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) emit({ ok: false, status: 'security_error', reason: 'unsafe_permissions', mode: mode.toString(8).padStart(4, '0') });
  if (fst.size > 262144) emit({ ok: false, status: 'security_error', reason: 'file_too_large' });
  const realCfg = fs.realpathSync(cfgPath);
  if (path.dirname(realCfg) !== velaDir) emit({ ok: false, status: 'security_error', reason: 'symlink_rejected' });
  rawText = fs.readFileSync(fd, 'utf8');
} finally {
  fs.closeSync(fd);
}
let cfg;
try { cfg = JSON.parse(rawText); } catch (e) {
  emit({ ok: false, status: 'invalid_config', reason: String(e && e.message || e) });
}
if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) emit({ ok: false, status: 'invalid_config', reason: 'expected_object' });
const portRaw = (process.env.VELA_MOBILE_BRIDGE_PORT || process.env.VELA_BRIDGE_PORT || '').trim();
const portNum = /^\\d+$/.test(portRaw) ? Number.parseInt(portRaw, 10) : NaN;
const configuredPort = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null;
const tsServe = runTs(['serve', 'status', '--json']);
const tsIpOut = runTs(['ip', '-4']);
const tsIps = tsIpOut ? tsIpOut.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean) : [];
emit({
  ok: true,
  serverId: cfg.serverId,
  serverName: cfg.serverName,
  token: cfg.token,
  hostname: os.hostname(),
  configuredPort,
  tailscaleServeJson: tsServe,
  tailscaleIpv4s: tsIps,
});
`.trim()
