import { afterEach, expect, it, vi } from 'vitest'
import type { WebdavConfig } from '@shared/types'
import { webdavTest } from './webdav'

const config: WebdavConfig = {
  url: 'https://account.infini-cloud.net/dav/',
  username: 'connection-id',
  prefix: '',
  mode: 'archive',
}
const secret = { password: 'app-password' }

afterEach(() => vi.restoreAllMocks())

it.each(['https://account.infini-cloud.net/dav/', 'https://account.teracloud.jp/dav/'])(
  'explains the fields to verify when InfiniCLOUD rejects authentication at %s',
  async url => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
    const result = await webdavTest({ ...config, url }, secret)
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/WebDAV Connection URL, Connection ID, and current Apps Password from My Page/)
    expect(String(fetch.mock.calls[0]?.[0])).toBe(url)
    expect(fetch).toHaveBeenCalledOnce()
  },
)

it('explains generic authentication failures after reaching a WebDAV folder', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 207 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  const result = await webdavTest({ ...config, url: 'https://dav.example.com/' }, secret)
  expect(result.ok).toBe(false)
  expect(result.message).toMatch(/HTTP 401.*app password/)
  expect(fetch.mock.calls.map(([, request]) => request?.method)).toEqual(['PROPFIND', 'PUT'])
})

it('reads back and removes the test file after successful authentication', async () => {
  let testFile: BodyInit | null | undefined
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, request) => {
    switch (request?.method) {
      case 'PROPFIND': return new Response(null, { status: 207 })
      case 'PUT':
        testFile = request.body
        return new Response(null, { status: 201 })
      case 'GET': return new Response(testFile)
      case 'DELETE': return new Response(null, { status: 204 })
      default: throw new Error('Unexpected WebDAV method')
    }
  })
  expect((await webdavTest(config, secret)).ok).toBe(true)
  expect(fetch.mock.calls.map(([, request]) => request?.method)).toEqual(['PROPFIND', 'PUT', 'GET', 'DELETE'])
})
