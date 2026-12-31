/**
 * Safe main-process reader for uploaded Herdr attachment images (local + remote).
 * Enforces multi-hop non-symlink `herdr-core/(<session>/)?files/<tid>/<filename>`
 * containment, FIFO/TOCTOU rejection, 8 MiB cap, magic-byte validation, and 480px LRU caching.
 */

import { homedir } from 'node:os'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
} from '../../shared/herdr.ts'
import {
  isPreviewableRasterImageName,
  type ParsedHerdrAttachmentPath,
  parseHerdrAttachmentPath,
} from '../../shared/herdr-attachments.ts'
import {
  createImageThumbnailCache,
  type ImageResizer,
  REMOTE_HERDR_FILES_ALLOW_SNIPPET,
  REMOTE_SIZE_AND_CAT_SNIPPET,
  resolveLocalHerdrAttachmentTarget,
} from './image-cache.ts'

/** POSIX `sh` script executed via `machine.exec` (`$1` only, zero interpolation). */
export const REMOTE_READ_IMAGE_SCRIPT = `set -eu
p="$1"; cr=$(printf '\\r'); nl='
'
case "$p" in ""|*"$nl"*|*"$cr"*|*"/.."|*"/../"*|"../"*|".."|"~//"*) exit 1 ;; esac
case "$p" in "~/"*) [ -n "\${HOME:-}" ] || exit 1; p="$HOME/\${p#\\~/}" ;; /*) ;; *) exit 1 ;; esac
[ -f "$p" ] && [ ! -L "$p" ] || exit 1
parent=$(dirname -- "$p"); name=$(basename -- "$p"); files_dir=$(dirname -- "$parent"); up_dir=$(dirname -- "$files_dir")
[ -n "$name" ] && [ "$name" != "." ] && [ "$name" != ".." ] && [ -d "$parent" ] && [ ! -L "$parent" ] && [ -d "$files_dir" ] && [ ! -L "$files_dir" ] && [ -d "$up_dir" ] && [ ! -L "$up_dir" ] || exit 1
real_parent=$(cd -P -- "$parent" 2>/dev/null && pwd -P) || exit 1
real_path="$real_parent/$name"; [ -f "$real_path" ] && [ ! -L "$real_path" ] || exit 1
allowed=0
${REMOTE_HERDR_FILES_ALLOW_SNIPPET}
${REMOTE_SIZE_AND_CAT_SNIPPET}`

export type HerdrAttachmentImageClient = {
  getSnapshot(): Pick<HerdrSnapshot, 'socketPath' | 'terminals'>
  machineExec(opts: HerdrExecOptions): Promise<HerdrExecResult>
}

export type HerdrAttachmentImageReader = {
  read(
    terminalAddress: string,
    candidatePath: string,
    options?: { thumbnail?: boolean },
  ): Promise<string | undefined>
  clear(): void
}

type ReaderOptions = {
  client: HerdrAttachmentImageClient
  home?: string
  env?: Record<string, string | undefined>
  resizeImage?: ImageResizer
}

/** Creates a stateful Herdr attachment image reader with a bounded 480px LRU thumbnail cache. */
export function createHerdrAttachmentImageReader(
  options: ReaderOptions,
): HerdrAttachmentImageReader {
  const imageCache = createImageThumbnailCache(options.resizeImage)
  const env = options.env ?? process.env
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir())

  const readLocal = (
    socketPath: string | null,
    parsed: ParsedHerdrAttachmentPath,
    thumbnail: boolean,
  ): Promise<string | undefined> => {
    const targetPath = resolveLocalHerdrAttachmentTarget(
      socketPath,
      parsed,
      home,
      env,
    )
    return targetPath
      ? imageCache.readLocalFile(targetPath, thumbnail)
      : Promise.resolve(undefined)
  }

  const readRemote = (
    machine: string,
    parsed: ParsedHerdrAttachmentPath,
    thumbnail: boolean,
  ): Promise<string | undefined> =>
    imageCache.readRemoteExec((opts) => options.client.machineExec(opts), {
      machine,
      argv: ['sh', '-c', REMOTE_READ_IMAGE_SCRIPT, '_', parsed.path],
      thumbnail,
      cacheKey: thumbnail ? `remote\0${machine}\0${parsed.path}` : null,
    })

  return {
    read(terminalAddress, candidatePath, opts) {
      const thumbnail = opts?.thumbnail === true
      const parsed = parseHerdrAttachmentPath(candidatePath)
      if (!parsed || !isPreviewableRasterImageName(parsed.name)) {
        return Promise.resolve(undefined)
      }
      const snapshot = options.client.getSnapshot()
      const terminal = snapshot.terminals.find(
        (t) => t.address === terminalAddress,
      )
      if (!terminal) return Promise.resolve(undefined)
      const flightKey = `${terminalAddress}\0${parsed.path}\0${thumbnail ? '1' : '0'}`
      return imageCache.dedupeInFlight(flightKey, () =>
        terminal.machine === null
          ? readLocal(snapshot.socketPath, parsed, thumbnail)
          : readRemote(terminal.machine, parsed, thumbnail),
      )
    },
    clear() {
      imageCache.clear()
    },
  }
}

/** One-shot helper for reading a single Herdr attachment image without a long-lived cache. */
export function readHerdrAttachmentImage(
  client: HerdrAttachmentImageClient,
  terminalAddress: string,
  candidatePath: string,
  options?: Omit<ReaderOptions, 'client'> & { thumbnail?: boolean },
): Promise<string | undefined> {
  return createHerdrAttachmentImageReader({ client, ...options }).read(
    terminalAddress,
    candidatePath,
    { thumbnail: options?.thumbnail },
  )
}
