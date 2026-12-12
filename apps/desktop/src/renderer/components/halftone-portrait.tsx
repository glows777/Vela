import { useEffect, useRef } from 'react'

/** Dot pitch in CSS pixels. */
const CELL = 2.8

/** Part of the source image to print, as fractions of its size. */
export type Crop = { x: number; y: number; width: number; height: number }

const FULL: Crop = { x: 0, y: 0, width: 1, height: 1 }

/**
 * Prints an image as single-ink halftone, the way the website reprints its art: each
 * cell becomes one dot in the element's text colour, sized by how much ink the cell
 * holds, and the print fades out toward the bottom edge.
 */
export function HalftonePortrait({
  src,
  crop = FULL,
  className,
}: {
  src: string
  crop?: Crop
  className?: string
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const image = new Image()
    let cancelled = false
    const draw = () => {
      if (cancelled || !image.complete || image.naturalWidth === 0) return
      const box = canvas.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) return
      const ratio = window.devicePixelRatio || 1
      canvas.width = Math.round(box.width * ratio)
      canvas.height = Math.round(box.height * ratio)
      const cols = Math.ceil(box.width / CELL)
      const rows = Math.ceil(box.height / CELL)
      const sample = document.createElement('canvas')
      sample.width = cols
      sample.height = rows
      const sampleContext = sample.getContext('2d', {
        willReadFrequently: true,
      })
      const context = canvas.getContext('2d')
      if (!sampleContext || !context) return
      sampleContext.drawImage(
        image,
        crop.x * image.naturalWidth,
        crop.y * image.naturalHeight,
        crop.width * image.naturalWidth,
        crop.height * image.naturalHeight,
        0,
        0,
        cols,
        rows,
      )
      const pixels = sampleContext.getImageData(0, 0, cols, rows).data
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      context.clearRect(0, 0, box.width, box.height)
      const inkColour = getComputedStyle(canvas).color
      context.fillStyle = inkColour
      // Light ink on a dark page prints a positive by sizing dots to light, not to ink.
      const channels = inkColour.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0]
      const lightInk =
        (0.299 * channels[0]! + 0.587 * channels[1]! + 0.114 * channels[2]!) /
          255 >
        0.5
      for (let y = 0; y < rows; y++) {
        // Full strength through the upper part, then a smooth fade to nothing.
        const t = Math.min(1, Math.max(0, (y / rows - 0.78) / 0.22))
        const fade = 1 - t * t * (3 - 2 * t)
        if (fade <= 0.02) continue
        for (let x = 0; x < cols; x++) {
          const at = (y * cols + x) * 4
          const alpha = pixels[at + 3]! / 255
          if (alpha < 0.08) continue
          const r = pixels[at]!
          const g = pixels[at + 1]!
          const b = pixels[at + 2]!
          const light = (0.299 * r + 0.587 * g + 0.114 * b) / 255
          const ink = lightInk
            ? Math.min(1, Math.max(0, (light - 0.1) / 0.8))
            : Math.min(1, Math.max(0, (0.93 - light) / 0.75))
          const radius =
            (CELL / 2) * Math.sqrt(0.2 + 0.8 * ink) * alpha * fade * 1.05
          if (radius < 0.25) continue
          context.beginPath()
          context.arc(
            x * CELL + CELL / 2,
            y * CELL + CELL / 2,
            radius,
            0,
            Math.PI * 2,
          )
          context.fill()
        }
      }
    }
    image.onload = draw
    image.src = src
    // The ink follows the theme, so reprint when the colour scheme flips.
    const scheme = window.matchMedia('(prefers-color-scheme: dark)')
    scheme.addEventListener('change', draw)
    const theme = new MutationObserver(draw)
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    })
    return () => {
      cancelled = true
      scheme.removeEventListener('change', draw)
      theme.disconnect()
    }
  }, [src, crop.x, crop.y, crop.width, crop.height])

  return <canvas ref={canvasRef} className={className} />
}
