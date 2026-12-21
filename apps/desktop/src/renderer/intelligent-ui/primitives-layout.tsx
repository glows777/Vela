/**
 * Layout (4) and Information (5) native Vela Intelligent UI primitives:
 * `Stack`, `Row`, `Grid`, `Divider`, `Card`, `Heading`, `Text`, `Metric`, `Badge`.
 */

import type { ReactNode } from 'react'
import { cn } from '../ui/cn.ts'
import {
  BADGE_TONE_CLASS,
  CARD_PADDING_CLASS,
  CARD_TONE_CLASS,
  DELTA_TONE_CLASS,
  GAP_CLASS,
  readBoolean,
  readDisplayString,
  readFiniteNumber,
  readGap,
  readString,
  readTone,
  TEXT_TONE_CLASS,
  type VelaUiProps,
} from './tokens.ts'

const ALIGN_CLASS: Readonly<Record<string, string>> = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  baseline: 'items-baseline',
  stretch: 'items-stretch',
}

const JUSTIFY_CLASS: Readonly<Record<string, string>> = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  between: 'justify-between',
}

const GRID_COLS_CLASS: Readonly<Record<number, string>> = {
  1: 'grid-cols-1',
  2: 'grid-cols-1 sm:grid-cols-2',
  3: 'grid-cols-1 sm:grid-cols-2 md:grid-cols-3',
  4: 'grid-cols-2 md:grid-cols-4',
}

const TEXT_SIZE_CLASS: Readonly<Record<string, string>> = {
  xs: 'text-[length:calc(var(--vela-chat-text-size)-2.5px)]',
  sm: 'text-[length:calc(var(--vela-chat-text-size)-1.5px)]',
  md: 'text-[length:calc(var(--vela-chat-text-size)-0.5px)]',
  lg: 'text-[length:calc(var(--vela-chat-text-size)+1px)]',
}

const TEXT_WEIGHT_CLASS: Readonly<Record<string, string>> = {
  normal: 'font-normal',
  medium: 'font-medium',
  semibold: 'font-semibold',
}

export function VelaStack({
  props,
  children,
}: {
  props: VelaUiProps
  children: ReactNode
}) {
  const gap = readGap(props.gap, 'md')
  const align = ALIGN_CLASS[readString(props.align) ?? '']
  const justify = JUSTIFY_CLASS[readString(props.justify) ?? '']
  return (
    <div
      data-vela-ui="Stack"
      className={cn('flex flex-col min-w-0', GAP_CLASS[gap], align, justify)}
    >
      {children}
    </div>
  )
}

export function VelaRow({
  props,
  children,
}: {
  props: VelaUiProps
  children: ReactNode
}) {
  const gap = readGap(props.gap, 'sm')
  const align =
    ALIGN_CLASS[readString(props.align) ?? 'center'] ?? 'items-center'
  const justify = JUSTIFY_CLASS[readString(props.justify) ?? '']
  const wrap = readBoolean(props.wrap, false)
  return (
    <div
      data-vela-ui="Row"
      className={cn(
        'flex flex-row min-w-0',
        GAP_CLASS[gap],
        align,
        justify,
        wrap && 'flex-wrap',
      )}
    >
      {children}
    </div>
  )
}

export function VelaGrid({
  props,
  children,
}: {
  props: VelaUiProps
  children: ReactNode
}) {
  const rawCols = Math.round(readFiniteNumber(props.cols) ?? 2)
  const cols = Math.max(1, Math.min(4, rawCols))
  const gap = readGap(props.gap, 'sm')
  return (
    <div
      data-vela-ui="Grid"
      data-cols={cols}
      className={cn('grid min-w-0', GRID_COLS_CLASS[cols], GAP_CLASS[gap])}
    >
      {children}
    </div>
  )
}

export function VelaDivider({ props }: { props: VelaUiProps }) {
  const label = readString(props.label)
  if (!label) {
    return (
      <hr
        data-vela-ui="Divider"
        className="my-0.5 h-px w-full border-0 bg-hairline"
      />
    )
  }
  return (
    <div
      data-vela-ui="Divider"
      className="my-1 flex items-center gap-2.5 text-[11px] font-medium text-subtle select-none"
    >
      <hr className="h-px flex-1 border-0 bg-hairline" />
      <span>{label}</span>
      <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
    </div>
  )
}

