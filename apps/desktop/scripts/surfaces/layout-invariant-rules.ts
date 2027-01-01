/**
 * Pure bounding-box geometry evaluators for Vela Desktop's bilingual
 * layout-invariant verification gate (zero browser / DOM dependencies).
 *
 * Enforces four structural UI invariants:
 *  (a) zero sibling label bounding-box overlap (`ThinkingSlider`, segmented controls, chips)
 *  (b) zero unintended horizontal overflow, clipped controls, or unstacked narrow adaptive rows
 *  (c) minimum description-column width floor (`>= 300px`) inside narrow modals (`<= 560px`)
 *  (d) inline pill optical vertical midline alignment (`<= 1.0px`) against adjacent text
 */

export type RectBox = {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

type SiblingLabelItem = {
  label: string
  rect: RectBox
}

export type SiblingLabelGroupSnapshot = {
  groupLabel: string
  items: SiblingLabelItem[]
  /** Optional minimum positive clearance between same-row siblings (`px`). */
  minGapPx?: number
}

export type ClippedControlCandidate = {
  label: string
  rect: RectBox
  /** True when nested inside a vertically scrollable ancestor (check horizontal clipping only). */
  inVerticalScroll?: boolean
}

export type ContainerGeometrySnapshot = {
  label: string
  scrollWidth: number
  clientWidth: number
  scrollHeight: number
  clientHeight: number
  rect: RectBox
  /** True when the container intentionally embeds horizontally scrollable content (e.g. `<pre>` / table). */
  allowsHorizontalScroll?: boolean
  controls: ClippedControlCandidate[]
  /** Present on `[data-adaptive-row]` containers to verify `@container (width <= 520px)` stacking. */
  adaptiveRow?: {
    mainRect: RectBox
    actionsRect: RectBox
  }
}

export type NarrowModalDescriptionSnapshot = {
  modalLabel: string
  modalWidth: number
  descriptionLabel: string
  descriptionWidth: number
}

export type InlinePillAlignmentSnapshot = {
  pillLabel: string
  pillRect: RectBox
  beforeRect: RectBox | null
  afterRect: RectBox | null
}

export type SurfaceLayoutSnapshot = {
  siblingGroups: SiblingLabelGroupSnapshot[]
  containers: ContainerGeometrySnapshot[]
  narrowModalDescriptions: NarrowModalDescriptionSnapshot[]
  inlinePills: InlinePillAlignmentSnapshot[]
}

export type LayoutAuditContext = {
  surface: string
  locale: string
  viewport: string
}

type LayoutInvariantRule =
  | 'sibling-overlap'
  | 'horizontal-overflow'
  | 'clipped-control'
  | 'adaptive-row-unstacked'
  | 'narrow-modal-desc-width'
  | 'inline-pill-alignment'

export type LayoutInvariantViolation = {
  rule: LayoutInvariantRule
  surface: string
  locale: string
  viewport: string
  detail: string
}

export interface LayoutInvariantOptions {
  /** Subpixel overlap tolerance when checking zero sibling overlap (`px`). */
  overlapTolerancePx?: number
  /** Maximum tolerated unintended horizontal overflow (`scrollWidth - clientWidth`, `px`). */
  maxHorizontalOverflowPx?: number
  /** Edge clipping tolerance for interactive controls inside a container (`px`). */
  clipTolerancePx?: number
  /** Container width threshold below which `[data-adaptive-row]` must stack vertically (`px`). */
  adaptiveStackBreakpointPx?: number
  /** Upper modal width threshold considered a narrow modal (`px`). */
  narrowModalMaxWidthPx?: number
  /** Minimum acceptable description-column width inside a narrow modal (`px`). */
  minNarrowModalDescriptionWidthPx?: number
  /** Maximum tolerated inline pill vertical midline offset against adjacent text (`px`). */
  maxInlinePillMidlineDeltaPx?: number
}

const DEFAULT_LAYOUT_INVARIANT_OPTIONS: Required<LayoutInvariantOptions> = {
  overlapTolerancePx: 0.5,
  maxHorizontalOverflowPx: 1,
  clipTolerancePx: 1.5,
  adaptiveStackBreakpointPx: 520,
  narrowModalMaxWidthPx: 560,
  minNarrowModalDescriptionWidthPx: 300,
  maxInlinePillMidlineDeltaPx: 1.0,
}

function resolveOptions(
  opts?: LayoutInvariantOptions,
): Required<LayoutInvariantOptions> {
  return { ...DEFAULT_LAYOUT_INVARIANT_OPTIONS, ...opts }
}

function makeViolation(
  ctx: LayoutAuditContext,
  rule: LayoutInvariantRule,
  detail: string,
): LayoutInvariantViolation {
  return {
    rule,
    surface: ctx.surface,
    locale: ctx.locale,
    viewport: ctx.viewport,
    detail,
  }
}

/**
 * Rule (a): verifies zero horizontal bounding-box overlap among sibling labels/chips
 * sharing a visual row (multi-row wrapped groups only compare items on the same row).
 */
export function checkSiblingLabelOverlaps(
  group: SiblingLabelGroupSnapshot,
  ctx: LayoutAuditContext,
  opts?: LayoutInvariantOptions,
): LayoutInvariantViolation[] {
  const { overlapTolerancePx } = resolveOptions(opts)
  const minGap = group.minGapPx ?? 0
  const violations: LayoutInvariantViolation[] = []
  const items = group.items
    .filter((item) => item.rect.width > 0 && item.rect.height > 0)
    .slice()
    .sort((a, b) => a.rect.left - b.rect.left || a.rect.top - b.rect.top)

  for (let i = 0; i < items.length; i++) {
    const a = items[i]!
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]!
      if (b.rect.left >= a.rect.right + minGap + 1) break
      const verticalOverlap =
        Math.min(a.rect.bottom, b.rect.bottom) -
        Math.max(a.rect.top, b.rect.top)
      if (verticalOverlap <= 2) continue
      const gap = b.rect.left - a.rect.right
      const requiredGap =
        minGap > 0 ? minGap - overlapTolerancePx : -overlapTolerancePx
      if (gap < requiredGap) {
        violations.push(
          makeViolation(
            ctx,
            'sibling-overlap',
            `${group.groupLabel}: "${a.label}" (right=${a.rect.right.toFixed(1)}) overlaps/crowds "${b.label}" (left=${b.rect.left.toFixed(1)}, gap=${gap.toFixed(1)}px)`,
          ),
        )
      }
    }
  }
  return violations
}

