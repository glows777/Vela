import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  checkContainerOverflowAndClipping,
  checkInlinePillMidlineAlignment,
  checkNarrowModalDescriptionFloor,
  checkSiblingLabelOverlaps,
  evaluateLayoutInvariants,
  type LayoutAuditContext,
  type RectBox,
  type SurfaceLayoutSnapshot,
} from '../scripts/verify-layout-invariants.ts'
import { AdaptiveActionRow } from '../src/renderer/ui/adaptive-action-row.tsx'
import {
  estimateDisplayWidth,
  estimateTextOverflow,
  MeasuredOverflowText,
} from '../src/renderer/ui/measured-overflow-text.tsx'

function box(
  left: number,
  top: number,
  width: number,
  height: number,
): RectBox {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  }
}

const EN_CTX: LayoutAuditContext = {
  surface: 'unit-surface',
  locale: 'en',
  viewport: 'default',
}

const ZH_CTX: LayoutAuditContext = {
  surface: 'unit-surface',
  locale: 'zh-Hans',
  viewport: 'narrow',
}

describe('AdaptiveActionRow primitive', () => {
  test('renders container-query scope, density attribute, optional actions, and footer slots', () => {
    const html = renderToStaticMarkup(
      createElement(
        AdaptiveActionRow,
        {
          id: 'row-updates',
          density: 'comfortable',
          className: 'custom-scope',
          rowClassName: 'bg-canvas',
          actions: createElement('button', { type: 'button' }, 'Install'),
          footer: createElement('div', { role: 'alert' }, 'Save drafts first.'),
        },
        createElement('div', null, 'Vela 0.18.1'),
        createElement('p', { role: 'status' }, 'Update description copy.'),
      ),
    )

    expect(html).toContain('vela-adaptive-row-scope')
    expect(html).toContain('custom-scope')
    expect(html).toContain('id="row-updates"')
    expect(html).toContain('data-adaptive-row=""')
    expect(html).toContain('data-density="comfortable"')
    expect(html).toContain('data-adaptive-row-main=""')
    expect(html).toContain('data-adaptive-row-actions=""')
    expect(html).toContain('Install')
    expect(html).toContain('Save drafts first.')

    const withoutActionsHtml = renderToStaticMarkup(
      createElement(
        AdaptiveActionRow,
        { actions: false },
        createElement('p', { role: 'status' }, 'Updates disabled.'),
      ),
    )
    expect(withoutActionsHtml).not.toContain('data-adaptive-row-actions')
  })
})

describe('MeasuredOverflowText primitive', () => {
  test('estimateDisplayWidth and estimateTextOverflow weight CJK/emoji as double-width columns', () => {
    expect(estimateDisplayWidth('hello')).toBe(5)
    expect(estimateDisplayWidth('单行摘要检查')).toBe(12)
    expect(estimateDisplayWidth('A中🚀')).toBe(5)

    // 89-char zh-Hans summary (< 96 chars) has > 160 display columns -> overflows 1 line
    const zh89 =
      '这是一段比较长的提议摘要，用来检查中文界面下标题是否被挤成竖排，以及展开和收起按钮是否显示为展开与收起。后面还有更多说明文字，确保超过一行的长度阈值，这样 More 按钮会出现。'
    expect(zh89.length).toBe(89)
    expect(estimateTextOverflow(zh89, { maxLines: 1 })).toBe(true)
    expect(estimateTextOverflow('单行摘要检查', { maxLines: 1 })).toBe(false)
    expect(estimateTextOverflow('', { maxLines: 1 })).toBe(false)

    // Multiline line-budget awareness
    expect(estimateTextOverflow('line 1\nline 2', { maxLines: 1 })).toBe(true)
    expect(estimateTextOverflow('line 1\nline 2', { maxLines: 2 })).toBe(false)
    expect(
      estimateTextOverflow('line 1\nline 2\nline 3', { maxLines: 2 }),
    ).toBe(true)
  })

  test('renders clamped markup, SSR overflow toggle, controlled expanded state, and empty guard', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(MeasuredOverflowText, {
        text: '',
        expandLabel: 'More',
        collapseLabel: 'Less',
      }),
    )
    expect(emptyHtml).toBe('')

    const shortHtml = renderToStaticMarkup(
      createElement(MeasuredOverflowText, {
        text: '单行摘要检查',
        lines: 1,
        expandLabel: '展开',
        collapseLabel: '收起',
        textDataAttributes: { 'data-proposal-summary': 'true' },
        toggleDataAttributes: { 'data-proposal-summary-toggle': 'p1' },
      }),
    )
    expect(shortHtml).toContain('data-overflow-text="true"')
    expect(shortHtml).toContain('data-overflowing="false"')
    expect(shortHtml).toContain('line-clamp-1')
    expect(shortHtml).not.toContain('data-proposal-summary-toggle')

    const longZhHtml = renderToStaticMarkup(
      createElement(MeasuredOverflowText, {
        text: '这是一段比较长的提议摘要，用来检查中文界面下标题是否被挤成竖排，以及展开和收起按钮是否显示为展开与收起。后面还有更多说明文字，确保超过一行的长度阈值，这样 More 按钮会出现。',
        lines: 2,
        fallbackColumnsPerLine: 60,
        expandLabel: '展开',
        collapseLabel: '收起',
        toggleDataAttributes: { 'data-proposal-summary-toggle': 'p2' },
      }),
    )
    expect(longZhHtml).toContain('line-clamp-2')
    expect(longZhHtml).toContain('data-overflowing="true"')
    expect(longZhHtml).toContain('aria-expanded="false"')
    expect(longZhHtml).toContain('>展开<')

    const expandedHtml = renderToStaticMarkup(
      createElement(MeasuredOverflowText, {
        text: 'Short text forced open',
        expanded: true,
        expandLabel: 'More',
        collapseLabel: 'Less',
      }),
    )
    expect(expandedHtml).not.toContain('line-clamp-1')
    expect(expandedHtml).toContain('aria-expanded="true"')
    expect(expandedHtml).toContain('>Less<')
  })
})