export function VelaCard({
  props,
  children,
}: {
  props: VelaUiProps
  children: ReactNode
}) {
  const title = readString(props.title)
  const subtitle = readString(props.subtitle)
  const tone = readTone(props.tone, 'neutral')
  const padding = readGap(props.padding, 'md')
  return (
    <section
      data-vela-ui="Card"
      data-tone={tone}
      className={cn(
        'min-w-0 rounded-sidebar border',
        CARD_TONE_CLASS[tone],
        CARD_PADDING_CLASS[padding],
      )}
    >
      {title || subtitle ? (
        <header className="mb-2.5 flex items-baseline justify-between gap-2 flex-wrap">
          {title ? (
            <h4 className="m-0 text-[length:calc(var(--vela-chat-text-size)-0.5px)] font-semibold tracking-[-0.012em] text-ink">
              {title}
            </h4>
          ) : null}
          {subtitle ? (
            <span className="text-[length:calc(var(--vela-chat-text-size)-2px)] text-subtle">
              {subtitle}
            </span>
          ) : null}
        </header>
      ) : null}
      {children}
    </section>
  )
}

export function VelaHeading({
  props,
  children,
}: {
  props: VelaUiProps
  children: ReactNode
}) {
  const rawLevel = Math.round(readFiniteNumber(props.level) ?? 2)
  const level =
    rawLevel === 1 || rawLevel === 2 || rawLevel === 3 ? rawLevel : 2
  const tone = readTone(props.tone, 'neutral')
  const content = children ?? readString(props.text)
  const sizeClass =
    level === 1
      ? 'text-[length:calc(var(--vela-chat-text-size)+4px)] tracking-[-0.02em]'
      : level === 2
        ? 'text-[length:calc(var(--vela-chat-text-size)+1.5px)] tracking-[-0.015em]'
        : 'text-[length:var(--vela-chat-text-size)] tracking-[-0.01em]'
  const classes = cn(
    'm-0 font-semibold leading-[1.35] select-text',
    sizeClass,
    TEXT_TONE_CLASS[tone],
  )
  if (level === 1) {
    return (
      <h2 data-vela-ui="Heading" data-level={1} className={classes}>
        {content}
      </h2>
    )
  }
  if (level === 3) {
    return (
      <h4 data-vela-ui="Heading" data-level={3} className={classes}>
        {content}
      </h4>
    )
  }
  return (
    <h3 data-vela-ui="Heading" data-level={2} className={classes}>
      {content}
    </h3>
  )
}

export function VelaText({
  props,
  children,
}: {
  props: VelaUiProps
  children: ReactNode
}) {
  const tone = readTone(props.tone, 'neutral')
  const mono = readBoolean(props.mono, false)
  const size =
    TEXT_SIZE_CLASS[readString(props.size) ?? 'md'] ?? TEXT_SIZE_CLASS.md
  const weight = TEXT_WEIGHT_CLASS[readString(props.weight) ?? '']
  const content = children ?? readString(props.text)
  return (
    <p
      data-vela-ui="Text"
      data-tone={tone}
      className={cn(
        'm-0 leading-[1.55] select-text',
        size,
        weight,
        mono && 'font-mono tabular-nums',
        TEXT_TONE_CLASS[tone],
      )}
    >
      {content}
    </p>
  )
}

export function VelaMetric({ props }: { props: VelaUiProps }) {
  const label = readString(props.label) ?? ''
  const value = readDisplayString(props.value) ?? '—'
  const delta = readDisplayString(props.delta)
  const caption = readString(props.caption)
  const tone = readTone(props.tone, 'neutral')
  return (
    <div
      data-vela-ui="Metric"
      data-tone={tone}
      className="flex min-w-0 flex-col gap-1 rounded-paper border border-paper-edge bg-paper px-[13px] py-[11px]"
    >
      <span className="truncate text-[11.5px] text-subtle">{label}</span>
      <div className="flex flex-wrap items-baseline gap-[7px]">
        <span className="text-[length:calc(var(--vela-chat-text-size)+6px)] leading-[1.15] font-semibold tracking-[-0.025em] text-ink tabular-nums select-text">
          {value}
        </span>
        {delta ? (
          <span
            className={cn(
              'font-mono text-[11px] font-semibold tabular-nums',
              DELTA_TONE_CLASS[tone],
            )}
          >
            {delta}
          </span>
        ) : null}
      </div>
      {caption ? (
        <span className="text-[11px] text-subtle">{caption}</span>
      ) : null}
    </div>
  )
}

export function VelaBadge({
  props,
  children,
}: {
  props: VelaUiProps
  children: ReactNode
}) {
  const tone = readTone(props.tone, 'neutral')
  const content = children ?? readString(props.label)
  return (
    <span
      data-vela-ui="Badge"
      data-tone={tone}
      className={cn(
        'inline-flex items-center gap-1 rounded-[var(--vela-radius-pill)] px-2 py-0.5 text-[11px] leading-[1.35] font-semibold whitespace-nowrap tabular-nums',
        BADGE_TONE_CLASS[tone],
      )}
    >
      {content}
    </span>
  )
}
