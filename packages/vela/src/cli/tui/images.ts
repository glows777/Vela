import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  type Component,
  getCapabilities,
  Image,
  type ImageOptions,
  truncateToWidth,
} from '@earendil-works/pi-tui'
import type { PreviewRequest } from '../../shared/images/preview-worker.ts'
import { clipboardImageText } from '../clipboard.ts'

/** Only accept inline content. File references and URLs never trigger I/O. */
export function inlineImage(value: unknown) {
  if (!value || typeof value !== 'object') return
  const part = value as Record<string, unknown>
  const mime =
    part.type === 'image'
      ? part.mimeType
      : part.type === 'file'
        ? part.mediaType
        : undefined
  if (typeof mime !== 'string' || !/^image\//i.test(mime)) return
  const source = part.data
  const data =
    part.type === 'file' &&
    source &&
    typeof source === 'object' &&
    'type' in source &&
    source.type === 'data' &&
    'data' in source
      ? source.data
      : source
  const encoded =
    data instanceof Uint8Array ? Buffer.from(data).toString('base64') : data
  if (typeof encoded !== 'string') return
  const bytes = Buffer.byteLength(encoded, 'base64')
  const format =
    /^image\/([a-z0-9.+-]{1,32})$/i.exec(mime)?.[1]?.toLowerCase() ?? 'unknown'
  return {
    data: encoded,
    label: `[image ${format} ${bytes < 1024 ? `${bytes}B` : `${Math.round(bytes / 1024)}KB`}]`,
  }
}

/** One worker per active TUI. Queue references, copying only the next visible job to WASM. */
export class ImageRenderer {
  private worker?: Worker
  private pending = new Set<Preview>()
  private active?: Preview
  private stopped = false

  constructor(
    private readonly repaint: () => void,
    readonly rows: () => number,
  ) {}

  get enabled() {
    return !this.stopped && getCapabilities().images === 'kitty'
  }

  enqueue(preview: Preview) {
    this.pending.add(preview)
    this.pump()
  }

  cancel(preview: Preview) {
    this.pending.delete(preview)
  }

  private pump() {
    if (this.active || !this.pending.size) return
    if (!this.worker) {
      // Forge inlines the decoder in cli.mjs. Only source and tsc builds
      // have a separate module on disk.
      const ext = import.meta.filename.endsWith('.ts') ? 'ts' : 'js'
      const entry = import.meta.url.endsWith('/cli.mjs')
        ? import.meta.filename
        : resolve(
            import.meta.dirname,
            `../../shared/images/preview-worker.${ext}`,
          )
      const worker = new Worker(entry, { workerData: 'vela-image-preview' })
      this.worker = worker
      worker.on('message', (png?: string) => {
        if (this.worker !== worker) return
        const done = this.active!
        this.active = undefined
        if (this.pending.delete(done)) {
          done.complete(png)
          this.repaint()
        }
        this.pump()
      })
      worker.on('error', () => {
        if (this.worker !== worker) return
        this.stop()
        this.repaint()
      })
    }
    this.active = this.pending.values().next().value!
    this.worker.postMessage(this.active.request)
  }

  reset() {
    this.pending.clear()
  }

  stop() {
    this.stopped = true
    this.reset()
    void this.worker?.terminate()
    this.worker = undefined
    this.active = undefined
  }
}

export class Preview implements Component {
  private image?: Image
  private started = false
  private readonly options: ImageOptions = {}

  constructor(
    private readonly renderer: ImageRenderer,
    readonly request: PreviewRequest,
    readonly label = '',
  ) {}

  complete(png?: string) {
    if (!png) return
    this.options.maxWidthCells =
      'tiles' in this.request ? this.request.tiles.length * 6 : 60
    this.image = new Image(
      png,
      'image/png',
      { fallbackColor: () => this.label },
      this.options,
    )
  }

  cancel() {
    this.renderer.cancel(this)
    this.started = false
    this.image = undefined
  }

  invalidate() {
    this.image?.invalidate()
  }

  render(width: number): readonly string[] {
    if (this.renderer.enabled && width > 2) {
      if (!this.started) {
        this.started = true
        this.renderer.enqueue(this)
      }
      if (this.image) {
        const height =
          'tiles' in this.request ? 3 : Math.max(1, this.renderer.rows() - 6)
        if (this.options.maxHeightCells !== height) {
          this.options.maxHeightCells = height
          this.image.invalidate()
        }
        return this.image.render(width)
      }
    }
    return this.label ? [truncateToWidth(this.label, width)] : []
  }
}

/** A draft owns only paths inserted by its clipboard image action. */
export class DraftImages implements Component {
  private dir?: string
  private paths = new Map<string, Uint8Array>()
  private visible: Uint8Array[] = []
  private preview?: Preview

  constructor(
    private readonly renderer: ImageRenderer,
    private readonly editor: Component,
  ) {}

  paste(bytes: Uint8Array, before: string) {
    this.dir ??= mkdtempSync(join(tmpdir(), 'vela-clipboard-'))
    const { path, text } = clipboardImageText(bytes, this.dir, before)
    if (this.renderer.enabled) this.paths.set(path, bytes)
    return text
  }

  dispose() {
    this.reconcile('')
    if (this.dir) rmSync(this.dir, { recursive: true, force: true })
    this.dir = undefined
  }

  reconcile(text: string) {
    if (!this.paths.size) return
    const found: [number, string, Uint8Array][] = []
    for (const [path, bytes] of this.paths) {
      let index = text.indexOf(path)
      while (index >= 0) {
        if (
          (!index || /\s/.test(text[index - 1]!)) &&
          (index + path.length === text.length ||
            /\s/.test(text[index + path.length]!))
        ) {
          found.push([index, path, bytes])
          break
        }
        index = text.indexOf(path, index + 1)
      }
    }
    this.paths.clear()
    for (const [, path, bytes] of found.sort(([a], [b]) => a - b))
      this.paths.set(path, bytes)
    if (!found.length) this.replace([])
  }

  private replace(tiles: Uint8Array[]) {
    this.preview?.cancel()
    this.visible = tiles
    this.preview = tiles.length
      ? new Preview(this.renderer, { tiles })
      : undefined
  }

  invalidate() {
    this.preview?.invalidate()
  }

  render(width: number) {
    if (!this.paths.size || !this.renderer.enabled) return []
    // Leave room for the editor, footer and at least one transcript row.
    const room = this.renderer.rows() - this.editor.render(width).length - 4
    const capacity = room < 3 ? 0 : Math.floor((width - 2) / 6)
    const tiles = [...this.paths.values()].slice(0, Math.max(0, capacity))
    if (
      tiles.length !== this.visible.length ||
      tiles.some((tile, i) => tile !== this.visible[i])
    )
      this.replace(tiles)
    const lines = this.preview?.render(width) ?? []
    const hidden = this.paths.size - tiles.length
    return lines.length && hidden && room > lines.length
      ? [...lines, truncateToWidth(`+${hidden} more`, width)]
      : lines
  }
}
