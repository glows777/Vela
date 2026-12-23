/**
 * Shared interactive pan-zoom stage for SVG and raster Image artifacts across
 * `<ArtifactsPanel />` and `<FilesRichPreview />`.
 * Provides 25%–800% pan/zoom, Fit/1:1, theme-aware checkerboard, Copy PNG/Image,
 * and native Save / Export PNG actions without duplicating stage logic.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PanZoomCanvas,
  useNaturalImageSize,
} from '../components/pan-zoom-canvas.tsx'
import { parseSvgIntrinsicSize } from '../components/pan-zoom-math.ts'
import { useI18n } from '../i18n.tsx'
import { vela } from '../vela.ts'
import {
  normalizeSvgForExport,
  rasterizeImageUrlToPngBase64,
  rasterizeSvgToPngBase64,
  suggestedExportStem,
} from './media-export.ts'

export type MediaArtifactStageProps = {
  kind: 'svg' | 'image'
  src: string
  title: string
  /** Optional active `vela-artifact://` token for zero-copy Save As / Copy Image IPC. */
  token?: string
  /** Optional SVG markup resolver for crisp 2x PNG rasterization on SVG artifacts. */
  resolveSvgText?: () => Promise<string>
  /** Optional `data-*` attributes applied to the canvas root for test hooks. */
  dataAttributes?: Readonly<Record<string, string | undefined>>
}

function basenameOfTitle(title: string): string {
  const normalized = title.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('/')
  return (idx >= 0 ? normalized.slice(idx + 1) : normalized) || 'image'
}

export function MediaArtifactStage({
  kind,
  src,
  title,
  token,
  resolveSvgText,
  dataAttributes,
}: MediaArtifactStageProps) {
  const { t } = useI18n()
  const { naturalSize, onImageLoad } = useNaturalImageSize(src)
  const [svgSize, setSvgSize] = useState<{
    src: string
    width: number
    height: number
  } | null>(null)
  const resolveSvgTextRef = useRef(resolveSvgText)
  resolveSvgTextRef.current = resolveSvgText
  const hasSvgResolver = Boolean(resolveSvgText)

  // Chromium reports 300×150 naturalWidth/Height for viewBox-only or width="100%"
  // SVGs inside <img>; prefer parsed intrinsic SVG geometry whenever available.
  useEffect(() => {
    if (kind !== 'svg' || !hasSvgResolver) return
    let cancelled = false
    void resolveSvgTextRef.current?.().then(
      (svgText) => {
        if (cancelled || !svgText) return
        const parsed = parseSvgIntrinsicSize(svgText)
        if (parsed && parsed.width > 0 && parsed.height > 0) {
          setSvgSize({
            src,
            width: Math.ceil(parsed.width),
            height: Math.ceil(parsed.height),
          })
        }
      },
      () => {
        // Fall back to img natural dimensions if source text read fails.
      },
    )
    return () => {
      cancelled = true
    }
  }, [kind, src, hasSvgResolver])

  const effectiveSize =
    kind === 'svg' && svgSize && svgSize.src === src
      ? { width: svgSize.width, height: svgSize.height }
      : naturalSize

  const stem = suggestedExportStem(title, kind === 'svg' ? 'vector' : 'image')

  const handleCopyImage = useCallback(async () => {
    const bridge = vela?.artifacts
    if (typeof bridge?.copyImage !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    if (kind === 'svg' && resolveSvgText) {
      const svgText = await resolveSvgText()
      if (!svgText.trim()) {
        throw new Error(t('artifacts.error.previewUnavailable'))
      }
      const pngBase64 = await rasterizeSvgToPngBase64(svgText, { scale: 2 })
      await bridge.copyImage({ pngBase64 })
      return
    }
    if (token) {
      await bridge.copyImage({ token })
      return
    }
    const pngBase64 = await rasterizeImageUrlToPngBase64(src)
    await bridge.copyImage({ pngBase64 })
  }, [kind, resolveSvgText, src, t, token])

  const handleExportSvg = useCallback(async () => {
    const bridge = vela?.artifacts
    if (typeof bridge?.saveFile !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    if (token) {
      const res = await bridge.saveFile({
        token,
        suggestedName: `${stem}.svg`,
      })
      return res.saved
    }
    if (!resolveSvgText) return false
    const svgText = await resolveSvgText()
    const { svg } = normalizeSvgForExport(svgText)
    const res = await bridge.saveFile({
      suggestedName: `${stem}.svg`,
      text: svg,
      mime: 'image/svg+xml',
    })
    return res.saved
  }, [resolveSvgText, stem, t, token])

  const handleExportPng = useCallback(async () => {
    const bridge = vela?.artifacts
    if (typeof bridge?.saveFile !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    if (!resolveSvgText) return false
    const svgText = await resolveSvgText()
    const pngBase64 = await rasterizeSvgToPngBase64(svgText, { scale: 2 })
    const res = await bridge.saveFile({
      suggestedName: `${stem}.png`,
      dataBase64: pngBase64,
      mime: 'image/png',
    })
    return res.saved
  }, [resolveSvgText, stem, t])

  const handleSaveAs = useCallback(async () => {
    const bridge = vela?.artifacts
    if (typeof bridge?.saveFile !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    if (!token) return false
    const res = await bridge.saveFile({
      token,
      suggestedName: basenameOfTitle(title),
    })
    return res.saved
  }, [t, title, token])

  return (
    <PanZoomCanvas
      contentSize={effectiveSize}
      resetKey={src}
      surfaceClassName="bg-canvas"
      allowCheckerboard
      copyLabel={
        kind === 'svg'
          ? t('artifacts.canvas.copyPng')
          : t('artifacts.canvas.copyImage')
      }
      onCopyImage={handleCopyImage}
      onExportSvg={kind === 'svg' ? handleExportSvg : undefined}
      onExportPng={
        kind === 'svg' && resolveSvgText ? handleExportPng : undefined
      }
      onSaveAs={kind === 'image' && token ? handleSaveAs : undefined}
      ariaLabel={title}
      dataAttributes={dataAttributes}
    >
      <img
        key={src}
        src={src}
        alt={title}
        draggable={false}
        onLoad={onImageLoad}
        style={
          effectiveSize
            ? { width: effectiveSize.width, height: effectiveSize.height }
            : undefined
        }
        className="block max-w-none max-h-none select-none rounded-inner"
      />
    </PanZoomCanvas>
  )
}
