/**
 * Embedded argv-only remote `python3` and POSIX `sh` byte-window scripts used
 * by `transcript-byte-remote.ts` when `herdr-core`'s `file.read` reports a
 * transcript over 64 MiB.
 */

import { PYTHON_OPEN_SAFE_HELPER } from './remote-probe/scripts.ts'

export const REMOTE_PYTHON_BYTE_WINDOW_SCRIPT = `
import base64, json, os, stat, sys
${PYTHON_OPEN_SAFE_HELPER}
root_rel, raw_path, mode = sys.argv[1], sys.argv[2], sys.argv[3]
cursor_arg = int(sys.argv[4])
page_size = max(1, int(sys.argv[5]))
target_bytes = max(1024, int(sys.argv[6]))
max_line_bytes = max(65536, int(sys.argv[7]))
max_json_bytes = max(131072, int(sys.argv[8]))
fp_hex = sys.argv[9] if len(sys.argv) > 9 else ""
CHUNK, FP_BYTES, HEAD_BYTES, TAIL_BYTES = 262144, 4096, 65536, 4096
fd, fst, err = open_safe_transcript(root_rel, raw_path)
if err: sys.exit(err)
try:
  size, ident_dev, ident_ino = fst.st_size, str(fst.st_dev), str(fst.st_ino)
  def pread_exact(pos, length):
    out = bytearray()
    while len(out) < length:
      chunk = os.pread(fd, length - len(out), pos + len(out))
      if not chunk: break
      out.extend(chunk)
    return bytes(out)
  def read_fp(end_pos):
    return "" if end_pos <= 0 else pread_exact(end_pos - min(FP_BYTES, end_pos), min(FP_BYTES, end_pos)).hex()
  def find_last_nl(end_pos):
    pos = end_pos
    while pos > 0:
      st_pos = max(0, pos - CHUNK)
      buf = pread_exact(st_pos, pos - st_pos)
      if not buf: return -1
      idx = buf.rfind(b"\\n")
      if idx >= 0: return st_pos + idx
      pos = st_pos
    return -1
  def find_next_nl(start_pos):
    pos = start_pos
    while pos < size:
      buf = pread_exact(pos, min(CHUNK, size - pos))
      if not buf: return -1
      idx = buf.find(b"\\n")
      if idx >= 0: return pos + idx
      pos += len(buf)
    return -1
  def encode_oversized(s, e):
    ln = e - s
    head = pread_exact(s, min(HEAD_BYTES, ln))
    tail = pread_exact(e - min(TAIL_BYTES, ln), min(TAIL_BYTES, ln))
    item = {"byteStart": s, "byteEnd": e, "oversized": True, "head": base64.b64encode(head).decode("ascii"), "tail": base64.b64encode(tail).decode("ascii")}
    return item, len(json.dumps(item, separators=(",", ":")).encode("utf-8"))
  def encode_span(s, e):
    ln = e - s
    if ln <= 0: return None, 0
    if ln > max_line_bytes: return encode_oversized(s, e)
    raw = pread_exact(s, ln)
    if raw.endswith(b"\\r"): raw = raw[:-1]
    if not raw: return None, 0
    txt = raw.decode("utf-8", "replace")
    item = {"byteStart": s, "byteEnd": e, "text": txt}
    enc_len = len(json.dumps(item, separators=(",", ":")).encode("utf-8"))
    if enc_len > max_json_bytes - 512: return encode_oversized(s, e)
    return item, enc_len
  if mode == "after":
    if size < cursor_arg or (fp_hex and cursor_arg > 0 and read_fp(cursor_arg) != fp_hex):
      print(json.dumps({"reset": True})); sys.exit(0)
    if size == cursor_arg:
      print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": cursor_arg, "windowEndByte": cursor_arg, "fingerprint": fp_hex or read_fp(cursor_arg), "lines": []})); sys.exit(0)
    lines, pos, used, count = [], cursor_arg, 0, 0
    while pos < size and count < page_size:
      nl = find_next_nl(pos)
      if nl < 0: break
      item, est = encode_span(pos, nl)
      if lines and (used + est + 256 > max_json_bytes or pos - cursor_arg >= target_bytes): break
      if item is not None: lines.append(item); used += est + 1
      pos, count = nl + 1, count + 1
      if pos - cursor_arg >= target_bytes: break
    print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": cursor_arg, "windowEndByte": pos, "fingerprint": read_fp(pos), "lines": lines}, separators=(",", ":"))); sys.exit(0)
  if mode == "before" and size < cursor_arg:
    print(json.dumps({"reset": True})); sys.exit(0)
  win_end = (0 if size <= 0 else (find_last_nl(size) + 1)) if mode == "tail_open" else cursor_arg
  if win_end <= 0:
    print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": 0, "windowEndByte": 0, "fingerprint": "", "lines": []})); sys.exit(0)
  lines_rev, pos, used, count = [], win_end, 0, 0
  while pos > 0 and count < page_size:
    line_end = pos - 1
    prev_nl = find_last_nl(line_end)
    line_start = prev_nl + 1 if prev_nl >= 0 else 0
    item, est = encode_span(line_start, line_end)
    if count > 0 and used + est + 256 > max_json_bytes: break
    if item is not None: lines_rev.append(item); used += est + 1
    pos, count = line_start, count + 1
    if win_end - pos >= target_bytes: break
  lines_rev.reverse()
  print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": pos, "windowEndByte": win_end, "fingerprint": read_fp(win_end), "lines": lines_rev}, separators=(",", ":")))
finally:
  os.close(fd)
`.trim()