/**
 * Rule (b): verifies zero unintended horizontal overflow, zero clipped interactive
 * controls inside modals/popovers, and vertical stacking for narrow `[data-adaptive-row]`s.
 */
export function checkContainerOverflowAndClipping(
  container: ContainerGeometrySnapshot,
  ctx: LayoutAuditContext,
  opts?: LayoutInvariantOptions,
): LayoutInvariantViolation[] {
  const {
    maxHorizontalOverflowPx,
    clipTolerancePx,
    adaptiveStackBreakpointPx,
  } = resolveOptions(opts)
  const violations: LayoutInvariantViolation[] = []

  const overflowPx = container.scrollWidth - container.clientWidth
  if (
    !container.allowsHorizontalScroll &&
    container.clientWidth > 0 &&
    overflowPx > maxHorizontalOverflowPx
  ) {
    violations.push(
      makeViolation(
        ctx,
        'horizontal-overflow',
        `${container.label}: horizontal overflow ${overflowPx.toFixed(1)}px (scrollWidth=${container.scrollWidth}, clientWidth=${container.clientWidth})`,
      ),
    )
  }

  const verticallyScrollable =
    container.scrollHeight > container.clientHeight + 2
  for (const ctrl of container.controls) {
    if (ctrl.rect.width <= 0 || ctrl.rect.height <= 0) continue
    if (
      verticallyScrollable &&
      (ctrl.rect.bottom <= container.rect.top + 1 ||
        ctrl.rect.top >= container.rect.bottom - 1)
    ) {
      continue
    }
    const clippedLeft = ctrl.rect.left < container.rect.left - clipTolerancePx
    const clippedRight =
      ctrl.rect.right > container.rect.right + clipTolerancePx
    const skipVerticalClip =
      verticallyScrollable || Boolean(ctrl.inVerticalScroll)
    const clippedTop =
      !skipVerticalClip && ctrl.rect.top < container.rect.top - clipTolerancePx
    const clippedBottom =
      !skipVerticalClip &&
      ctrl.rect.bottom > container.rect.bottom + clipTolerancePx
    if (clippedLeft || clippedRight || clippedTop || clippedBottom) {
      violations.push(
        makeViolation(
          ctx,
          'clipped-control',
          `${container.label}: control "${ctrl.label}" [${ctrl.rect.left.toFixed(1)}, ${ctrl.rect.top.toFixed(1)}, ${ctrl.rect.right.toFixed(1)}, ${ctrl.rect.bottom.toFixed(1)}] clipped outside container [${container.rect.left.toFixed(1)}, ${container.rect.top.toFixed(1)}, ${container.rect.right.toFixed(1)}, ${container.rect.bottom.toFixed(1)}]`,
        ),
      )
    }
  }

  if (
    container.adaptiveRow &&
    container.rect.width > 0 &&
    container.rect.width <= adaptiveStackBreakpointPx
  ) {
    const { mainRect, actionsRect } = container.adaptiveRow
    if (actionsRect.top < mainRect.bottom - 1) {
      violations.push(
        makeViolation(
          ctx,
          'adaptive-row-unstacked',
          `${container.label}: narrow adaptive row (${container.rect.width.toFixed(1)}px <= ${adaptiveStackBreakpointPx}px) kept actions (top=${actionsRect.top.toFixed(1)}) beside main content (bottom=${mainRect.bottom.toFixed(1)})`,
        ),
      )
    }
  }

  return violations
}

