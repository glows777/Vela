import { afterEach, expect, test } from 'bun:test'
import { withAtomicThemeSwitch } from '../src/renderer/theme.ts'

const originalRaf = globalThis.requestAnimationFrame

afterEach(() => {
  globalThis.requestAnimationFrame = originalRaf
})

function makeFakeRoot() {
  const classes = new Set<string>()
  return {
    classes,
    classList: {
      add(name: string) {
        classes.add(name)
      },
      remove(name: string) {
        classes.delete(name)
      },
    },
  } as unknown as HTMLElement & { classes: Set<string> }
}

test('withAtomicThemeSwitch applies theme-switching synchronously and clears it after two animation frames', () => {
  const queue: FrameRequestCallback[] = []
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    queue.push(cb)
    return queue.length
  }) as typeof requestAnimationFrame

  const root = makeFakeRoot()
  let sawClassDuringApply = false
  withAtomicThemeSwitch(() => {
    sawClassDuringApply = root.classes.has('theme-switching')
  }, root)

  expect(sawClassDuringApply).toBe(true)
  expect(root.classes.has('theme-switching')).toBe(true)
  expect(queue).toHaveLength(1)

  // Frame 1 keeps theme-switching active while scheduling frame 2.
  queue.shift()!(16)
  expect(root.classes.has('theme-switching')).toBe(true)
  expect(queue).toHaveLength(1)

  // Frame 2 lifts theme-switching.
  queue.shift()!(32)
  expect(root.classes.has('theme-switching')).toBe(false)
})

test('overlapping withAtomicThemeSwitch calls do not let an earlier frame remove theme-switching early', () => {
  const queue: FrameRequestCallback[] = []
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    queue.push(cb)
    return queue.length
  }) as typeof requestAnimationFrame

  const root = makeFakeRoot()
  withAtomicThemeSwitch(() => {}, root)
  const firstFrame1 = queue.shift()!

  // Second switch before first completes.
  withAtomicThemeSwitch(() => {}, root)
  const secondFrame1 = queue.shift()!

  firstFrame1(16)
  expect(root.classes.has('theme-switching')).toBe(true)

  secondFrame1(32)
  expect(root.classes.has('theme-switching')).toBe(true)
  expect(queue).toHaveLength(1)

  queue.shift()!(48)
  expect(root.classes.has('theme-switching')).toBe(false)
})
