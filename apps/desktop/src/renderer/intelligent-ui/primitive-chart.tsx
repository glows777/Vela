/**
 * Lightweight pure-SVG `Chart` primitive (`bar | line | area | sparkline`) with
 * smooth 220ms transitions, semantic token colors, reference lines, and interactive
 * hover readouts. Zero external chart library dependencies.
 */

import { useState } from 'react'
import type { I18nFormatters, TranslateFn } from '../../shared/i18n/index.ts'
import {
  isVelaUiSvgColor,
  isVelaUiTone,
  type VelaUiPropValue,
  type VelaUiSvgColor,
  type VelaUiTone,
} from '../../shared/intelligent-ui/types.ts'
import { useI18n } from '../i18n.tsx'
import {
  CHART_SERIES_COLORS,
  readArray,
  readBoolean,
  readDisplayString,
  readFiniteNumber,
  readRecord,
  readString,
  SVG_COLOR_VAR,
  toneToSvgColor,
  type VelaUiProps,
} from './tokens.ts'

type ChartKind = 'bar' | 'line' | 'area' | 'sparkline'

interface NormalizedSeries {
  id: string
  key: string
  label: string
  colorVar: string
}

interface NormalizedRefLine {
  value: number
  label?: string
  colorVar: string
}

function resolveSeriesColor(
  color: unknown,
  tone: unknown,
  index: number,
): string {
  if (isVelaUiSvgColor(color) && color !== 'none') {
    return SVG_COLOR_VAR[color]
  }
  if (isVelaUiTone(tone)) {
    return SVG_COLOR_VAR[toneToSvgColor(tone)]
  }
  const fallback: VelaUiSvgColor =
    CHART_SERIES_COLORS[index % CHART_SERIES_COLORS.length] ?? 'chart1'
  return SVG_COLOR_VAR[fallback]
}

function normalizeSeries(
  rawSeries: readonly VelaUiPropValue[],
  yKey: string | undefined,
  xKey: string,
  rows: readonly Readonly<Record<string, VelaUiPropValue>>[],
): NormalizedSeries[] {
  const out: NormalizedSeries[] = []
  for (let i = 0; i < rawSeries.length; i++) {
    const item = rawSeries[i]
    if (typeof item === 'string' && item.trim()) {
      out.push({
        id: `s:${i}:${item}`,
        key: item,
        label: item,
        colorVar: resolveSeriesColor(undefined, undefined, i),
      })
      continue
    }
    const rec = readRecord(item)
    const key = readString(rec?.key)
    if (!key) continue
    out.push({
      id: `s:${i}:${key}`,
      key,
      label: readString(rec?.label) ?? key,
      colorVar: resolveSeriesColor(rec?.color, rec?.tone, i),
    })
  }
  if (out.length > 0) return out.slice(0, 4)

  if (yKey) {
    return [
      {
        id: `s:0:${yKey}`,
        key: yKey,
        label: yKey,
        colorVar: resolveSeriesColor(undefined, undefined, 0),
      },
    ]
  }

  const sample = rows[0]
  if (!sample) return []
  const inferred: NormalizedSeries[] = []
  for (const [k, v] of Object.entries(sample)) {
    if (k === xKey) continue
    if (typeof v === 'number' && Number.isFinite(v)) {
      inferred.push({
        id: `s:${inferred.length}:${k}`,
        key: k,
        label: k,
        colorVar: resolveSeriesColor(undefined, undefined, inferred.length),
      })
    }
    if (inferred.length >= 4) break
  }
  return inferred
}

function normalizeRefLines(props: VelaUiProps): NormalizedRefLine[] {
  const rawList: VelaUiPropValue[] = []
  if (props.referenceLine !== undefined) rawList.push(props.referenceLine)
  for (const item of readArray(props.referenceLines)) rawList.push(item)

  const lines: NormalizedRefLine[] = []
  for (const item of rawList) {
    const rec = readRecord(item)
    const value = readFiniteNumber(rec?.value)
    if (value === undefined) continue
    const tone: VelaUiTone = isVelaUiTone(rec?.tone) ? rec.tone : 'positive'
    lines.push({
      value,
      label: readString(rec?.label),
      colorVar: SVG_COLOR_VAR[toneToSvgColor(tone)],
    })
  }
  return lines
}