export const REMOTE_POSIX_BYTE_WINDOW_SCRIPT = `
root_rel="$1"
raw_path="$2"
mode="$3"
cursor="$4"
max_bytes="$5"
case "$root_rel" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
case "$raw_path" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
raw_root="$HOME/$root_rel"
case "$raw_path" in
  /*)
    case "$raw_path" in
      "$raw_root"/*) rel="\${raw_path#"$raw_root"/}" ;;
      *) exit 10 ;;
    esac
    ;;
  *)
    case "$raw_path" in
      "$root_rel"/*) rel="\${raw_path#"$root_rel"/}" ;;
      *) exit 10 ;;
    esac
    ;;
esac
[ -L "$raw_root" ] && exit 10
set -f
cur="$HOME"
IFS='/'
for seg in $root_rel; do
  [ -z "$seg" ] && continue
  cur="$cur/$seg"
  [ -L "$cur" ] && exit 10
done
for seg in $rel; do
  [ -z "$seg" ] && continue
  cur="$cur/$seg"
  [ -L "$cur" ] && exit 10
done
unset IFS
[ -e "$cur" ] || { set +f; exit 11; }
[ -f "$cur" ] || { set +f; exit 10; }
set -- $(ls -ld -- "$cur" 2>/dev/null)
set +f
[ "$2" = "1" ] || exit 10
size=$(wc -c < "$cur" | tr -d ' \\t\\r\\n')
if [ "$mode" = "raw_slice" ]; then
  s="$cursor"
  e=$((s + max_bytes))
  [ "$e" -gt "$size" ] && e="$size"
  [ "$s" -gt "$size" ] && s="$size"
  printf 'VELA_BYTE_WIN:%s:%s:%s:\\n' "$size" "$s" "$e"
  len=$((e - s))
  if [ "$len" -gt 0 ]; then
    tail -c "+$((s + 1))" "$cur" | head -c "$len" | base64 | tr -d '\\n'
  fi
  exit 0
fi
if [ "$mode" = "after" ]; then
  [ "$size" -lt "$cursor" ] && { printf 'VELA_BYTE_RESET\\n'; exit 0; }
  fp_start=$((cursor > 4096 ? cursor - 4096 : 0))
  fp_len=$((cursor - fp_start))
  fp_b64=""
  if [ "$fp_len" -gt 0 ]; then
    fp_b64=$(tail -c "+$((fp_start + 1))" "$cur" | head -c "$fp_len" | base64 | tr -d '\\n')
  fi
  s="$cursor"
  e=$((s + max_bytes))
  [ "$e" -gt "$size" ] && e="$size"
  printf 'VELA_BYTE_WIN:%s:%s:%s:%s\\n' "$size" "$s" "$e" "$fp_b64"
  len=$((e - s))
  if [ "$len" -gt 0 ]; then
    tail -c "+$((s + 1))" "$cur" | head -c "$len" | base64 | tr -d '\\n'
  fi
  exit 0
fi
if [ "$mode" = "before" ] && [ "$size" -lt "$cursor" ]; then
  printf 'VELA_BYTE_RESET\\n'
  exit 0
fi
if [ "$mode" = "tail_open" ]; then
  e="$size"
else
  e="$cursor"
fi
s=$((e > max_bytes ? e - max_bytes : 0))
printf 'VELA_BYTE_WIN:%s:%s:%s:\\n' "$size" "$s" "$e"
len=$((e - s))
if [ "$len" -gt 0 ]; then
  tail -c "+$((s + 1))" "$cur" | head -c "$len" | base64 | tr -d '\\n'
fi
`.trim()
