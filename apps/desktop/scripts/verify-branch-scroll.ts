import assert from 'node:assert/strict'
import type { Page } from 'playwright'

export async function verifyEarlierScroll(page: Page) {
  const chat = page.getByLabel('Project chat')
  const visible = chat.getByText('Scroll fixture 35', { exact: true })
  await visible.waitFor()
  const top = await visible.evaluate(async (node) => {
    node.scrollIntoView({ block: 'center' })
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    )
    return node.getBoundingClientRect().top
  })
  assert.equal(
    await chat.getByText('Scroll fixture 1', { exact: true }).count(),
    0,
  )
  // Activate the real pagination button without moving focus or scrolling it into view.
  await chat
    .getByRole('button', { name: 'Show earlier messages' })
    .evaluate((button) => (button as HTMLButtonElement).click())
  await chat.getByText('Scroll fixture 1', { exact: true }).waitFor()
  const after = await visible.evaluate(
    (node) => node.getBoundingClientRect().top,
  )
  assert(
    Math.abs(after - top) < 3,
    `Loading older history displaced the visible message from ${top} to ${after}`,
  )
}

export async function verifyStreamFollow(page: Page, scope = 'main') {
  // Sample a growing, overflowing live turn while smooth-follow (up to 76px lag + 4px snap)
  // tracks the bottom, then confirm smooth-follow converges to <= 4px from bottom.
  await page.waitForFunction(
    (container) => {
      const transcript = document.querySelector<HTMLElement>(
        `${container} [aria-label="Session messages"]`,
      )
      if (!transcript?.querySelector('[data-streaming="true"]')) return false
      if (!transcript.closest('[data-following="true"]')) return false
      const height = transcript.scrollHeight
      const distance = height - transcript.clientHeight - transcript.scrollTop
      if (height <= transcript.clientHeight + 4 || distance > 80) return false
      const first = Number(transcript.dataset.followStart ?? height)
      const firstTop = Number(
        transcript.dataset.followTop ?? transcript.scrollTop,
      )
      transcript.dataset.followStart = String(first)
      transcript.dataset.followTop = String(firstTop)
      return height - first >= 32 && transcript.scrollTop - firstTop >= 16
    },
    scope,
    { timeout: 15000 },
  )
  await page.waitForFunction(
    (container) => {
      const transcript = document.querySelector<HTMLElement>(
        `${container} [aria-label="Session messages"]`,
      )
      if (!transcript?.querySelector('[data-streaming="true"]')) return false
      if (!transcript.closest('[data-following="true"]')) return false
      const distance =
        transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop
      return distance <= 4
    },
    scope,
    { timeout: 15000 },
  )
}

export async function verifyJumpToBottomDuringStream(
  page: Page,
  lastVisibleParagraph: string,
  releaseGrowth: () => void,
  scope = 'main',
) {
  const transcript = page.locator(`${scope} [aria-label="Session messages"]`)
  await transcript
    .locator('[data-streaming="true"]')
    .getByText(lastVisibleParagraph, { exact: true })
    .waitFor({ timeout: 15_000 })
  const top = await transcript.evaluate((node) => {
    const previous = node.scrollTop
    node.scrollTop = 0
    return previous
  })
  assert(top > 200, `Expected a live transcript to scroll up from ${top}px`)
  const jump = page
    .locator(scope)
    .getByRole('button', { name: 'Jump to bottom' })
  const { height, distance } = await jump.evaluate(
    (button) => {
      const node = button.previousElementSibling!
      if (!node.querySelector('[data-streaming="true"]'))
        throw new Error('The reply finished before Jump to bottom was clicked')
      const height = node.scrollHeight
      const control = button as HTMLButtonElement
      control.click()
      return { height, distance: height - node.clientHeight - node.scrollTop }
    },
    undefined,
    { timeout: 15_000 },
  )
  assert(distance <= 4, `Jump to bottom left a ${distance}px gap`)
  releaseGrowth()
  await page.waitForFunction(
    ({ container, startHeight }) => {
      const node = document.querySelector<HTMLElement>(
        `${container} [aria-label="Session messages"]`,
      )
      if (!node?.querySelector('[data-streaming="true"]')) return false
      return (
        node.scrollHeight - startHeight >= 64 &&
        node.scrollHeight - node.clientHeight - node.scrollTop <= 4
      )
    },
    { container: scope, startHeight: height },
    { timeout: 15_000 },
  )
  console.log('Jump to bottom resumed following the streaming reply.')
}

export async function verifyShortBranchScroll(
  page: Page,
  changed: () => Promise<void>,
) {
  const transcript = page.getByLabel('Session messages')
  const available = await transcript.evaluate(
    (node) => node.scrollHeight - node.clientHeight,
  )
  assert(available > 40)
  const top = await transcript.evaluate((node) => {
    node.scrollTop = 37
    return node.scrollTop
  })
  await changed()
  const after = await transcript.evaluate(async (node) => {
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    )
    return node.scrollTop
  })
  assert(
    Math.abs(top - after) < 3,
    `Shorter branch moved after user scroll: ${top} -> ${after}`,
  )
}