function inferXKey(
  explicit: string | undefined,
  rows: readonly Readonly<Record<string, VelaUiPropValue>>[],
): string {
  if (explicit) return explicit
  const first = rows[0]
  if (!first) return 'label'
  if ('label' in first) return 'label'
  if ('x' in first) return 'x'
  if ('name' in first) return 'name'
  for (const [k, v] of Object.entries(first)) {
    if (typeof v === 'string') return k
  }
  return 'label'
}

function formatAxisNumber(n: number, fmt: I18nFormatters): string {
  const abs = Math.abs(n)
  if (abs >= 1_000_000) {
    return fmt.number(n, { notation: 'compact', maximumFractionDigits: 1 })
  }
  if (abs >= 10_000) {
    return fmt.number(n, { notation: 'compact', maximumFractionDigits: 0 })
  }
  if (abs >= 1_000) {
    return fmt.number(n, { notation: 'compact', maximumFractionDigits: 1 })
  }
  if (Number.isInteger(n)) return fmt.number(n)
  return fmt.number(n, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })
}

function formatDatumNumber(n: number, fmt: I18nFormatters): string {
  if (!Number.isFinite(n)) return '—'
  if (Number.isInteger(n)) return fmt.number(n)
  return fmt.number(n, { maximumFractionDigits: 2 })
}

function localizeChartKind(kind: ChartKind, t: TranslateFn): string {
  switch (kind) {
    case 'bar':
      return t('artifacts.iui.chart.kind.bar')
    case 'line':
      return t('artifacts.iui.chart.kind.line')
    case 'area':
      return t('artifacts.iui.chart.kind.area')
    case 'sparkline':
      return t('artifacts.iui.chart.kind.sparkline')
  }
}

