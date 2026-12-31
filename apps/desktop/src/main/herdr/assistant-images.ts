/**
 * Safe main-process reader for assistant-referenced local/remote raster images in Herdr chats.
 * Enforces strict canonical non-symlink containment inside per-terminal allowed roots
 * (workspace cwd, active bound session artifact/brain root, `herdr-core` files dir, and temp dirs),
 * rejecting `/`, bare `$HOME`, symlinks, FIFOs, SVG/HTML, and >8 MiB / >32 MP files.
 */

import { homedir } from 'node:os'
import { dirname, isAbsolute, join, posix } from 'node:path'
import { parseAssistantImagePath } from '../../shared/assistant-images.ts'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import { parseHerdrAttachmentPath } from '../../shared/herdr-attachments.ts'
import type { HerdrAttachmentImageClient } from './attachment-images.ts'
import {
  collectSystemTempRoots,
  createImageThumbnailCache,
  type ImageResizer,
  REMOTE_HERDR_FILES_ALLOW_SNIPPET,
  REMOTE_SIZE_AND_CAT_SNIPPET,
  resolveContainedLocalImagePath,
  resolveLocalHerdrAttachmentTarget,
  statLocalImageStamp,
} from './image-cache.ts'
import { isValidSessionId } from './parsers/normalize.ts'
import type { ResolvedActiveBinding } from './transcript-watch.ts'

const AGY_BRAIN_ROOT_RE =
  /^(.*\/brain\/([^/]+))\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in root paths
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

/**
 * Hardened POSIX `sh` script executed via `machine.exec`.
 * Receives `$1` = candidate path and `$2..$N` = per-terminal allowed roots (zero interpolation).
 */
export const REMOTE_READ_ASSISTANT_IMAGE_SCRIPT = `set -eu
[ "$#" -ge 1 ] || exit 1
p="$1"; shift
cr=$(printf '\\r'); nl='
'
reject_bad() {
  case "$1" in ""|*"$nl"*|*"$cr"*|*"/.."|*"/../"*|"../"*|".."|"~//"*) return 1 ;; esac
  return 0
}
trim_slashes() {
  v="$1"
  while :; do
    case "$v" in ?*/) v=\${v%/} ;; *) break ;; esac
  done
  printf '%s' "$v"
}
expand_path() {
  reject_bad "$1" || return 1
  case "$1" in
    "~/"*) [ -n "\${HOME:-}" ] || return 1; printf '%s' "$HOME/\${1#\\~/}" ;;
    /*) case "$1" in //*) return 1 ;; *) printf '%s' "$1" ;; esac ;;
    *) return 1 ;;
  esac
}
real_home=""
if [ -n "\${HOME:-}" ] && [ -d "$HOME" ]; then
  real_home=$(cd -P -- "$HOME" 2>/dev/null && pwd -P) || real_home=""
  real_home=$(trim_slashes "$real_home")
fi
p=$(expand_path "$p") || exit 1
[ -f "$p" ] && [ ! -L "$p" ] || exit 1
parent=$(dirname -- "$p"); name=$(basename -- "$p")
[ -n "$name" ] && [ "$name" != "." ] && [ "$name" != ".." ] && [ -d "$parent" ] || exit 1
real_parent=$(cd -P -- "$parent" 2>/dev/null && pwd -P) || exit 1
real_path="$real_parent/$name"
[ -f "$real_path" ] && [ ! -L "$real_path" ] || exit 1
no_symlink_below() {
  base=$(trim_slashes "$1"); target="$2"
  [ -n "$base" ] && [ "$base" != "/" ] || return 1
  case "$target" in "$base/"*) ;; *) return 1 ;; esac
  rest=\${target#"$base/"}
  cur="$base"
  while [ -n "$rest" ]; do
    case "$rest" in
      */*) seg=\${rest%%/*}; rest=\${rest#*/} ;;
      *) seg="$rest"; rest="" ;;
    esac
    [ -n "$seg" ] || continue
    cur="$cur/$seg"
    [ ! -L "$cur" ] || return 1
  done
  return 0
}
check_root() {
  raw_exp=$(expand_path "$1") || return 1
  [ -d "$raw_exp" ] || return 1
  real_root=$(cd -P -- "$raw_exp" 2>/dev/null && pwd -P) || return 1
  real_root=$(trim_slashes "$real_root")
  [ -n "$real_root" ] && [ "$real_root" != "/" ] || return 1
  if [ -n "$real_home" ] && [ "$real_root" = "$real_home" ]; then
    return 1
  fi
  case "$real_path" in "$real_root/"*) ;; *) return 1 ;; esac
  no_symlink_below "$real_root" "$real_path" || return 1
  if no_symlink_below "$raw_exp" "$p" || no_symlink_below "$real_root" "$p"; then
    return 0
  fi
  return 1
}
allowed=0
for r in \${1+"$@"} "/tmp" "/private/tmp" "\${TMPDIR:-}"; do
  [ -n "$r" ] || continue
  if check_root "$r"; then
    allowed=1
    break
  fi
done
if [ "$allowed" -eq 0 ]; then
${REMOTE_HERDR_FILES_ALLOW_SNIPPET}
fi
${REMOTE_SIZE_AND_CAT_SNIPPET}`

