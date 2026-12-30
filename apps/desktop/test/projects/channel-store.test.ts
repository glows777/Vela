import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AppendProjectMessageInput,
  type PresenceMetricsOptions,
  ProjectChannelStore,
  type ProjectChannelStoreOptions,
  type ProjectPresenceMetrics,
  type ReadProjectMessagesOptions,
  type ReadProjectMessagesResult,
} from '../../src/main/projects/channel-store.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  ProjectAttachedOutput,
  ProjectMessage,
  ProjectMessageAuthor,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []

function makeHarness(nowRef?: { value: number }) {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-channel-'))
  scratchDirs.push(agentDir)
  const store = new ProjectStore({ agentDir, env: {} })
  let seq = 0
  const opts: ProjectChannelStoreOptions = {
    agentDir,
    env: {},
    store,
    idGenerator: () => String(++seq).padStart(6, '0'),
    ...(nowRef ? { now: () => nowRef.value } : {}),
  }
  const channel = new ProjectChannelStore(opts)
  return { agentDir, store, channel }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ProjectChannelStore', () => {
  test('appends channel & thread messages with 0600/0700 perms, monotonic timestamps, attachedOutputs, and verbatim quote resolution', async () => {
    const clock = { value: 1_700_000_000_000 }
    const { store, channel } = makeHarness(clock)
    const proj = await store.createProject({ name: 'Channel Demo' })
    const layout = store.layoutFor(proj.slug)

    const humanAuthor: ProjectMessageAuthor = { kind: 'human' }
    const m1Input: AppendProjectMessageInput = {
      target: 'channel',
      author: humanAuthor,
      content: 'Ship Projects v3 without touching SQLite schema.',
    }
    const m1: ProjectMessage = await channel.appendMessage(proj.slug, m1Input)
    expect(m1.id).toBe('msg_000001')
    expect(m1.projectSlug).toBe(proj.slug)
    expect(m1.target).toBe('channel')
    expect(m1.timestamp).toBe(1_700_000_000_000)

    // Same clock tick still produces strictly monotonic timestamps
    const outputs: ProjectAttachedOutput[] = [
      {
        kind: 'artifact',
        label: 'Architecture Spec',
        pathOrUrl: 'Artifacts/spec.md',
        description: 'Final 1:1 spec',
      },
      {
        kind: 'url',
        label: 'PR #1350',
        pathOrUrl: 'https://github.com/glows777/Vela/pull/1350',
      },
    ]
    const m2 = await channel.appendMessage(proj.slug, {
      target: 'thr_alpha',
      author: { kind: 'coordinator', threadId: 'main_1' },
      content: 'Implement Slice 1 storage layer.',
      quotedMessageId: m1.id,
      attachedOutputs: outputs,
      notify: false,
    })
    expect(m2.id).toBe('msg_000002')
    expect(m2.timestamp).toBe(1_700_000_000_001)
    expect(m2.quotedMessageId).toBe(m1.id)
    expect(m2.quotedMessage).toEqual({
      id: m1.id,
      authorKind: 'human',
      content: 'Ship Projects v3 without touching SQLite schema.',
      timestamp: m1.timestamp,
    })
    expect(m2.attachedOutputs).toEqual(outputs)
    expect(m2.notify).toBe(false)

    // Quoting a thread message from channel resolves across logs too
    const m3 = await channel.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'thread', threadId: 'thr_alpha', threadTitle: 'Slice 1' },
      content: 'Slice 1 is ready for review.',
      quotedMessageId: m2.id,
      notify: true,
    })
    expect(m3.quotedMessage?.id).toBe(m2.id)
    expect(m3.quotedMessage?.authorKind).toBe('coordinator')
    expect(m3.quotedMessage?.content).toBe('Implement Slice 1 storage layer.')

    // Private permissions on directories (0700) and JSONL files (0600)
    expect(statSync(layout.channelDir).mode & 0o777).toBe(0o700)
    expect(statSync(layout.channelMessagesFile).mode & 0o777).toBe(0o600)
    const threadLogFile = join(
      layout.threadsMessagesDir,
      'thr_alpha',
      'messages.jsonl',
    )
    expect(
      statSync(join(layout.threadsMessagesDir, 'thr_alpha')).mode & 0o777,
    ).toBe(0o700)
    expect(statSync(threadLogFile).mode & 0o777).toBe(0o600)

    // getMessageById locates messages across channel and threads
    expect(await channel.getMessageById(proj.slug, m1.id)).toEqual(m1)
    expect(await channel.getMessageById(proj.slug, m2.id)).toEqual(m2)
    expect(await channel.getMessageById(proj.slug, 'msg_missing')).toBeNull()

    // Unknown quotedMessageId and unsafe output URLs fail loudly
    await expect(
      channel.appendMessage(proj.slug, {
        target: 'channel',
        author: { kind: 'human' },
        content: 'Bad quote',
        quotedMessageId: 'msg_nonexistent',
      }),
    ).rejects.toThrow(/Quoted message "msg_nonexistent" not found/i)

    await expect(
      channel.appendMessage(proj.slug, {
        target: 'channel',
        author: { kind: 'coordinator' },
        content: 'Bad URL',
        attachedOutputs: [
          { kind: 'url', label: 'XSS', pathOrUrl: 'javascript:alert(1)' },
        ],
      }),
    ).rejects.toThrow(/only http and https URLs/i)
  })

  test('paginates messages chronologically with limit, beforeMessageId, and aroundMessageId', async () => {
    const clock = { value: 1_700_000_000_000 }
    const { store, channel } = makeHarness(clock)
    const proj = await store.createProject({ name: 'Pagination' })

    // Empty log returns empty chronological list
    const empty: ReadProjectMessagesResult = await channel.readMessages(
      proj.slug,
      'channel',
    )
    expect(empty).toEqual({ messages: [], hasMore: false })

    const ids: string[] = []
    for (let i = 1; i <= 10; i++) {
      clock.value += 1000
      const msg = await channel.appendMessage(proj.slug, {
        target: 'channel',
        author: { kind: 'human' },
        content: `Message ${i}`,
      })
      ids.push(msg.id)
    }

    // Default latest window
    const latestOpts: ReadProjectMessagesOptions = { limit: 3 }
    const latest = await channel.readMessages(proj.slug, 'channel', latestOpts)
    expect(latest.messages.map((m) => m.content)).toEqual([
      'Message 8',
      'Message 9',
      'Message 10',
    ])
    expect(latest.hasMore).toBe(true)

    // Backward pagination with beforeMessageId
    const page2 = await channel.readMessages(proj.slug, 'channel', {
      limit: 4,
      beforeMessageId: ids[7]!,
    })
    expect(page2.messages.map((m) => m.content)).toEqual([
      'Message 4',
      'Message 5',
      'Message 6',
      'Message 7',
    ])
    expect(page2.hasMore).toBe(true)

    const page3 = await channel.readMessages(proj.slug, 'channel', {
      limit: 5,
      beforeMessageId: ids[3]!,
    })
    expect(page3.messages.map((m) => m.content)).toEqual([
      'Message 1',
      'Message 2',
      'Message 3',
    ])
    expect(page3.hasMore).toBe(false)

    // Centered window with aroundMessageId (middle, start boundary, end boundary)
    const aroundMid = await channel.readMessages(proj.slug, 'channel', {
      limit: 5,
      aroundMessageId: ids[5]!,
    })
    expect(aroundMid.messages.map((m) => m.content)).toEqual([
      'Message 4',
      'Message 5',
      'Message 6',
      'Message 7',
      'Message 8',
    ])
    expect(aroundMid.hasMore).toBe(true)

    const aroundStart = await channel.readMessages(proj.slug, 'channel', {
      limit: 4,
      aroundMessageId: ids[0]!,
    })
    expect(aroundStart.messages.map((m) => m.content)).toEqual([
      'Message 1',
      'Message 2',
      'Message 3',
      'Message 4',
    ])
    expect(aroundStart.hasMore).toBe(true)

    const aroundEnd = await channel.readMessages(proj.slug, 'channel', {
      limit: 4,
      aroundMessageId: ids[9]!,
    })
    expect(aroundEnd.messages.map((m) => m.content)).toEqual([
      'Message 7',
      'Message 8',
      'Message 9',
      'Message 10',
    ])
    expect(aroundEnd.hasMore).toBe(true)

    const allAround = await channel.readMessages(proj.slug, 'channel', {
      limit: 20,
      aroundMessageId: ids[4]!,
    })
    expect(allAround.messages).toHaveLength(10)
    expect(allAround.hasMore).toBe(false)

    // Conflicting cursors and missing IDs throw loudly
    await expect(
      channel.readMessages(proj.slug, 'channel', {
        beforeMessageId: ids[5],
        aroundMessageId: ids[5],
      }),
    ).rejects.toThrow(/both beforeMessageId and aroundMessageId/i)

    await expect(
      channel.readMessages(proj.slug, 'channel', {
        aroundMessageId: 'msg_unknown',
      }),
    ).rejects.toThrow(/not found/i)
  })

  test('computes presence metrics accurately with cache invalidation on append, delete, and external writes', async () => {
    const clock = { value: 1_700_000_000_000 }
    const { agentDir, store, channel } = makeHarness(clock)
    const proj = await store.createProject({ name: 'Presence' })

    const emptyMetrics: ProjectPresenceMetrics =
      await channel.getPresenceMetrics(proj.slug)
    expect(emptyMetrics).toEqual({
      lastHumanChannelMessageAt: null,
      lastHumanChannelMessageId: null,
      lastHumanAnyMessageAt: null,
      lastHumanThreadId: null,
      recentChannelCount: 0,
      recentThreadCounts: {},
    })

    // Human speaks in channel
    const mChan = await channel.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: 'Kick off task',
    })
    expect(await channel.getPresenceMetrics(proj.slug)).toEqual({
      lastHumanChannelMessageAt: mChan.timestamp,
      lastHumanChannelMessageId: mChan.id,
      lastHumanAnyMessageAt: mChan.timestamp,
      lastHumanThreadId: null,
      recentChannelCount: 1,
      recentThreadCounts: {},
    })

    // Human speaks in thr_a -> lastHumanThreadId becomes thr_a
    clock.value += 10_000
    const mThrHuman = await channel.appendMessage(proj.slug, {
      target: 'thr_a',
      author: { kind: 'human' },
      content: 'Clarification in thread',
    })
    // Agent messages count toward recent counts without altering human timestamps
    clock.value += 5_000
    await channel.appendMessage(proj.slug, {
      target: 'thr_a',
      author: { kind: 'thread', threadId: 'thr_a' },
      content: 'Working on it.',
    })
    await channel.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'coordinator' },
      content: 'Tracking progress.',
    })

    const mid = await channel.getPresenceMetrics(proj.slug)
    expect(mid.lastHumanChannelMessageAt).toBe(mChan.timestamp)
    expect(mid.lastHumanChannelMessageId).toBe(mChan.id)
    expect(mid.lastHumanAnyMessageAt).toBe(mThrHuman.timestamp)
    expect(mid.lastHumanThreadId).toBe('thr_a')
    expect(mid.recentChannelCount).toBe(2)
    expect(mid.recentThreadCounts).toEqual({ thr_a: 2 })

    // Warm-cache sliding window respects advancing time
    const windowOpts: PresenceMetricsOptions = {
      recentWindowMs: 10_000,
      now: clock.value + 11_000,
    }
    const aged = await channel.getPresenceMetrics(proj.slug, windowOpts)
    expect(aged.recentChannelCount).toBe(0)
    expect(aged.recentThreadCounts).toEqual({})

    // Another store instance (simulating another process) appends a human channel message;
    // stat-fingerprinted cache automatically detects the external update
    clock.value += 20_000
    const peerChannel = new ProjectChannelStore({
      agentDir,
      env: {},
      now: () => clock.value,
    })
    const mChan2 = await peerChannel.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: 'Back in main channel',
    })
    const refreshed = await channel.getPresenceMetrics(proj.slug)
    expect(refreshed.lastHumanChannelMessageId).toBe(mChan2.id)
    expect(refreshed.lastHumanAnyMessageAt).toBe(mChan2.timestamp)
    expect(refreshed.lastHumanThreadId).toBeNull()
    expect(refreshed.recentChannelCount).toBe(3)

    // Deleting thr_a invalidates cache and removes thr_a counts
    expect(await channel.deleteThreadMessages(proj.slug, 'thr_a')).toBe(true)
    expect(await channel.deleteThreadMessages(proj.slug, 'thr_a')).toBe(false)
    const afterDelete = await channel.getPresenceMetrics(proj.slug)
    expect(afterDelete.recentThreadCounts).toEqual({})

    channel.invalidatePresenceCache(proj.slug)
    expect(
      (await channel.getPresenceMetrics(proj.slug)).recentChannelCount,
    ).toBe(3)
  })

  test('rejects path traversal, symlinks, corrupt JSONL, missing projects, and preserves all concurrent appends', async () => {
    const { store, channel } = makeHarness()
    const proj = await store.createProject({ name: 'Security' })
    const layout = store.layoutFor(proj.slug)

    // Path traversal & unsafe threadIds rejected loudly
    for (const badTarget of [
      '../escape',
      'a/b',
      'a\\b',
      '.hidden',
      'bad\0id',
      '',
    ]) {
      await expect(
        channel.appendMessage(proj.slug, {
          target: badTarget,
          author: { kind: 'human' },
          content: 'nope',
        }),
      ).rejects.toThrow()
      await expect(channel.readMessages(proj.slug, badTarget)).rejects.toThrow()
    }

    // Missing project never creates ghost directory
    await expect(
      channel.appendMessage('ghost-chan', {
        target: 'channel',
        author: { kind: 'human' },
        content: 'ghost',
      }),
    ).rejects.toThrow(/does not exist/i)
    expect(existsSync(store.layoutFor('ghost-chan').projectDir)).toBe(false)

    // Symlinked log file rejected loudly
    const outside = mkdtempSync(join(tmpdir(), 'vela-chan-out-'))
    scratchDirs.push(outside)
    const outsideFile = join(outside, 'leak.jsonl')
    writeFileSync(outsideFile, '')
    mkdirSync(join(layout.threadsMessagesDir, 'thr_link'), { recursive: true })
    symlinkSync(
      outsideFile,
      join(layout.threadsMessagesDir, 'thr_link', 'messages.jsonl'),
    )
    await expect(channel.readMessages(proj.slug, 'thr_link')).rejects.toThrow(
      /symbolic link/i,
    )
    await expect(
      channel.appendMessage(proj.slug, {
        target: 'thr_link',
        author: { kind: 'human' },
        content: 'escape',
      }),
    ).rejects.toThrow(/symbolic link/i)
    rmSync(join(layout.threadsMessagesDir, 'thr_link'), {
      recursive: true,
      force: true,
    })

    // Concurrent appends serialize cleanly with 0 lost messages and strictly monotonic timestamps
    const concurrent = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        channel.appendMessage(proj.slug, {
          target: 'channel',
          author: { kind: 'system' },
          content: `Concurrent ${idx}`,
        }),
      ),
    )
    expect(concurrent).toHaveLength(12)
    const stored = await channel.readMessages(proj.slug, 'channel', {
      limit: 50,
    })
    expect(stored.messages).toHaveLength(12)
    for (let i = 1; i < stored.messages.length; i++) {
      expect(stored.messages[i]!.timestamp).toBeGreaterThan(
        stored.messages[i - 1]!.timestamp,
      )
    }

    // Corrupt JSONL fails loudly with file and line info
    writeFileSync(layout.channelMessagesFile, '{not valid json}\n', {
      mode: 0o600,
    })
    await expect(channel.readMessages(proj.slug, 'channel')).rejects.toThrow(
      /Malformed JSONL/i,
    )
  })

  test('persists project-wide monotonic clock across instances and handles >16 MiB logs + bounded attachment fields (Codex P2 regressions)', async () => {
    const clock = { value: 1_000 }
    const { agentDir, store, channel: instance1 } = makeHarness(clock)
    const proj = await store.createProject({ name: 'Cross Instance Clock' })
    const layout = store.layoutFor(proj.slug)

    const instance2 = new ProjectChannelStore({
      agentDir,
      env: {},
      now: () => clock.value,
    })

    // Same clock tick across two store instances and different targets MUST stay strictly monotonic
    const c1 = await instance1.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: 'First channel message',
    })
    const c2 = await instance1.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: 'Second channel message',
    })
    const t1 = await instance2.appendMessage(proj.slug, {
      target: 'thr_1',
      author: { kind: 'human' },
      content: 'Later thread message at same clock tick',
    })
    expect([c1.timestamp, c2.timestamp, t1.timestamp]).toEqual([
      1_000, 1_001, 1_002,
    ])
    const presence = await instance2.getPresenceMetrics(proj.slug)
    expect(presence.lastHumanChannelMessageAt).toBe(1_001)
    expect(presence.lastHumanAnyMessageAt).toBe(1_002)
    expect(presence.lastHumanThreadId).toBe('thr_1')

    // Removing .clock.json recovers project-wide max across channel + threads cleanly
    rmSync(join(layout.channelDir, '.clock.json'))
    const instance3 = new ProjectChannelStore({
      agentDir,
      env: {},
      now: () => clock.value,
    })
    const t2 = await instance3.appendMessage(proj.slug, {
      target: 'thr_2',
      author: { kind: 'human' },
      content: 'Recovered after missing clock file',
    })
    expect(t2.timestamp).toBe(1_003)

    // Oversized attachment metadata rejected at boundary before writing
    await expect(
      instance1.appendMessage(proj.slug, {
        target: 'channel',
        author: { kind: 'coordinator' },
        content: 'Huge description',
        attachedOutputs: [
          {
            kind: 'file',
            label: 'ok',
            pathOrUrl: 'a.txt',
            description: 'x'.repeat(2_001),
          },
        ],
      }),
    ).rejects.toThrow(/2000 characters/i)

    // Growing log beyond 16 MiB remains readable, appendable, and searchable
    const largeProj = await store.createProject({ name: 'Large Stream' })
    const largeLayout = store.layoutFor(largeProj.slug)
    mkdirSync(largeLayout.channelDir, { recursive: true, mode: 0o700 })
    const bigBody = 'M'.repeat(60_000)
    const lines: string[] = []
    for (let i = 0; i < 290; i++) {
      lines.push(
        JSON.stringify({
          id: `msg_bulk_${i}`,
          projectSlug: largeProj.slug,
          target: 'channel',
          author: { kind: 'system' },
          content: bigBody,
          timestamp: 10_000 + i,
        }),
      )
    }
    const bulkPayload = `${lines.join('\n')}\n`
    expect(Buffer.byteLength(bulkPayload, 'utf8')).toBeGreaterThan(
      16 * 1024 * 1024,
    )
    writeFileSync(largeLayout.channelMessagesFile, bulkPayload, { mode: 0o600 })

    const appendedAfter16M = await instance1.appendMessage(largeProj.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: 'Still appendable past 16 MiB',
    })
    expect(appendedAfter16M.timestamp).toBeGreaterThan(10_289)
    const tailRead = await instance1.readMessages(largeProj.slug, 'channel', {
      limit: 2,
    })
    expect(tailRead.messages.map((m) => m.id)).toEqual([
      'msg_bulk_289',
      appendedAfter16M.id,
    ])
    expect(tailRead.hasMore).toBe(true)
    const largePresence = await instance1.getPresenceMetrics(largeProj.slug, {
      now: appendedAfter16M.timestamp,
    })
    expect(largePresence.lastHumanChannelMessageId).toBe(appendedAfter16M.id)
  })

  test('attachment-only messages can be quoted, read back with empty quoted snapshots, and resolve deferred paths atomically', async () => {
    const { store, channel } = makeHarness()
    const proj = await store.createProject({ name: 'Attachment Quotes' })

    const attOnly = await channel.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: '',
      attachedOutputs: [
        { kind: 'file', label: 'shot.png', pathOrUrl: 'shot.png' },
        { kind: 'file', label: 'shot.png', pathOrUrl: 'shot.png' },
        {
          kind: 'file',
          label: 'existing.md',
          pathOrUrl: '/abs/existing.md',
        },
      ],
    })
    const reply = await channel.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'coordinator' },
      content: 'Reviewed the screenshots.',
      quotedMessageId: attOnly.id,
    })
    expect(reply.quotedMessage?.id).toBe(attOnly.id)
    expect(reply.quotedMessage?.content).toBe('shot.png, shot.png, existing.md')

    // Resolve deferred attachment placeholders 1-to-1 (preserving already-resolved outputs)
    const updated = await channel.resolveMessageAttachmentPaths(
      proj.slug,
      'channel',
      attOnly.id,
      [
        { label: 'shot.png', path: '/tmp/herdr-files/t1/shot.png' },
        { label: 'shot.png', path: '/tmp/herdr-files/t1/shot-2.png' },
      ],
    )
    expect(updated?.attachedOutputs).toEqual([
      {
        kind: 'file',
        label: 'shot.png',
        pathOrUrl: '/tmp/herdr-files/t1/shot.png',
      },
      {
        kind: 'file',
        label: 'shot.png',
        pathOrUrl: '/tmp/herdr-files/t1/shot-2.png',
      },
      { kind: 'file', label: 'existing.md', pathOrUrl: '/abs/existing.md' },
    ])

    // Legacy empty-string quotedMessage.content on disk also remains readable
    const layout = store.layoutFor(proj.slug)
    const legacyLine = JSON.stringify({
      id: 'msg_legacy_empty_quote',
      projectSlug: proj.slug,
      target: 'channel',
      author: { kind: 'coordinator' },
      content: 'Legacy reply',
      timestamp: reply.timestamp + 10,
      quotedMessageId: attOnly.id,
      quotedMessage: {
        id: attOnly.id,
        authorKind: 'human',
        content: '',
        timestamp: attOnly.timestamp,
      },
    })
    writeFileSync(layout.channelMessagesFile, `${legacyLine}\n`, {
      flag: 'a',
      mode: 0o600,
    })

    const readBack = await channel.readMessages(proj.slug, 'channel', {
      limit: 10,
    })
    expect(readBack.messages.map((m) => m.id)).toEqual([
      attOnly.id,
      reply.id,
      'msg_legacy_empty_quote',
    ])
    expect(readBack.messages[0]!.attachedOutputs).toEqual(
      updated!.attachedOutputs,
    )
    expect(readBack.messages[2]!.quotedMessage?.content).toBe('')
  })
})