export function VelaChart({ props }: { props: VelaUiProps }) {
  const { t, fmt } = useI18n()
  const rawType = readString(props.type)
  const kind: ChartKind =
    rawType === 'bar' ||
    rawType === 'line' ||
    rawType === 'area' ||
    rawType === 'sparkline'
      ? rawType
      : 'bar'

  const rows: Readonly<Record<string, VelaUiPropValue>>[] = []
  for (const entry of readArray(props.data)) {
    const rec = readRecord(entry)
    if (rec) rows.push(rec)
  }

  const xKey = inferXKey(readString(props.xKey), rows)
  const series = normalizeSeries(
    readArray(props.series),
    readString(props.yKey),
    xKey,
    rows,
  )
  const refLines = normalizeRefLines(props)
  const interactive = readBoolean(props.interactive, kind !== 'sparkline')
  const showValues = readBoolean(props.showValues, false)
  const defaultHeight = kind === 'sparkline' ? 48 : 164
  const height = Math.max(
    44,
    Math.min(360, Math.round(readFiniteNumber(props.height) ?? defaultHeight)),
  )

  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)

  if (rows.length === 0 || series.length === 0) {
    return (
      <div
        data-vela-ui="Chart"
        data-chart-type={kind}
        className="rounded-paper border border-hairline bg-surface-subtle px-3 py-4 text-center text-[length:var(--vela-text-xs)] text-subtle"
      >
        {t('artifacts.iui.chart.empty')}
      </div>
    )
  }

  const values: number[] = []
  for (const row of rows) {
    for (const s of series) {
      const v = readFiniteNumber(row[s.key])
      if (v !== undefined) values.push(v)
    }
  }
  for (const ref of refLines) values.push(ref.value)

  const rawMin = values.length > 0 ? Math.min(...values) : 0
  const rawMax = values.length > 0 ? Math.max(...values) : 1

  let minY: number
  let maxY: number
  if (kind === 'sparkline') {
    minY = rawMin
    maxY = rawMax
    if (minY === maxY) {
      minY -= 1
      maxY += 1
    }
  } else {
    minY = rawMin >= 0 ? 0 : rawMin * 1.12
    maxY = rawMax <= 0 ? 0 : rawMax * 1.12
    if (minY === maxY) {
      maxY = minY + 1
    }
  }
  const spanY = maxY - minY

  const viewW = 580
  const padLeft = kind === 'sparkline' ? 6 : 42
  const padRight = kind === 'sparkline' ? 6 : 14
  const padTop = kind === 'sparkline' ? 6 : 16
  const padBottom = kind === 'sparkline' ? 6 : 24
  const plotW = viewW - padLeft - padRight
  const plotH = Math.max(24, height - padTop - padBottom)
  const baseY = padTop + plotH

  const mapY = (val: number): number => {
    const clamped = Math.max(minY, Math.min(maxY, val))
    return padTop + plotH - ((clamped - minY) / spanY) * plotH
  }
  const zeroY = mapY(0)

  const pointX = (index: number): number => {
    if (rows.length === 1) return padLeft + plotW / 2
    if (kind === 'bar') {
      const step = plotW / rows.length
      return padLeft + step * index + step / 2
    }
    return padLeft + (index / (rows.length - 1)) * plotW
  }

  const activeRow =
    interactive && hoveredIndex !== null && hoveredIndex < rows.length
      ? rows[hoveredIndex]
      : undefined
  const activeLabel = activeRow
    ? (readDisplayString(activeRow[xKey]) ?? `#${(hoveredIndex ?? 0) + 1}`)
    : undefined

  const gridTicks =
    kind === 'sparkline'
      ? []
      : [
          { id: 'min', val: minY, y: mapY(minY) },
          { id: 'mid', val: minY + spanY * 0.5, y: mapY(minY + spanY * 0.5) },
          { id: 'max', val: maxY, y: mapY(maxY) },
        ]

  const keyedRefLines = refLines.map((ref, pos) => ({
    ...ref,
    id: `ref:${pos}:${ref.value}:${ref.label ?? ''}`,
  }))

  const keyedRows = rows.map((row, rowIdx) => ({
    id: `pt:${rowIdx}:${readDisplayString(row[xKey]) ?? ''}`,
    row,
    rowIdx,
    xLabel: readDisplayString(row[xKey]) ?? String(rowIdx + 1),
  }))

  return (
    <div
      data-vela-ui="Chart"
      data-chart-type={kind}
      className="min-w-0 flex flex-col gap-2"
    >
      {kind !== 'sparkline' && (series.length > 1 || interactive) ? (
        <div className="flex min-h-[18px] flex-wrap items-center justify-between gap-2 text-[11px] text-muted select-none">
          <div className="flex flex-wrap items-center gap-3">
            {series.map((s) => (
              <span key={s.id} className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block size-2 rounded-full"
                  style={{ backgroundColor: s.colorVar }}
                  aria-hidden="true"
                />
                <span>{s.label}</span>
              </span>
            ))}
          </div>
          {activeRow ? (
            <div
              data-chart-readout="true"
              className="inline-flex flex-wrap items-center gap-2 font-mono text-[11px] text-ink tabular-nums"
            >
              <span className="text-subtle">{activeLabel}</span>
              {series.map((s) => {
                const v = readFiniteNumber(activeRow[s.key])
                return (
                  <span key={s.id} className="font-semibold">
                    {series.length > 1 ? `${s.label}: ` : ''}
                    {v === undefined ? '—' : formatDatumNumber(v, fmt)}
                  </span>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="relative min-w-0">
        <svg
          viewBox={`0 0 ${viewW} ${height}`}
          className="block h-auto w-full max-w-full overflow-visible select-none"
          role="img"
          aria-label={
            readString(props.label) ??
            t('artifacts.iui.chart.ariaLabel', {
              kind: localizeChartKind(kind, t),
              count: rows.length,
            })
          }
        >
          {gridTicks.map((tick) => (
            <g key={tick.id}>
              <line
                x1={padLeft}
                y1={tick.y.toFixed(1)}
                x2={viewW - padRight}
                y2={tick.y.toFixed(1)}
                stroke="var(--vela-hairline)"
                strokeWidth="1"
              />
              <text
                x={padLeft - 6}
                y={(tick.y + 3).toFixed(1)}
                textAnchor="end"
                fill="var(--vela-subtle)"
                fontSize="9.5"
                fontFamily="var(--vela-family-mono)"
              >
                {formatAxisNumber(tick.val, fmt)}
              </text>
            </g>
          ))}

          {keyedRefLines.map((ref) => {
            const y = mapY(ref.value)
            return (
              <g key={ref.id}>
                <line
                  className="vela-iui-chart-ref"
                  x1={padLeft}
                  x2={viewW - padRight}
                  y1={y.toFixed(1)}
                  y2={y.toFixed(1)}
                  stroke={ref.colorVar}
                  strokeWidth="1.2"
                  strokeDasharray="4 4"
                />
                {ref.label ? (
                  <text
                    x={viewW - padRight}
                    y={(y - 4).toFixed(1)}
                    textAnchor="end"
                    fill={ref.colorVar}
                    fontSize="9.5"
                    fontFamily="var(--vela-family-mono)"
                  >
                    {ref.label}
                  </text>
                ) : null}
              </g>
            )
          })}

          {kind === 'bar'
            ? keyedRows.map(({ id: rowId, row, rowIdx }) => {
                const colW = plotW / rows.length
                const groupW = Math.min(colW * 0.72, 64 * series.length)
                const barGap = series.length > 1 ? 4 : 0
                const barW = Math.max(
                  6,
                  (groupW - barGap * (series.length - 1)) / series.length,
                )
                const groupX = padLeft + rowIdx * colW + (colW - groupW) / 2
                const rowTone = isVelaUiTone(row.tone) ? row.tone : undefined
                const isHovered = hoveredIndex === rowIdx
                return (
                  <g key={rowId}>
                    {series.map((s, sIdx) => {
                      const val = readFiniteNumber(row[s.key]) ?? 0
                      const yVal = mapY(val)
                      const yTop = Math.min(yVal, zeroY)
                      const barH = Math.max(2, Math.abs(zeroY - yVal))
                      const x = groupX + sIdx * (barW + barGap)
                      const fillVar =
                        series.length === 1 && rowTone
                          ? SVG_COLOR_VAR[toneToSvgColor(rowTone)]
                          : s.colorVar
                      return (
                        <g key={`${s.id}:${rowId}`}>
                          <rect
                            className="vela-iui-chart-bar"
                            x={x.toFixed(1)}
                            y={yTop.toFixed(1)}
                            width={barW.toFixed(1)}
                            height={barH.toFixed(1)}
                            rx="4"
                            fill={fillVar}
                            opacity={isHovered ? 1 : 0.86}
                          />
                          {showValues || isHovered ? (
                            <text
                              x={(x + barW / 2).toFixed(1)}
                              y={(yTop - 5).toFixed(1)}
                              textAnchor="middle"
                              fill="var(--vela-subtle)"
                              fontSize="9.5"
                              fontFamily="var(--vela-family-mono)"
                            >
                              {formatAxisNumber(val, fmt)}
                            </text>
                          ) : null}
                        </g>
                      )
                    })}
                  </g>
                )
              })
            : series.map((s) => {
                const coords = keyedRows.map(({ id: rowId, row, rowIdx }) => ({
                  id: `${s.id}:${rowId}`,
                  x: pointX(rowIdx),
                  y: mapY(readFiniteNumber(row[s.key]) ?? minY),
                  idx: rowIdx,
                }))
                const linePath = coords
                  .map(
                    (pt, i) =>
                      `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`,
                  )
                  .join(' ')
                const firstPt = coords[0]!
                const lastPt = coords[coords.length - 1]!
                const areaPath = `${linePath} L ${lastPt.x.toFixed(1)} ${baseY.toFixed(1)} L ${firstPt.x.toFixed(1)} ${baseY.toFixed(1)} Z`

                return (
                  <g key={s.id}>
                    {kind === 'area' || kind === 'sparkline' ? (
                      <path
                        d={areaPath}
                        fill={s.colorVar}
                        fillOpacity={kind === 'sparkline' ? 0.12 : 0.14}
                      />
                    ) : null}
                    <path
                      className="vela-iui-chart-line"
                      d={linePath}
                      fill="none"
                      stroke={s.colorVar}
                      strokeWidth={kind === 'sparkline' ? 1.8 : 2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    {kind === 'sparkline' ? (
                      <circle
                        cx={lastPt.x.toFixed(1)}
                        cy={lastPt.y.toFixed(1)}
                        r="2.8"
                        fill={s.colorVar}
                      />
                    ) : (
                      coords.map((pt) => (
                        <circle
                          key={pt.id}
                          cx={pt.x.toFixed(1)}
                          cy={pt.y.toFixed(1)}
                          r={hoveredIndex === pt.idx ? 4.5 : 2.8}
                          fill={
                            hoveredIndex === pt.idx
                              ? s.colorVar
                              : 'var(--vela-paper)'
                          }
                          stroke={s.colorVar}
                          strokeWidth="1.8"
                        />
                      ))
                    )}
                  </g>
                )
              })}

          {kind !== 'sparkline'
            ? keyedRows.map(({ id: rowId, rowIdx, xLabel }) => {
                const maxLabels = 10
                const step = Math.max(1, Math.ceil(rows.length / maxLabels))
                if (rowIdx % step !== 0 && rowIdx !== rows.length - 1)
                  return null
                return (
                  <text
                    key={`xlbl:${rowId}`}
                    x={pointX(rowIdx).toFixed(1)}
                    y={(height - 6).toFixed(1)}
                    textAnchor="middle"
                    fill="var(--vela-subtle)"
                    fontSize="10"
                    fontFamily="var(--vela-family-mono)"
                  >
                    {xLabel}
                  </text>
                )
              })
            : null}
        </svg>

        {interactive && kind !== 'sparkline' ? (
          <div
            className="absolute flex"
            style={{
              top: `${(padTop / height) * 100}%`,
              bottom: `${(padBottom / height) * 100}%`,
              left: `${(padLeft / viewW) * 100}%`,
              right: `${(padRight / viewW) * 100}%`,
            }}
          >
            {keyedRows.map(({ id: rowId, row, rowIdx, xLabel }) => {
              const summary = series
                .map((s) => {
                  const v = readFiniteNumber(row[s.key])
                  return `${s.label} ${v === undefined ? t('artifacts.iui.chart.none') : formatDatumNumber(v, fmt)}`
                })
                .join(', ')
              return (
                <button
                  key={`hit:${rowId}`}
                  type="button"
                  aria-label={`${xLabel}: ${summary}`}
                  onMouseEnter={() => setHoveredIndex(rowIdx)}
                  onMouseLeave={() =>
                    setHoveredIndex((prev) => (prev === rowIdx ? null : prev))
                  }
                  onFocus={() => setHoveredIndex(rowIdx)}
                  onBlur={() =>
                    setHoveredIndex((prev) => (prev === rowIdx ? null : prev))
                  }
                  className="h-full min-w-0 flex-1 border-0 bg-transparent p-0 cursor-default focus-visible:rounded-[4px] focus-visible:outline-1 focus-visible:outline-focus-ring"
                />
              )
            })}
          </div>
        ) : null}
      </div>
    </div>
  )
}
