import type { ReactNode } from 'react'
import { type Crop, HalftonePortrait } from './halftone-portrait.tsx'
import styles from './page-hero.module.css'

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
