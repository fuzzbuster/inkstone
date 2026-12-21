import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'

afterEach(() => vi.unstubAllGlobals())

describe('attachment uploads', () => {
  it('uploads every selected file when the server finalizes one attachment at a time', async () => {
    let finalizing = false
    vi.stubGlobal('fetch', async (_url: string, { body }: RequestInit) => {
      if (finalizing) return Response.json({ error: { code: 'conflict' } }, { status: 409 })
      finalizing = true
      await Promise.resolve()
      finalizing = false
      return Response.json({ filename: ((body as FormData).get('file') as File).name }, { status: 201 })
    })

    const [image, document] = await Promise.all([
      api.files.upload(new File(['image bytes'], 'image.png', { type: 'image/png' })),
      api.files.upload(new File(['document bytes'], 'document.txt', { type: 'text/plain' })),
    ])

    expect([image.filename, document.filename]).toEqual(['image.png', 'document.txt'])
  })

  it('allows the next file to upload after a failed request', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { code: 'payload_too_large' } }, { status: 413 }))
      .mockResolvedValueOnce(Response.json({ filename: 'second.txt' }, { status: 201 })))

    const first = api.files.upload(new File(['bytes'], 'first.txt'))
    const second = api.files.upload(new File(['bytes'], 'second.txt'))

    await expect(first).rejects.toMatchObject({ status: 413 })
    await expect(second).resolves.toMatchObject({ filename: 'second.txt' })
  })
})
