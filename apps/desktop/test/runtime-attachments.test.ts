import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import { loadExternalImage } from '../src/main/external-images.ts'
import {
  inspectPickedFilePaths,
  MAX_ATTACHMENT_BYTES,
  pickAttachments,
  storeDesktopAttachments,
} from '../src/main/runtime-attachments.ts'
import {
  createDesktopSession,
  DesktopClientIdTracker,
  submitDesktopMessage,
} from '../src/main/runtime-bridge.ts'
import {
  attachmentMimeType,
  isImageMimeType,
} from '../src/shared/attachment-mime.ts'
import { bluePNG, redPNG } from './image-draft-renderer.ts'

describe('runtime-attachments', () => {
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

  test('inspectPickedFilePaths reads metadata and rejects directories or oversized files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-desktop-attach-'))
    try {
      const txtPath = join(dir, 'notes.txt')
      const pngPath = join(dir, 'shot.png')
      writeFileSync(txtPath, 'hello attachment', 'utf8')
      writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

      const picked = inspectPickedFilePaths([txtPath, pngPath])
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

      expect(() => inspectPickedFilePaths([dir])).toThrow('not a regular file')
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
