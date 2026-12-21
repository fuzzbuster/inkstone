import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { initI18n, setLocaleAsync, t } from '../../lib/i18n'
import { SharePanel } from './SharePanel'

it('lets the user retry when the sharing status request stalls', async () => {
  await initI18n()
  await setLocaleAsync('en-US', false)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  let reachable = false
  vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => (
    reachable
      ? Promise.resolve(Response.json({ share: null }))
      : new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
  ))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const action = (label: string) => Array.from(document.querySelectorAll('button'))
    .find((button) => button.textContent?.trim() === label)
  const dialog = () => document.querySelector('[role="dialog"]')

  try {
    await act(() => root.render(createElement(StrictMode, null, createElement(SharePanel, {
      targetNote: { id: 'test-note', title: 'Sharing fixture' },
      onClose: vi.fn(),
    }))))
    expect(dialog()?.textContent).toContain(t('share.loading_share_status'))
    expect(action(t('share.generate_public_link'))?.disabled).toBe(true)

    await act(() => vi.advanceTimersByTimeAsync(10_001))
    expect(dialog()?.textContent).toContain(t('api.request_timed_out'))
    expect(action(t('common.retry'))).toBeDefined()

    reachable = true
    await act(() => action(t('common.retry'))?.click())
    expect(action(t('share.generate_public_link'))?.disabled).toBe(false)
    expect(dialog()?.textContent).not.toContain(t('api.request_timed_out'))
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
