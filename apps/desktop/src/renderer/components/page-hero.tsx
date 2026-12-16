import type { ReactNode } from 'react'
import { type Crop, HalftonePortrait } from './halftone-portrait.tsx'

const styles = {
  hero: 'flex flex-col items-center gap-1.5 text-center',
  art: 'block w-[176px] h-[140px] mb-1 text-teal',
  title:
    'm-0 text-ink text-[24px] font-bold tracking-[-0.025em] leading-[1.2] text-balance',
  meta: 'max-w-[440px] m-0 text-muted text-[length:var(--vela-text-sm)] leading-[1.5] text-pretty',
  actions: 'flex gap-2 mt-2.5',
} as const

/**
 * The top of a page in Home's voice: Vela printed in one ink, a plain-spoken headline,
 * one quiet line under it, and the page's one action.
 */
export function PageHero({
  art,
  crop,
  title,
  meta,
  children,
}: {
  art?: string
  crop?: Crop
  title: string
  meta?: ReactNode
  children?: ReactNode
}) {
  return (
    <header className={styles.hero}>
      {art ? (
        <HalftonePortrait className={styles.art} src={art} crop={crop} />
      ) : null}
      <h1 className={styles.title}>{title}</h1>
      {meta ? <p className={styles.meta}>{meta}</p> : null}
      {children ? <div className={styles.actions}>{children}</div> : null}
    </header>
  )
}