/**
 * Rule (c): verifies description columns inside narrow modals (`<= 560px`) keep
 * at least the minimum comfortable reading width (`>= 300px`).
 */
export function checkNarrowModalDescriptionFloor(
  entry: NarrowModalDescriptionSnapshot,
  ctx: LayoutAuditContext,
  opts?: LayoutInvariantOptions,
): LayoutInvariantViolation[] {
  const { narrowModalMaxWidthPx, minNarrowModalDescriptionWidthPx } =
    resolveOptions(opts)
  if (
    entry.modalWidth <= 0 ||
    entry.modalWidth > narrowModalMaxWidthPx ||
    entry.modalWidth < minNarrowModalDescriptionWidthPx + 40
  ) {
    return []
  }
  if (entry.descriptionWidth < minNarrowModalDescriptionWidthPx) {
    return [
      makeViolation(
        ctx,
        'narrow-modal-desc-width',
        `${entry.modalLabel} (${entry.modalWidth.toFixed(1)}px): description "${entry.descriptionLabel}" squeezed to ${entry.descriptionWidth.toFixed(1)}px (< ${minNarrowModalDescriptionWidthPx}px floor)`,
      ),
    ]
  }
  return []
}

export type InlinePillAlignmentResult = {
  pillCenterY: number
  beforeCenterY: number | null
  afterCenterY: number | null
  textCenterY: number | null
  deltaY: number | null
  sameLine: boolean
  violations: LayoutInvariantViolation[]
}

/**
 * Rule (d): verifies inline pill vertical midline stays optically aligned
 * (`|pillCenterY - textCenterY| <= 1.0px`) with same-line adjacent text.
 */