export type HerdrAssistantImageReader = {
  read(
    terminalAddress: string,
    candidatePath: string,
    options?: { thumbnail?: boolean },
  ): Promise<string | undefined>
  clear(): void
}

type AssistantImageReaderOptions = {
  client: HerdrAttachmentImageClient
  resolveActiveBinding?: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  home?: string
  env?: Record<string, string | undefined>
  resizeImage?: ImageResizer
}

function sanitizeAllowedRoot(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > 4096 ||
    CONTROL_CHARS_RE.test(trimmed) ||
    trimmed.includes('\\')
  ) {
    return null
  }
  const isAbs = trimmed.startsWith('/') && !trimmed.startsWith('//')
  const isHomeRel = trimmed.startsWith('~/') && !trimmed.startsWith('~//')
  if (!isAbs && !isHomeRel) return null
  if (trimmed === '/' || trimmed === '~' || trimmed === '~/') return null
  const parts = trimmed.split('/')
  if (parts.includes('..') || parts.includes('.')) return null
  return trimmed
}

function toRemoteOrLocalRoot(
  rawPath: string,
  isRemote: boolean,
): string | null {
  const normalized = rawPath.replaceAll('\\', '/').trim()
  if (!normalized) return null
  if (isRemote && !normalized.startsWith('/') && !normalized.startsWith('~/')) {
    return sanitizeAllowedRoot(`~/${normalized}`)
  }
  return sanitizeAllowedRoot(normalized)
}

function agySessionBrainRoot(
  sessionId: string | undefined,
  homeDir: string,
  agyDataDir: string | undefined,
  isRemote: boolean,
): string | null {
  if (!sessionId || !isValidSessionId(sessionId)) return null
  const candidate = isRemote
    ? `~/.gemini/antigravity-cli/brain/${sessionId}`
    : agyDataDir
      ? join(agyDataDir, 'brain', sessionId)
      : join(homeDir, '.gemini', 'antigravity-cli', 'brain', sessionId)
  return sanitizeAllowedRoot(candidate)
}

/** Derives per-session artifact / brain root directories from an active transcript binding. */
export function deriveBindingArtifactRoots(
  resolved: ResolvedActiveBinding,
  isRemote: boolean,
): string[] {
  const roots: string[] = []
  const { binding, homeDir, agyDataDir } = resolved
  if (binding.kind === 'file') {
    if (binding.engine === 'agy') {
      const normalized = binding.path.replaceAll('\\', '/')
      const match = AGY_BRAIN_ROOT_RE.exec(normalized)
      const root =
        match?.[1] && match[2] && isValidSessionId(match[2])
          ? toRemoteOrLocalRoot(match[1], isRemote)
          : agySessionBrainRoot(
              binding.sessionId,
              homeDir,
              agyDataDir,
              isRemote,
            )
      if (root) roots.push(root)
    } else {
      const dir = isRemote
        ? posix.dirname(binding.path.replaceAll('\\', '/'))
        : dirname(binding.path)
      if (dir && dir !== '.' && dir !== '/') {
        const root = toRemoteOrLocalRoot(dir, isRemote)
        if (root) roots.push(root)
      }
    }
  } else if (binding.kind === 'pending' && binding.engine === 'agy') {
    const root = agySessionBrainRoot(
      binding.sessionId,
      homeDir,
      agyDataDir,
      isRemote,
    )
    if (root) roots.push(root)
  }
  return roots
}