describe('verify-layout-invariants pure evaluators', () => {
  test('Rule (a): detects overlapping sibling labels while allowing clean single-row and wrapped multi-row chips', () => {
    // Clean 7-stop ThinkingSlider with >= 6px gaps
    const clean = checkSiblingLabelOverlaps(
      {
        groupLabel: 'ThinkingSlider(7)',
        minGapPx: 4,
        items: [
          { label: 'Low', rect: box(10, 100, 26, 18) },
          { label: 'Medium', rect: box(52, 100, 44, 18) },
          { label: 'High', rect: box(112, 100, 28, 18) },
          { label: 'Ultra', rect: box(156, 100, 30, 18) },
          { label: 'Persistent', rect: box(198, 100, 58, 18) },
        ],
      },
      EN_CTX,
    )
    expect(clean).toEqual([])

    // Regression #1433/#1437: Ultra overlaps Persistent by -9.3px
    const overlapping = checkSiblingLabelOverlaps(
      {
        groupLabel: 'ThinkingSlider(7)',
        minGapPx: 4,
        items: [
          { label: 'Ultra', rect: box(265, 100, 30, 18) },
          { label: 'Persistent', rect: box(285.7, 100, 58, 18) },
        ],
      },
      EN_CTX,
    )
    expect(overlapping).toHaveLength(1)
    expect(overlapping[0]!.rule).toBe('sibling-overlap')
    expect(overlapping[0]!.detail).toContain('Ultra')
    expect(overlapping[0]!.detail).toContain('Persistent')

    // Multi-row wrapped chips sharing horizontal x coordinates on distinct rows do NOT overlap
    const multiRow = checkSiblingLabelOverlaps(
      {
        groupLabel: 'ActionGroup(settled-chips)',
        items: [
          { label: 'Open Me', rect: box(10, 100, 100, 24) },
          { label: 'Immediate Alpha', rect: box(118, 100, 120, 24) },
          { label: 'Wrapped Row Chip', rect: box(10, 130, 130, 24) },
        ],
      },
      ZH_CTX,
    )
    expect(multiRow).toEqual([])
  })

  test('Rule (b): detects horizontal overflow, clipped controls, and unstacked narrow adaptive rows', () => {
    const cleanDialog = checkContainerOverflowAndClipping(
      {
        label: 'dialog[data-update-dialog]',
        scrollWidth: 480,
        clientWidth: 480,
        scrollHeight: 260,
        clientHeight: 260,
        rect: box(400, 200, 480, 260),
        controls: [
          { label: 'Release notes', rect: box(520, 340, 110, 30) },
          { label: 'Install', rect: box(638, 340, 190, 30) },
        ],
        adaptiveRow: {
          mainRect: box(420, 250, 408, 72),
          actionsRect: box(420, 336, 408, 32),
        },
      },
      EN_CTX,
    )
    expect(cleanDialog).toEqual([])

    const brokenPopover = checkContainerOverflowAndClipping(
      {
        label: 'dialog[effort-quick]',
        scrollWidth: 368,
        clientWidth: 343,
        scrollHeight: 62,
        clientHeight: 62,
        rect: box(100, 400, 343, 62),
        controls: [{ label: 'Persistent', rect: box(400, 434, 58, 18) }],
      },
      EN_CTX,
    )
    expect(brokenPopover.map((v) => v.rule)).toEqual([
      'horizontal-overflow',
      'clipped-control',
    ])

    // Unstacked narrow adaptive row (width <= 520px with actions beside main content)
    const unstackedRow = checkContainerOverflowAndClipping(
      {
        label: 'adaptive-row',
        scrollWidth: 440,
        clientWidth: 440,
        scrollHeight: 110,
        clientHeight: 110,
        rect: box(420, 220, 440, 110),
        controls: [],
        adaptiveRow: {
          mainRect: box(436, 236, 96, 90),
          actionsRect: box(548, 264, 280, 30),
        },
      },
      ZH_CTX,
    )
    expect(unstackedRow).toHaveLength(1)
    expect(unstackedRow[0]!.rule).toBe('adaptive-row-unstacked')
  })

  test('Rule (c): enforces >= 300px description width floor inside narrow modals (<= 560px)', () => {
    expect(
      checkNarrowModalDescriptionFloor(
        {
          modalLabel: 'Desktop updates',
          modalWidth: 480,
          descriptionLabel: 'Updates Desktop, the bundled CLI...',
          descriptionWidth: 408,
        },
        EN_CTX,
      ),
    ).toEqual([])

    // Regression #1434/#1436: 480px modal description squeezed to 96px
    const squeezed = checkNarrowModalDescriptionFloor(
      {
        modalLabel: 'Desktop updates',
        modalWidth: 480,
        descriptionLabel: 'Updates Desktop, the bundled CLI...',
        descriptionWidth: 96,
      },
      ZH_CTX,
    )
    expect(squeezed).toHaveLength(1)
    expect(squeezed[0]!.rule).toBe('narrow-modal-desc-width')
    expect(squeezed[0]!.detail).toContain('96.0px')

    // Wide settings modals (> 560px) are exempt from the narrow-modal rule
    expect(
      checkNarrowModalDescriptionFloor(
        {
          modalLabel: 'Project Settings',
          modalWidth: 880,
          descriptionLabel: 'Short sidebar hint',
          descriptionWidth: 196,
        },
        EN_CTX,
      ),
    ).toEqual([])
  })

  test('Rule (d): enforces <= 1.0px inline pill vertical midline tolerance and same-line continuity', () => {
    // Clean #1444 alignment (+0.29px offset)
    const aligned = checkInlinePillMidlineAlignment(
      {
        pillLabel: 'Open Me',
        pillRect: box(140, 200.29, 88, 22),
        beforeRect: box(120, 202, 14, 18),
        afterRect: box(232, 202, 14, 18),
      },
      ZH_CTX,
    )
    expect(aligned.sameLine).toBe(true)
    expect(aligned.deltaY).toBe(0.29)
    expect(aligned.violations).toEqual([])

    // Regression #1440: pill drooping +2.4px below adjacent CJK & arrow baseline
    const drooping = checkInlinePillMidlineAlignment(
      {
        pillLabel: 'Open Me',
        pillRect: box(140, 202.4, 88, 22),
        beforeRect: box(120, 202, 14, 18),
        afterRect: box(232, 202, 14, 18),
      },
      ZH_CTX,
    )
    expect(drooping.sameLine).toBe(true)
    expect(drooping.deltaY).toBe(2.4)
    expect(drooping.violations).toHaveLength(1)
    expect(drooping.violations[0]!.rule).toBe('inline-pill-alignment')

    // Regression #1440: pill broken onto its own block line
    const brokenLine = checkInlinePillMidlineAlignment(
      {
        pillLabel: 'Open Me',
        pillRect: box(40, 232, 88, 22),
        beforeRect: box(120, 202, 14, 18),
        afterRect: box(40, 260, 14, 18),
      },
      ZH_CTX,
    )
    expect(brokenLine.sameLine).toBe(false)
    expect(brokenLine.violations).toHaveLength(1)
    expect(brokenLine.violations[0]!.rule).toBe('inline-pill-alignment')
  })

  test('evaluateLayoutInvariants aggregates all four invariant rules and counts cleanly', () => {
    const snapshot: SurfaceLayoutSnapshot = {
      siblingGroups: [
        {
          groupLabel: 'Segmented(Theme)',
          items: [
            { label: '跟随系统', rect: box(10, 10, 64, 24) },
            { label: '浅色', rect: box(76, 10, 44, 24) },
            { label: '深色', rect: box(122, 10, 44, 24) },
          ],
        },
      ],
      containers: [
        {
          label: 'dialog[data-update-dialog]',
          scrollWidth: 480,
          clientWidth: 480,
          scrollHeight: 240,
          clientHeight: 240,
          rect: box(200, 100, 480, 240),
          controls: [{ label: '重试', rect: box(580, 260, 72, 30) }],
        },
      ],
      narrowModalDescriptions: [
        {
          modalLabel: 'Desktop updates',
          modalWidth: 480,
          descriptionLabel: '更新桌面端和内置 CLI。',
          descriptionWidth: 408,
        },
      ],
      inlinePills: [
        {
          pillLabel: 'Immediate Alpha',
          pillRect: box(110, 300.5, 118, 22),
          beforeRect: box(92, 302, 14, 18),
          afterRect: box(232, 302, 14, 18),
        },
      ],
    }

    const result = evaluateLayoutInvariants(snapshot, ZH_CTX)
    expect(result.violations).toEqual([])
    expect(result.counts).toEqual({
      siblingGroups: 1,
      containers: 1,
      narrowModalDescriptions: 1,
      inlinePills: 1,
    })
  })
})
