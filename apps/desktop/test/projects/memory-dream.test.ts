import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ProjectMemoryDreamScheduler,
  runMemoryDream,
} from '../../src/main/projects/memory-dream.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import { PROJECT_MEMORY_INDEX_FILE } from '../../src/shared/projects.ts'

const scratchDirs: string[] = []

function makeHarness() {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-dream-'))
  scratchDirs.push(agentDir)
  const store = new ProjectStore({ agentDir, env: {} })
  const memory = new ProjectMemoryService({ agentDir, env: {}, store })
  return { agentDir, store, memory }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ProjectMemoryDream', () => {
  test('consolidates duplicate names and duplicate content while supporting dryRun', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({ name: 'Dream Space' })
    const target = { layer: 'project' as const, slug: proj.slug }

    // Same type + normalized name in two separate files
    await memory.save(target, {
      name: 'Deploy Rules',
      description: 'Short',
      type: 'project',
      content: 'Always run CI before cutting a tag.',
      filename: 'project_deploy-1.md',
      sourceThreadId: 'thr_1',
    })
    await memory.save(target, {
      name: '  deploy   rules ',
      description: 'Comprehensive deployment rules for production releases',
      type: 'project',
      content:
        'Always run CI before cutting a tag.\n\nWait for Liam before tagging.',
      filename: 'project_deploy-2.md',
      sourceThreadId: 'thr_2',
    })

    // Identical content under two different names of the same type
    await memory.save(target, {
      name: 'Proxy Note A',
      description: 'First proxy note',
      type: 'reference',
      content: 'Remote host lives at 100.75.47.115.',
      filename: 'reference_proxy-a.md',
      sourceThreadId: 'thr_3',
    })
    await memory.save(target, {
      name: 'Proxy Note B',
      description: 'Duplicate proxy note',
      type: 'reference',
      content: 'Remote host lives at 100.75.47.115.',
      filename: 'reference_proxy-b.md',
      sourceThreadId: 'thr_4',
    })

    // Corrupt index with orphan link to confirm repair
    writeFileSync(
      join(store.layoutFor(proj.slug).memoryDir, PROJECT_MEMORY_INDEX_FILE),
      '# Memory Index\n- [Orphan](project_missing.md) — stale\n',
      { mode: 0o600 },
    )

    // dryRun reports planned merges without mutating disk
    const preview = await runMemoryDream(memory, target, { dryRun: true })
    expect(preview.dryRun).toBe(true)
    expect(preview.mergedGroups).toHaveLength(2)
    expect(preview.deletedFiles).toHaveLength(2)
    expect(await memory.listLayerEntries(target)).toHaveLength(4)

    // Real run applies merges and repairs MEMORY.md
    const report = await runMemoryDream(memory, target)
    expect(report.dryRun).toBe(false)
    expect(report.mergedGroups).toHaveLength(2)
    expect(report.deletedFiles).toHaveLength(2)
    expect(report.repairedIndex).toBe(true)

    const remaining = await memory.listLayerEntries(target)
    expect(remaining).toHaveLength(2)
    const deploy = remaining.find((e) => e.type === 'project')!
    expect(deploy.description).toBe(
      'Comprehensive deployment rules for production releases',
    )
    expect(deploy.content).toContain('Always run CI before cutting a tag.')
    expect(deploy.content).toContain('Wait for Liam before tagging.')
    expect(deploy.sources).toEqual(expect.arrayContaining(['thr_1', 'thr_2']))

    const postLint = await memory.lintLayer(target)
    expect(postLint).toEqual([])

    // Running dream on a non-existent project fails loudly without creating a ghost dir
    await expect(
      runMemoryDream(memory, { layer: 'project', slug: 'ghost-dream' }),
    ).rejects.toThrow(/does not exist/i)
    expect(existsSync(store.layoutFor('ghost-dream').projectDir)).toBe(false)
  })

  test('preserves all source notes without truncation when merged duplicate content exceeds 16,000 chars', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({ name: 'Oversized Dream' })
    const target = { layer: 'project' as const, slug: proj.slug }

    const bodyA = `Section A: ${'a'.repeat(10_000)}`
    const bodyB = `Section B: ${'b'.repeat(10_000)}`

    await memory.save(target, {
      name: 'Large Runbook',
      description: 'Part A',
      type: 'project',
      content: bodyA,
      filename: 'project_runbook-a.md',
      sourceThreadId: 'thr_a',
    })
    await memory.save(target, {
      name: 'large runbook',
      description: 'Part B',
      type: 'project',
      content: bodyB,
      filename: 'project_runbook-b.md',
      sourceThreadId: 'thr_b',
    })

    const report = await runMemoryDream(memory, target)
    expect(report.mergedGroups).toEqual([])
    expect(report.deletedFiles).toEqual([])
    expect(report.skippedOversizedGroups).toBe(1)

    const entries = await memory.listLayerEntries(target)
    expect(entries).toHaveLength(2)
    expect((await memory.get(target, 'project_runbook-a.md'))?.content).toBe(
      bodyA,
    )
    expect((await memory.get(target, 'project_runbook-b.md'))?.content).toBe(
      bodyB,
    )
  })

  test('idle scheduler debounces, coalesces runNow, and disposes with zero leaked timers', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({ name: 'Scheduler Space' })
    const target = { layer: 'project' as const, slug: proj.slug }
    const reports: number[] = []

    const scheduler = new ProjectMemoryDreamScheduler(memory, {
      idleDelayMs: 30,
      onReport: (report) => reports.push(report.scannedCount),
    })

    try {
      scheduler.schedule(target)
      scheduler.schedule(target)
      expect(scheduler.pendingCount()).toBe(1)

      scheduler.cancel(target)
      expect(scheduler.pendingCount()).toBe(0)

      scheduler.schedule(target)
      await new Promise((r) => setTimeout(r, 80))
      expect(reports.length).toBe(1)

      const [r1, r2] = await Promise.all([
        scheduler.runNow(target),
        scheduler.runNow(target),
      ])
      expect(r1.scannedCount).toBe(r2.scannedCount)
    } finally {
      await scheduler.dispose()
    }
    expect(scheduler.pendingCount()).toBe(0)
    await expect(scheduler.runNow(target)).rejects.toThrow(/disposed/i)
  })
})
