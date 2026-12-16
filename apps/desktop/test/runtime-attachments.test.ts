import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import { loadExternalImage } from '../src/main/external-images.ts'
import {
  clearApprovedAttachmentPaths,
  inspectPickedFilePaths,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TOTAL_ATTACHMENT_BYTES,
  pickAttachments,
  readBoundedRegularFile,
  storeDesktopAttachments,
} from '../src/main/runtime-attachments.ts'
import {
  createDesktopSession,
  DesktopClientIdTracker,
  submitDesktopMessage,
} from '../src/main/runtime-bridge.ts'
import { localFile } from '../src/renderer/components/draft-files.ts'
import {
  attachmentMimeType,
  isImageMimeType,
} from '../src/shared/attachment-mime.ts'
import { bluePNG, redPNG } from './image-draft-renderer.ts'

describe('runtime-attachments', () => {
  afterEach(() => {
    clearApprovedAttachmentPaths()
  })
  test('explicit external image loads reject local addresses and non-HTTP sources', async () => {
    for (const address of [
      '127.0.0.1',
      '169.254.169.254',
      '[::1]',
      '[::ffff:127.0.0.1]',
    ]) {
      await expect(
        loadExternalImage(`http://${address}/image.png`),
      ).rejects.toThrow('no public network address')
    }
    for (const url of [
      'file:///private/image.png',
      'https://user:pass@example.invalid/image.png',
      'data:image/png;base64,abcd',
    ]) {
      await expect(loadExternalImage(url)).rejects.toThrow(
        'without credentials',
      )
    }
  })
  test('infers common image and document MIME types and detects images', () => {
    expect(attachmentMimeType('diagram.PNG')).toBe('image/png')
    expect(attachmentMimeType('diagram.PNG ', '')).toBe('image/png')
    expect(attachmentMimeType('diagram.png', 'text/plain')).toBe('text/plain')
    expect(attachmentMimeType('file', 'image/jpeg')).toBe('image/jpeg')
    expect(attachmentMimeType('.png')).toBeUndefined()
    expect(attachmentMimeType('spec.md')).toBe('text/markdown')
    expect(attachmentMimeType('report.pdf')).toBe('application/pdf')
    expect(attachmentMimeType('archive.unknownext')).toBeUndefined()
    expect(isImageMimeType('image/webp')).toBe(true)
    expect(isImageMimeType('application/pdf')).toBe(false)
  })

  test('inspectPickedFilePaths reads metadata and rejects directories or oversized files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-desktop-attach-'))
    try {
      const txtPath = join(dir, 'notes.txt')
      const pngPath = join(dir, 'shot.png')
      writeFileSync(txtPath, 'hello attachment', 'utf8')
      writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

      const picked = await inspectPickedFilePaths([txtPath, pngPath])
      expect(picked).toHaveLength(2)
      expect(picked[0]).toMatchObject({
        name: 'notes.txt',
        mimeType: 'text/plain',
        isImage: false,
        path: txtPath,
      })
      expect(picked[1]).toMatchObject({
        name: 'shot.png',
        mimeType: 'image/png',
        isImage: true,
        path: pngPath,
      })

      await expect(inspectPickedFilePaths([dir])).rejects.toThrow(
        'not a regular file',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function storePicked(
    attachments: Awaited<ReturnType<typeof pickAttachments>>,
  ) {
    const stored: Buffer[] = []
    const runtime = {
      blobs: {
        storeInbound: async ({
          bytes,
          filename,
        }: {
          bytes: Buffer
          filename: string
        }) => {
          stored.push(bytes)
          return { id: filename, filename }
        },
      },
    } as unknown as VelaRuntime
    const { steerImages } = await storeDesktopAttachments(runtime, {
      sessionId: 'alpha',
      projectId: null,
      attachments,
    })
    return { stored, steerImages }
  }

  for (const name of ['shot.png', 'note.txt']) {
    for (const sibling of [true, false]) {
      test(`picker preserves trailing space in ${name} with sibling ${sibling}`, async () => {
        const dir = mkdtempSync(join(tmpdir(), 'vela-exact-path-'))
        try {
          const plain = join(dir, name)
          const selected = `${plain} `
          const image = name.endsWith('.png')
          const red = image ? Buffer.from(redPNG, 'base64') : Buffer.from('red')
          const blue = image
            ? Buffer.from(bluePNG, 'base64')
            : Buffer.from('blue')
          writeFileSync(selected, red)
          if (sibling) writeFileSync(plain, blue)
          const check = async (path: string, expected: Buffer) => {
            const files = await pickAttachments([path])
            const data = expected.toString('base64')
            const delivery = await storePicked(files)
            expect({
              path: files[0]?.path,
              preview: files[0]?.dataBase64,
              ...delivery,
            }).toEqual({
              path,
              preview: image ? data : undefined,
              stored: [expected],
              steerImages: image
                ? [{ data, mimeType: 'image/png', blobId: name }]
                : [],
            })
          }
          if (sibling) await check(plain, blue)
          await check(selected, red)
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
    }
  }

  test('picker preview and delivery use the selected bytes even after the file changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-picked-'))
    try {
      const image = join(dir, 'picked.png')
      const note = join(dir, 'note.txt')
      const original = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      writeFileSync(image, original)
      writeFileSync(note, 'note')
      const files = await pickAttachments([image, note])
      expect(files[0]?.dataBase64).toBe(original.toString('base64'))
      expect(files[1]?.dataBase64).toBeUndefined()
      writeFileSync(image, 'changed')
      const { stored } = await storePicked(files)
      expect(stored).toEqual([original, Buffer.from('note')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('storeDesktopAttachments validates all items upfront and stores images vs files properly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-desktop-store-attach-'))
    const storedCalls: Array<{
      filename: string
      mimeType?: string
      size: number
    }> = []
    const fakeRuntime = {
      blobs: {
        storeInbound: async (input: {
          filename: string
          mimeType?: string
          bytes?: Uint8Array
        }) => {
          const idx = storedCalls.length + 1
          storedCalls.push({
            filename: input.filename,
            mimeType: input.mimeType,
            size: input.bytes?.byteLength ?? 0,
          })
          return {
            id: `blob-${idx}`,
            filename: input.filename,
          }
        },
      },
    } as unknown as VelaRuntime

    try {
      const filePath = join(dir, 'data.json')
      writeFileSync(filePath, '{"ok":true}', 'utf8')
      await pickAttachments([filePath])

      const result = await storeDesktopAttachments(fakeRuntime, {
        sessionId: 'sess-1',
        projectId: null,
        attachments: [
          {
            id: 'a1',
            name: 'data.json',
            mimeType: 'application/json',
            size: 11,
            isImage: false,
            path: filePath,
          },
          {
            id: 'a2',
            name: 'clip.png',
            mimeType: 'image/png',
            size: 4,
            isImage: true,
            dataBase64: Buffer.from('abcd').toString('base64'),
          },
        ],
      })

      expect(result.hasNonImageFiles).toBe(true)
      expect(result.steerImages).toHaveLength(1)
      expect(result.promptAttachments).toEqual([
        {
          blobId: 'blob-1',
          name: 'data.json',
          mimeType: 'application/json',
        },
        {
          blobId: 'blob-2',
          name: 'clip.png',
          mimeType: 'image/png',
          inlineOnly: true,
        },
      ])

      const beforeCount = storedCalls.length
      await expect(
        storeDesktopAttachments(fakeRuntime, {
          sessionId: 'sess-1',
          projectId: null,
          attachments: [
            {
              id: 'ok',
              name: 'data.json',
              size: 11,
              isImage: false,
              path: filePath,
            },
            {
              id: 'bad',
              name: 'huge.bin',
              size: MAX_ATTACHMENT_BYTES + 1,
              isImage: false,
              dataBase64: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString(
                'base64',
              ),
            },
          ],
        }),
      ).rejects.toThrow('20 MiB')
      expect(storedCalls.length).toBe(beforeCount)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('enforces count, total bytes, pre-decode base64 limits, and picker-origin registry (#941)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-attach-sec-'))
    const stored: string[] = []
    const runtime = {
      blobs: {
        storeInbound: async (input: { filename: string }) => {
          stored.push(input.filename)
          return { id: `b-${stored.length}`, filename: input.filename }
        },
      },
    } as unknown as VelaRuntime
    try {
      // Unpicked path and missing unpicked path are both rejected with the same origin error.
      const unpicked = join(dir, 'secret.txt')
      writeFileSync(unpicked, 'secret')
      for (const candidate of [unpicked, join(dir, 'missing.txt')]) {
        await expect(
          storeDesktopAttachments(runtime, {
            sessionId: 's1',
            projectId: null,
            attachments: [
              {
                id: 'u1',
                name: 'secret.txt',
                size: 6,
                isImage: false,
                path: candidate,
              },
            ],
          }),
        ).rejects.toThrow('not selected through the file picker')
      }

      // Symlink swapped to an unpicked target after picking is rejected.
      const allowed = join(dir, 'allowed.txt')
      const link = join(dir, 'link.txt')
      writeFileSync(allowed, 'ok')
      symlinkSync(allowed, link)
      await pickAttachments([link])
      rmSync(link)
      symlinkSync(unpicked, link)
      await expect(
        storeDesktopAttachments(runtime, {
          sessionId: 's1',
          projectId: null,
          attachments: [
            { id: 'l1', name: 'link.txt', size: 6, isImage: false, path: link },
          ],
        }),
      ).rejects.toThrow('not selected through the file picker')

      // More than MAX_ATTACHMENTS_PER_MESSAGE across attachments + legacyImages is rejected.
      await expect(
        storeDesktopAttachments(runtime, {
          sessionId: 's1',
          projectId: null,
          attachments: Array.from(
            { length: MAX_ATTACHMENTS_PER_MESSAGE },
            (_, i) => ({
              id: `a-${i}`,
              name: `f-${i}.txt`,
              size: 1,
              isImage: false,
              dataBase64: 'YQ==',
            }),
          ),
          legacyImages: [{ data: 'YQ==', mimeType: 'image/png' }],
        }),
      ).rejects.toThrow(`${MAX_ATTACHMENTS_PER_MESSAGE}`)

      // Oversized dataBase64 and legacyImages are rejected BEFORE Buffer.from runs.
      const tooLong = 'A'.repeat(4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3) + 4)
      const fromSpy = spyOn(Buffer, 'from')
      try {
        await expect(
          storeDesktopAttachments(runtime, {
            sessionId: 's1',
            projectId: null,
            attachments: [
              {
                id: 'big',
                name: 'big.bin',
                size: MAX_ATTACHMENT_BYTES + 3,
                isImage: false,
                dataBase64: tooLong,
              },
            ],
          }),
        ).rejects.toThrow('20 MiB')
        await expect(
          storeDesktopAttachments(runtime, {
            sessionId: 's1',
            projectId: null,
            legacyImages: [{ data: tooLong, mimeType: 'image/png' }],
          }),
        ).rejects.toThrow('20 MiB')
        expect(fromSpy).not.toHaveBeenCalled()
      } finally {
        fromSpy.mockRestore()
      }

      // Total bytes across attachments + legacyImages capped at MAX_TOTAL_ATTACHMENT_BYTES.
      const chunk = Buffer.alloc(MAX_ATTACHMENT_BYTES).toString('base64')
      await expect(
        storeDesktopAttachments(runtime, {
          sessionId: 's1',
          projectId: null,
          attachments: [
            {
              id: 'c1',
              name: 'c1.bin',
              size: MAX_ATTACHMENT_BYTES,
              isImage: false,
              dataBase64: chunk,
            },
            {
              id: 'c2',
              name: 'c2.bin',
              size: MAX_ATTACHMENT_BYTES,
              isImage: false,
              dataBase64: chunk,
            },
          ],
          legacyImages: [
            {
              data: Buffer.alloc(
                MAX_TOTAL_ATTACHMENT_BYTES - 2 * MAX_ATTACHMENT_BYTES + 1,
              ).toString('base64'),
              mimeType: 'image/png',
            },
          ],
        }),
      ).rejects.toThrow('50 MiB')
      expect(stored).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('submitDesktopMessage leaves zero orphan sessions and releases picker leases only on success (#941)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-attach-orphan-'))
    const created: string[] = []
    const deleted: string[] = []
    let failStore = false
    let failPrompt = false
    const runtime = {
      sessions: {
        create: async () => {
          const id = `new-${created.length + 1}`
          created.push(id)
          return {
            id,
            projectId: null,
            kind: 'work',
            driver: 'vela',
            name: null,
            state: 'idle',
            updatedAt: new Date().toISOString(),
          }
        },
        delete: async (id: string) => {
          deleted.push(id)
          return true
        },
        status: async () => ({ activeRunId: undefined }),
      },
      blobs: {
        storeInbound: async (input: { filename: string }) => {
          if (failStore) throw new Error('ENOSPC')
          return { id: 'blob-1', filename: input.filename }
        },
      },
      prompt: async () => {
        if (failPrompt) throw new Error('prompt failed')
        return { inserted: false, eventId: 'evt-1' }
      },
    } as unknown as VelaRuntime
    try {
      const unpicked = join(dir, 'unpicked.txt')
      writeFileSync(unpicked, 'nope')
      await expect(
        submitDesktopMessage(runtime, false, new DesktopClientIdTracker(), {
          method: 'submit',
          channel: 'local',
          message: {
            text: 'hi',
            attachments: [
              {
                id: 'a1',
                name: 'unpicked.txt',
                size: 4,
                isImage: false,
                path: unpicked,
              },
            ],
          },
        }),
      ).rejects.toThrow('not selected through the file picker')
      expect(created).toEqual([])
      expect(deleted).toEqual([])

      const note = join(dir, 'note.txt')
      writeFileSync(note, 'hello')
      const [picked] = await pickAttachments([note])

      // Failure during storeInbound deletes the newly created standalone session and keeps the lease.
      failStore = true
      await expect(
        submitDesktopMessage(runtime, false, new DesktopClientIdTracker(), {
          method: 'submit',
          channel: 'local',
          message: { text: 'hi', attachments: [picked!] },
        }),
      ).rejects.toThrow('ENOSPC')
      expect(created).toEqual(['new-1'])
      expect(deleted).toEqual(['new-1'])

      // Failure during prompt also keeps the lease so retrying works without re-picking.
      failStore = false
      failPrompt = true
      await expect(
        submitDesktopMessage(runtime, false, new DesktopClientIdTracker(), {
          method: 'submit',
          channel: 'local',
          message: { text: 'hi', attachments: [picked!] },
        }),
      ).rejects.toThrow('prompt failed')

      // Successful submit consumes the lease; reusing the same un-repicked attachment fails.
      failPrompt = false
      const res = await submitDesktopMessage(
        runtime,
        false,
        new DesktopClientIdTracker(),
        {
          method: 'submit',
          channel: 'local',
          message: { text: 'hi', attachments: [picked!] },
        },
      )
      expect(res.outcome).toBe('posted')
      await expect(
        submitDesktopMessage(runtime, false, new DesktopClientIdTracker(), {
          method: 'submit',
          channel: 'local',
          message: { text: 'again', attachments: [picked!] },
        }),
      ).rejects.toThrow('not selected through the file picker')

      // Picked images are NOT registered in approvedAttachmentPaths; stripping dataBase64 fails.
      const imgPath = join(dir, 'picked.png')
      writeFileSync(imgPath, Buffer.from(redPNG, 'base64'))
      const [pickedImg] = await pickAttachments([imgPath])
      expect(pickedImg?.dataBase64).toBe(redPNG)
      const { dataBase64: _stripped, ...strippedImg } = pickedImg!
      await expect(
        submitDesktopMessage(runtime, false, new DesktopClientIdTracker(), {
          method: 'submit',
          channel: 'local',
          message: { text: 'spoof', attachments: [strippedImg] },
        }),
      ).rejects.toThrow('not selected through the file picker')

      // Replacing an approved canonical regular file with a symlink after pick is rejected.
      const victim = join(dir, 'victim.txt')
      const canonicalNote = join(dir, 'swap-me.txt')
      writeFileSync(victim, 'top-secret')
      writeFileSync(canonicalNote, 'benign')
      const [pickedSwap] = await pickAttachments([canonicalNote])
      rmSync(canonicalNote)
      symlinkSync(victim, canonicalNote)
      await expect(
        submitDesktopMessage(runtime, false, new DesktopClientIdTracker(), {
          method: 'submit',
          channel: 'local',
          message: { text: 'swap', attachments: [pickedSwap!] },
        }),
      ).rejects.toThrow('not selected through the file picker')
      await expect(
        readBoundedRegularFile(canonicalNote, 1024, '"swap-me.txt"'),
      ).rejects.toThrow()
      await expect(
        readBoundedRegularFile('/dev/null', 1024, '"null"'),
      ).rejects.toThrow('not a regular file')

      // readBoundedRegularFile rejects stat.size > maxBytes and files growing past maxBytes without
      // reading more than maxBytes + 1 bytes into memory.
      const big = join(dir, 'big.bin')
      writeFileSync(big, Buffer.alloc(100, 0x41))
      await expect(
        readBoundedRegularFile(big, 10, '"big.bin"'),
      ).rejects.toThrow('20 MiB')
      const probe = await open(big, 'r')
      const handleProto = Object.getPrototypeOf(probe) as typeof probe
      await probe.close()
      let maxRequested = 0
      const statSpy = spyOn(handleProto, 'stat').mockResolvedValueOnce({
        isFile: () => true,
        size: 10,
      } as Awaited<ReturnType<typeof probe.stat>>)
      const origRead = handleProto.read
      const readSpy = spyOn(handleProto, 'read').mockImplementation(function (
        this: typeof probe,
        buffer: unknown,
        offset?: unknown,
        length?: unknown,
        position?: unknown,
      ) {
        if (typeof length === 'number' && length > maxRequested) {
          maxRequested = length
        }
        return origRead.call(
          this,
          buffer as never,
          offset as never,
          length as never,
          position as never,
        )
      })
      try {
        await expect(
          readBoundedRegularFile(big, 10, '"big.bin"'),
        ).rejects.toThrow('20 MiB')
        expect(maxRequested).toBeLessThanOrEqual(11)
      } finally {
        statSpy.mockRestore()
        readSpy.mockRestore()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('localFile reads dropped non-image files via FileReader and rejects >20 MiB upfront (#941)', async () => {
    const huge = {
      name: 'huge.bin',
      type: 'application/octet-stream',
      size: MAX_ATTACHMENT_BYTES + 1,
    } as File
    const hugeDraft = localFile(huge)
    expect(hugeDraft.error).toContain('20 MiB')
    expect(hugeDraft.read).toBeUndefined()

    const OriginalFileReader = globalThis.FileReader
    class MockFileReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      readAsDataURL() {
        this.result = 'data:text/plain;base64,bm90ZQ=='
        this.onload?.()
      }
    }
    globalThis.FileReader = MockFileReader as unknown as typeof FileReader
    try {
      const draft = localFile(
        new File(['note'], 'notes.txt', { type: 'text/plain' }),
      )
      expect(draft.ready).toBeUndefined()
      expect(draft.read).toBeDefined()
      const [att] = await draft.read!()
      expect(att).toMatchObject({
        name: 'notes.txt',
        isImage: false,
        dataBase64: 'bm90ZQ==',
      })
      expect(att?.path).toBeUndefined()
    } finally {
      globalThis.FileReader = OriginalFileReader
    }
  })

  test('createDesktopSession forwards model for project sessions and submitDesktopMessage supplies Lark attachment text', async () => {
    const createCalls: Array<Record<string, unknown>> = []
    const larkSubmits: Array<{
      channel: string
      input: Record<string, unknown>
    }> = []
    const fakeRuntime = {
      bindings: {
        list: async () => [],
      },
      projects: {
        get: async (id: string) => ({
          id,
          name: 'Proj',
          cwd: '/tmp/proj',
          archived: false,
        }),
      },
      sessions: {
        create: async (input: Record<string, unknown>) => {
          createCalls.push(input)
          return {
            id: 'sess-proj-1',
            projectId: input.projectId ?? null,
            kind: input.kind ?? 'work',
            name: input.name ?? null,
            state: 'idle',
            updatedAt: new Date().toISOString(),
          }
        },
        setThinkingLevel: async () => 'medium',
      },
      blobs: {
        storeInbound: async (input: { filename: string }) => ({
          id: 'blob-lark-1',
          filename: input.filename,
        }),
      },
      channels: {
        submit: async (channel: string, input: Record<string, unknown>) => {
          larkSubmits.push({ channel, input })
          return { outcome: 'posted', sessionId: 'oc_1', messageId: 'msg-1' }
        },
      },
    } as unknown as VelaRuntime

    await createDesktopSession(fakeRuntime, {
      projectId: 'proj-1',
      name: 'Feature',
      model: 'openai/gpt-5.4',
    })
    expect(createCalls[0]).toMatchObject({
      projectId: 'proj-1',
      kind: 'work',
      model: 'openai/gpt-5.4',
      name: 'Feature',
    })

    const res = await submitDesktopMessage(
      fakeRuntime,
      true,
      new DesktopClientIdTracker(),
      {
        method: 'submit',
        channel: 'lark',
        message: {
          chatId: 'oc_1',
          sessionId: 'sess-lark-1',
          text: '   ',
          attachments: [
            {
              id: 'a1',
              name: 'spec.md',
              mimeType: 'text/markdown',
              size: 5,
              isImage: false,
              dataBase64: Buffer.from('# hi\n').toString('base64'),
            },
          ],
        },
      },
    )
    expect(res.outcome).toBe('posted')
    expect(larkSubmits).toHaveLength(1)
    expect(larkSubmits[0]?.input).toMatchObject({
      chatId: 'oc_1',
      sessionId: 'sess-lark-1',
      text: '[Attached: spec.md]',
      attachments: [
        {
          blobId: 'blob-lark-1',
          name: 'spec.md',
          mimeType: 'text/markdown',
        },
      ],
    })
  })
})