function collectTerminalRoots(
  terminal: HerdrTerminal,
  binding: ResolvedActiveBinding | null,
): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string | null | undefined) => {
    const clean = sanitizeAllowedRoot(candidate)
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    roots.push(clean)
  }
  add(terminal.foreground?.cwd)
  add(terminal.cwd)
  if (binding) {
    for (const root of deriveBindingArtifactRoots(
      binding,
      terminal.machine !== null,
    )) {
      add(root)
    }
  }
  return roots
}

/** Creates a stateful Herdr assistant Markdown image reader with a bounded 480px LRU cache. */
export function createHerdrAssistantImageReader(
  options: AssistantImageReaderOptions,
): HerdrAssistantImageReader {
  const imageCache = createImageThumbnailCache(options.resizeImage)
  const env = options.env ?? process.env
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir())

  const readLocal = (
    socketPath: string | null,
    normalizedPath: string,
    allowedRoots: readonly string[],
    thumbnail: boolean,
  ): Promise<string | undefined> => {
    const asAttachment = parseHerdrAttachmentPath(normalizedPath)
    if (asAttachment) {
      const attachmentTarget = resolveLocalHerdrAttachmentTarget(
        socketPath,
        asAttachment,
        home,
        env,
      )
      if (attachmentTarget) {
        return imageCache.readLocalFile(attachmentTarget, thumbnail)
      }
    }
    const localRoots = [...allowedRoots, ...collectSystemTempRoots(env)]
    const targetPath = resolveContainedLocalImagePath(
      normalizedPath,
      localRoots,
      home,
    )
    return targetPath
      ? imageCache.readLocalFile(targetPath, thumbnail)
      : Promise.resolve(undefined)
  }

  const readRemote = (
    terminal: HerdrTerminal,
    normalizedPath: string,
    allowedRoots: readonly string[],
    thumbnail: boolean,
  ): Promise<string | undefined> => {
    const machine = terminal.machine
    if (!machine) return Promise.resolve(undefined)
    const effectiveRoots = allowedRoots.filter(
      (r) => isAbsolute(r) || r.startsWith('~/'),
    )
    return imageCache.readRemoteExec(
      (opts) => options.client.machineExec(opts),
      {
        machine,
        argv: [
          'sh',
          '-c',
          REMOTE_READ_ASSISTANT_IMAGE_SCRIPT,
          '_',
          normalizedPath,
          ...effectiveRoots,
        ],
        thumbnail,
        cacheKey: thumbnail
          ? JSON.stringify([
              'remote-asst',
              machine,
              terminal.address,
              terminal.turn,
              terminal.status_ms ?? 0,
              effectiveRoots,
              normalizedPath,
            ])
          : null,
      },
    )
  }

  return {
    read(terminalAddress, candidatePath, opts) {
      const thumbnail = opts?.thumbnail === true
      const parsed = parseAssistantImagePath(candidatePath)
      if (!parsed) return Promise.resolve(undefined)
      const snapshot = options.client.getSnapshot()
      const terminal = snapshot.terminals.find(
        (t) => t.address === terminalAddress,
      )
      if (!terminal) return Promise.resolve(undefined)
      const localStamp =
        terminal.machine === null
          ? (statLocalImageStamp(parsed.path, home) ?? '')
          : ''
      const flightKey = JSON.stringify([
        terminalAddress,
        terminal.turn,
        terminal.status_ms ?? 0,
        terminal.cwd,
        terminal.foreground?.cwd ?? '',
        parsed.path,
        localStamp,
        thumbnail,
      ])
      return imageCache.dedupeInFlight(flightKey, async () => {
        const binding = options.resolveActiveBinding
          ? await options
              .resolveActiveBinding(terminalAddress)
              .catch(() => null)
          : null
        const allowedRoots = collectTerminalRoots(terminal, binding)
        return terminal.machine === null
          ? readLocal(snapshot.socketPath, parsed.path, allowedRoots, thumbnail)
          : readRemote(terminal, parsed.path, allowedRoots, thumbnail)
      })
    },
    clear() {
      imageCache.clear()
    },
  }
}

/** One-shot helper for reading a single Herdr assistant image without a long-lived cache. */
export function readHerdrAssistantImage(
  client: HerdrAttachmentImageClient,
  terminalAddress: string,
  candidatePath: string,
  options?: Omit<AssistantImageReaderOptions, 'client'> & {
    thumbnail?: boolean
  },
): Promise<string | undefined> {
  return createHerdrAssistantImageReader({ client, ...options }).read(
    terminalAddress,
    candidatePath,
    { thumbnail: options?.thumbnail },
  )
}
