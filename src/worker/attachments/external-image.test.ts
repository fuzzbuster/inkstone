// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { LIMITS } from '@shared/constants'
import { downloadExternalImage, parsePublicHttpsUrl } from './external-image'

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nngAAAAASUVORK5CYII=', 'base64')

afterEach(() => vi.unstubAllGlobals())

it('uses a bounded public HTTPS route and preserves the actual image bytes', async () => {
  const fetchImage = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/new.png' } }))
    .mockResolvedValueOnce(new Response(image, { headers: { 'Content-Type': 'image/png' } }))
  vi.stubGlobal('fetch', fetchImage)
  const saved = await downloadExternalImage('https://images.example/old.png')
  expect(fetchImage.mock.calls.map(([url]) => url.href)).toEqual([
    'https://images.example/old.png', 'https://images.example/new.png',
  ])
  expect(fetchImage.mock.calls[0]![1]).toMatchObject({ redirect: 'manual', headers: { Accept: 'image/*' } })
  expect(saved).toEqual({ filename: 'new.png', reportedMime: 'image/png', bytes: new Uint8Array(image) })
})

it('rejects redirect destinations outside the public HTTPS policy', async () => {
  const fetchImage = vi.fn().mockResolvedValue(new Response(null, {
    status: 302, headers: { Location: 'https://images.internal/local.png' },
  }))
  vi.stubGlobal('fetch', fetchImage)
  await expect(downloadExternalImage('https://images.example/old.png')).rejects.toMatchObject({ status: 400 })
  expect(fetchImage).toHaveBeenCalledTimes(1)
  expect(parsePublicHttpsUrl('https://user:password@images.example/file')).toBeNull()
  expect(parsePublicHttpsUrl('http://images.example/file')).toBeNull()
  expect(parsePublicHttpsUrl('https://127.0.0.1/file')).toBeNull()
})

it('rejects a mislabeled response and enforces the streamed byte limit', async () => {
  const fetchImage = vi.fn()
    .mockResolvedValueOnce(new Response('text', { headers: { 'Content-Type': 'image/png' } }))
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(LIMITS.attachmentMaxBytes + 1))
        controller.close()
      },
    }), { headers: { 'Content-Type': 'image/png' } }))
  vi.stubGlobal('fetch', fetchImage)
  await expect(downloadExternalImage('https://images.example/1.png')).rejects.toMatchObject({ status: 415 })
  await expect(downloadExternalImage('https://images.example/2.png')).rejects.toMatchObject({ status: 413 })
})
