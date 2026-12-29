import assert from 'node:assert/strict'
import type { Locator, Page } from 'playwright'
import tokens from '../design/tokens.json'

/** The CSS font shorthand takes a single weight, even for a variable face. */
export async function verifyBundledFonts(page: Page) {
  await page.evaluate(async (fonts) => {
    for (const font of fonts) {
      const [start, end = start] = font.weight.split(' ').map(Number)
      for (let weight = start!; weight <= end!; weight += 100) {
        const shorthand = `${weight} 26px "${font.family}"`
        const faces = await document.fonts.load(shorthand)
        if (!faces.length || faces.some((face) => face.status !== 'loaded'))
          throw Error(`Bundled font failed to load: ${shorthand}`)
      }
    }
  }, tokens.fonts)
}

async function measure(page: Page) {
  await page
    .locator('[data-role="assistant"]:not([data-streaming]) pre code')
    .waitFor()
  await page
    .getByRole('button', { name: 'Edit & resend' })
    .waitFor({ state: 'attached' })
  return page.evaluate(async () => {
    await document.fonts.ready
    const style = (selector: string) =>
      getComputedStyle(document.querySelector(selector)!)
    const prose = style('[data-role="assistant"] p')
    const actions = style('[data-role="user"][data-actions] > div')
    return {
      sizes: [
        '[data-role="user"] p',
        '[data-role="assistant"] p',
        '[data-role="assistant"] th',
        '[data-role="assistant"] td',
        'textarea[aria-label="Message Vela"]',
        '[data-role="assistant"] pre code',
      ].map((selector) => Number.parseFloat(style(selector).fontSize)),
      leading:
        Number.parseFloat(prose.lineHeight) / Number.parseFloat(prose.fontSize),
      families: [prose, style('[data-role="assistant"] pre code')].map((text) =>
        text.fontFamily.split(',')[0]?.replaceAll('"', ''),
      ),
      chrome: [
        style('[aria-label="Sidebar"]').width,
        style('header').height,
        style('[data-turn-header] span').fontSize,
        actions.height,
        actions.marginBlock,
      ],
    }
  })
}

/** Check the first React paint independently of the subsequent settings read. */
async function reloadAtXL(page: Page) {
  const script = await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('#root > *')) return
      observer.disconnect()
      document.documentElement.dataset.firstSize = getComputedStyle(
        document.documentElement,
      )
        .getPropertyValue('--vela-chat-text-size')
        .trim()
    })
    observer.observe(document, { childList: true, subtree: true })
  })
  await page.reload()
  await script.dispose()
  await page.locator('#root > *').first().waitFor({ state: 'attached' })
  assert.equal(
    await page.locator('html').getAttribute('data-first-size'),
    '18px',
  )
}

/** Use the same saved conversation for every tier and leave the default in place. */
export async function verifyTypography(
  page: Page,
  session: Locator | (() => Promise<void>),
) {
  const size = page.getByRole('combobox', { name: 'Chat text size' })
  const initial = await measure(page)
  console.log('Initial chat typography', JSON.stringify(initial))
  assert.deepEqual(initial.sizes, [14, 14, 12, 14, 14, 13])
  assert.deepEqual(initial.families, ['Geist', 'Geist Mono'])
  assert.equal(initial.chrome.at(-1), '4px 0px')
  await verifyBundledFonts(page)
  const fonts = await page.evaluate(async () => {
    const localFonts = new Set<string>()
    for (const entry of performance.getEntriesByType('resource')) {
      const url = new URL(entry.name)
      if (
        url.pathname.includes('geist') &&
        url.pathname.endsWith('.woff2') &&
        url.origin === location.origin
      ) {
        localFonts.add(url.pathname)
      }
    }
    // Vite dev mode serves >250 unbundled ESM modules, which can saturate
    // Chromium's default 250-entry ResourceTiming buffer before lazy font loads.
    if (localFonts.size < 2) {
      for (const sheet of document.styleSheets) {
        let rules: CSSRuleList
        try {
          rules = sheet.cssRules
        } catch {
          continue
        }
        for (const rule of rules) {
          if (!(rule instanceof CSSFontFaceRule)) continue
          const src = rule.style.getPropertyValue('src')
          for (const match of src.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
            const url = new URL(match[1]!, sheet.href || location.href)
            if (
              url.pathname.includes('geist') &&
              url.pathname.endsWith('.woff2') &&
              url.origin === location.origin
            ) {
              const res = await fetch(url.href)
              if (res.ok) localFonts.add(url.pathname)
            }
          }
        }
      }
    }
    return [...localFonts]
  })
  console.log('Local fonts', fonts)
  assert.equal(new Set(fonts).size, 2)
  for (const [label, px] of [
    ['Small', 12],
    ['Large', 16],
    ['XL', 18],
    ['Default', 14],
  ] as const) {
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Settings', exact: true })
      .click()
    await page
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name: 'Appearance', exact: true })
      .click()
    if (label === 'Small') assert.equal(await size.innerText(), 'Default')
    await size.click()
    await page.getByRole('option', { name: label, exact: true }).click()
    assert.equal(
      await page.evaluate(
        async () => (await window.vela.settings()).chatTextSize,
      ),
      label.toLowerCase(),
    )
    if (label === 'XL') await reloadAtXL(page)
    if (typeof session === 'function') await session()
    else await session.click()
    const { sizes, leading, chrome } = await measure(page)
    assert.deepEqual(sizes, [px, px, px - 2, px, px, px - 1])
    assert(Math.abs(leading - 1.6) < 0.001)
    assert.deepEqual(chrome, initial.chrome)
    if (process.env.VELA_DESKTOP_EVIDENCE)
      await page.screenshot({
        path: `${process.env.VELA_DESKTOP_EVIDENCE}/d2-chat-${label}.png`,
        animations: 'disabled',
      })
  }
}