export function checkInlinePillMidlineAlignment(
  entry: InlinePillAlignmentSnapshot,
  ctx: LayoutAuditContext,
  opts?: LayoutInvariantOptions,
): InlinePillAlignmentResult {
  const { maxInlinePillMidlineDeltaPx } = resolveOptions(opts)
  const pillCenterY = (entry.pillRect.top + entry.pillRect.bottom) / 2
  const beforeCenterY = entry.beforeRect
    ? (entry.beforeRect.top + entry.beforeRect.bottom) / 2
    : null
  const afterCenterY = entry.afterRect
    ? (entry.afterRect.top + entry.afterRect.bottom) / 2
    : null

  const beforeSameLine =
    beforeCenterY !== null && Math.abs(pillCenterY - beforeCenterY) < 8
  const afterSameLine =
    afterCenterY !== null && Math.abs(pillCenterY - afterCenterY) < 8

  const sameLineCenters: number[] = []
  if (beforeSameLine && beforeCenterY !== null) {
    sameLineCenters.push(beforeCenterY)
  }
  if (afterSameLine && afterCenterY !== null) {
    sameLineCenters.push(afterCenterY)
  }

  const violations: LayoutInvariantViolation[] = []
  const hasAdjacent = beforeCenterY !== null || afterCenterY !== null
  if (hasAdjacent && sameLineCenters.length === 0) {
    violations.push(
      makeViolation(
        ctx,
        'inline-pill-alignment',
        `Inline pill "${entry.pillLabel}" broke onto its own line (pillCenterY=${pillCenterY.toFixed(2)}, beforeCenterY=${beforeCenterY?.toFixed(2) ?? 'n/a'}, afterCenterY=${afterCenterY?.toFixed(2) ?? 'n/a'})`,
      ),
    )
    return {
      pillCenterY: Number(pillCenterY.toFixed(2)),
      beforeCenterY:
        beforeCenterY === null ? null : Number(beforeCenterY.toFixed(2)),
      afterCenterY:
        afterCenterY === null ? null : Number(afterCenterY.toFixed(2)),
      textCenterY: null,
      deltaY: null,
      sameLine: false,
      violations,
    }
  }

  if (sameLineCenters.length === 0) {
    return {
      pillCenterY: Number(pillCenterY.toFixed(2)),
      beforeCenterY: null,
      afterCenterY: null,
      textCenterY: null,
      deltaY: null,
      sameLine: true,
      violations,
    }
  }

  const textCenterY =
    sameLineCenters.reduce((sum, y) => sum + y, 0) / sameLineCenters.length
  const deltaY = pillCenterY - textCenterY
  if (Math.abs(deltaY) > maxInlinePillMidlineDeltaPx) {
    violations.push(
      makeViolation(
        ctx,
        'inline-pill-alignment',
        `Inline pill "${entry.pillLabel}" vertical midline offset ${deltaY.toFixed(2)}px exceeded ${maxInlinePillMidlineDeltaPx.toFixed(1)}px tolerance (pillCenterY=${pillCenterY.toFixed(2)}, textCenterY=${textCenterY.toFixed(2)})`,
      ),
    )
  }

  return {
    pillCenterY: Number(pillCenterY.toFixed(2)),
    beforeCenterY:
      beforeCenterY === null ? null : Number(beforeCenterY.toFixed(2)),
    afterCenterY:
      afterCenterY === null ? null : Number(afterCenterY.toFixed(2)),
    textCenterY: Number(textCenterY.toFixed(2)),
    deltaY: Number(deltaY.toFixed(2)),
    sameLine: true,
    violations,
  }
}

export type LayoutInvariantEvaluation = {
  violations: LayoutInvariantViolation[]
  counts: {
    siblingGroups: number
    containers: number
    narrowModalDescriptions: number
    inlinePills: number
  }
}

/** Runs all four layout-invariant rules against a captured surface geometry snapshot. */
export function evaluateLayoutInvariants(
  snapshot: SurfaceLayoutSnapshot,
  ctx: LayoutAuditContext,
  opts?: LayoutInvariantOptions,
): LayoutInvariantEvaluation {
  const violations: LayoutInvariantViolation[] = []
  for (const group of snapshot.siblingGroups) {
    violations.push(...checkSiblingLabelOverlaps(group, ctx, opts))
  }
  for (const container of snapshot.containers) {
    violations.push(...checkContainerOverflowAndClipping(container, ctx, opts))
  }
  for (const desc of snapshot.narrowModalDescriptions) {
    violations.push(...checkNarrowModalDescriptionFloor(desc, ctx, opts))
  }
  for (const pill of snapshot.inlinePills) {
    violations.push(
      ...checkInlinePillMidlineAlignment(pill, ctx, opts).violations,
    )
  }
  return {
    violations,
    counts: {
      siblingGroups: snapshot.siblingGroups.length,
      containers: snapshot.containers.length,
      narrowModalDescriptions: snapshot.narrowModalDescriptions.length,
      inlinePills: snapshot.inlinePills.length,
    },
  }
}
