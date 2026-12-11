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

export async function verifyStreamFollow(page: Page) {
  // Sample a growing, overflowing live turn on successive animation frames.
  await page.waitForFunction(
    () => {
      const transcript = document.querySelector<HTMLElement>(
        'main [aria-label="Session messages"]',
      )
      if (!transcript?.querySelector('[data-streaming="true"]')) return false
      const height = transcript.scrollHeight
      const distance = height - transcript.clientHeight - transcript.scrollTop
      if (height <= transcript.clientHeight + 4 || distance > 4) return false
      const first = Number(transcript.dataset.followStart ?? height)
      transcript.dataset.followStart = String(first)
      return height - first >= 32
    },
    undefined,
    { timeout: 15000 },
  )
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
