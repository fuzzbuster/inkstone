import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, mergeSettingsPatch } from '@shared/constants'
import type { SessionInfo, UserSettings } from '@shared/types'
import { initI18n } from '../lib/i18n'
import { syncAppearanceToDom } from './session'
import { useUi } from './ui'

vi.mock('../lib/db', () => ({
  localDb: {
    loadSession: vi.fn(),
    saveSession: vi.fn(),
    clearSession: vi.fn(),
    clear: vi.fn(),
  },
  publishBroadcast: vi.fn(),
}))
vi.mock('./notes', () => ({
  useNotes: { getState: () => ({ flush: vi.fn(), pendingCount: 0 }) },
}))

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  await initI18n()
  syncAppearanceToDom(DEFAULT_SETTINGS)
})

afterEach(() => vi.unstubAllGlobals())

describe('appearance synchronization', () => {
  it('does not rewrite the document or notify UI subscribers for unchanged appearance', () => {
    const observer = new MutationObserver(() => {})
    observer.observe(document.documentElement, { attributes: true, subtree: true, childList: true })
    const changed = vi.fn()
    const unsubscribe = useUi.subscribe(changed)
    try {
      syncAppearanceToDom(DEFAULT_SETTINGS)
      syncAppearanceToDom(mergeSettingsPatch(DEFAULT_SETTINGS, {
        editor: { spellcheck: !DEFAULT_SETTINGS.editor.spellcheck },
      }))
      expect(observer.takeRecords()).toHaveLength(0)
      expect(changed).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      observer.disconnect()
    }
  })

  it('applies changed typography immediately without rewriting unrelated root attributes', () => {
    const observer = new MutationObserver(() => {})
    observer.observe(document.documentElement, { attributes: true })
    try {
      syncAppearanceToDom(mergeSettingsPatch(DEFAULT_SETTINGS, { appearance: { proseSize: 20 } }))
      expect(document.documentElement.style.getPropertyValue('--prose-size')).toBe('20px')
      expect(observer.takeRecords().map((record) => record.attributeName)).toEqual(['style'])
    } finally {
      observer.disconnect()
    }
  })
})

describe('settings recovery after reload', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    sessionStorage.clear()
  })

  it('restores the theme when reloaded before the 420 ms debounce', async () => {
    const before = await loadSession(sessionFor('alice'))
    before.get().updateSettings({ appearance: { theme: 'dark' } })
    expect(before.get().settings.appearance.theme).toBe('dark')
    await vi.advanceTimersByTimeAsync(419)
    expect(before.save).not.toHaveBeenCalled()

    const reloaded = await loadSession(sessionFor('alice'))
    expect(reloaded.get().settings.appearance.theme).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    await vi.advanceTimersByTimeAsync(420)
    expect(reloaded.save).toHaveBeenCalledExactlyOnceWith({ appearance: { theme: 'dark' } })
  })

  it('restores in-flight and queued fields with the newest value for the same field', async () => {
    const before = await loadSession(sessionFor('alice'))
    before.save.mockImplementationOnce(() => new Promise(() => {}))
    before.get().updateSettings({ appearance: { theme: 'dark' }, editor: { fontSize: 18 } })
    await vi.advanceTimersByTimeAsync(420)
    expect(before.save).toHaveBeenCalledTimes(1)
    before.get().updateSettings({ appearance: { theme: 'light' } })

    const remote = mergeSettingsPatch(DEFAULT_SETTINGS, { appearance: { proseSize: 21 } })
    const reloaded = await loadSession(sessionFor('alice', remote))
    expect(reloaded.get().settings.appearance).toMatchObject({ theme: 'light', proseSize: 21 })
    expect(reloaded.get().settings.editor.fontSize).toBe(18)
    await vi.advanceTimersByTimeAsync(420)
    expect(reloaded.save).toHaveBeenCalledExactlyOnceWith({
      appearance: { theme: 'light' },
      editor: { fontSize: 18 },
    })
  })

  it('replays queued fields only after an earlier save is acknowledged', async () => {
    const before = await loadSession(sessionFor('alice'))
    let acknowledge!: (settings: UserSettings) => void
    before.save.mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve }))
    const theme = { appearance: { theme: 'dark' } } as const
    before.get().updateSettings(theme)
    await vi.advanceTimersByTimeAsync(420)
    before.get().updateSettings({ editor: { fontSize: 18 } })
    acknowledge(mergeSettingsPatch(DEFAULT_SETTINGS, theme))
    await vi.advanceTimersByTimeAsync(0)

    const remote = mergeSettingsPatch(DEFAULT_SETTINGS, { appearance: { theme: 'light' } })
    const reloaded = await loadSession(sessionFor('alice', remote))
    expect(reloaded.get().settings.appearance.theme).toBe('light')
    await vi.advanceTimersByTimeAsync(420)
    expect(reloaded.save).toHaveBeenCalledExactlyOnceWith({ editor: { fontSize: 18 } })

    const afterAcknowledgement = await loadSession(sessionFor('alice', remote))
    await vi.advanceTimersByTimeAsync(420)
    expect(afterAcknowledgement.save).not.toHaveBeenCalled()
  })

  it('keeps recovered settings offline and retries after the session is confirmed', async () => {
    const alice = sessionFor('alice')
    const before = await loadSession(alice)
    before.get().updateSettings({ appearance: { theme: 'dark' } })

    const reloaded = await loadSession(alice, { offline: true })
    expect(reloaded.get().settings.appearance.theme).toBe('dark')
    await vi.advanceTimersByTimeAsync(420)
    expect(reloaded.save).not.toHaveBeenCalled()

    reloaded.session.mockResolvedValue(alice)
    reloaded.save.mockRejectedValueOnce(new Error('Save failed'))
    await vi.advanceTimersByTimeAsync(1_500)
    expect(reloaded.save).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reloaded.save).toHaveBeenCalledTimes(2)
    expect(reloaded.save).toHaveBeenLastCalledWith({ appearance: { theme: 'dark' } })
  })

  it('does not restore or replay a different account’s patch', async () => {
    const alice = await loadSession(sessionFor('alice'))
    alice.get().updateSettings({ appearance: { theme: 'dark' } })

    const bob = await loadSession(sessionFor('bob'))
    expect(bob.get().settings.appearance.theme).toBe(DEFAULT_SETTINGS.appearance.theme)
    await vi.advanceTimersByTimeAsync(420)
    expect(bob.save).not.toHaveBeenCalled()

    const returned = await loadSession(sessionFor('alice'))
    await vi.advanceTimersByTimeAsync(420)
    expect(returned.save).not.toHaveBeenCalled()
  })

  it('does not replay a cached account’s patch when reconnecting as a different account', async () => {
    const alice = sessionFor('alice')
    const before = await loadSession(alice)
    before.get().updateSettings({ appearance: { theme: 'dark' } })

    const reloaded = await loadSession(alice, { offline: true })
    reloaded.session.mockResolvedValue(sessionFor('bob'))
    await vi.advanceTimersByTimeAsync(420)
    expect(reloaded.get().user?.id).toBe('bob')
    expect(reloaded.get().settings.appearance.theme).toBe(DEFAULT_SETTINGS.appearance.theme)
    expect(reloaded.save).not.toHaveBeenCalled()
  })

  it('discards the patch after the user confirms logout with an unsaved setting', async () => {
    const alice = sessionFor('alice')
    const before = await loadSession(alice)
    before.get().updateSettings({ appearance: { theme: 'dark' } })
    before.save.mockRejectedValueOnce(new Error('Save failed'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.stubGlobal('location', { reload: vi.fn() })
    await before.get().logout()
    expect(before.get().status).toBe('anonymous')

    const reloaded = await loadSession(alice)
    await vi.advanceTimersByTimeAsync(420)
    expect(reloaded.save).not.toHaveBeenCalled()
  })
})

function sessionFor(id: string, settings: UserSettings = DEFAULT_SETTINGS): SessionInfo {
  return {
    user: { id, login: id, name: id, avatarUrl: '', role: 'member', createdAt: 1, username: id },
    site: {
      name: 'Inkstone', initialized: true, registrationOpen: false, r2Enabled: false, kvEnabled: false,
      attachmentStorage: null, realtimeEnabled: false, version: '0.8.0',
    },
    settings,
  }
}

async function loadSession(info: SessionInfo, { offline = false } = {}) {
  vi.clearAllTimers()
  vi.resetModules()
  const { api, ApiError } = await import('../lib/api')
  const { localDb } = await import('../lib/db')
  const { useSession } = await import('./session')
  const session = vi.spyOn(api, 'session')
  if (offline) {
    session.mockRejectedValue(new ApiError(0, 'offline', 'Offline'))
    vi.mocked(localDb.loadSession).mockResolvedValue(info)
  } else {
    session.mockResolvedValue(info)
  }
  const save = vi.spyOn(api.settings, 'save').mockImplementation(async (patch) => mergeSettingsPatch(info.settings, patch))
  vi.spyOn(api, 'logout').mockResolvedValue({ ok: true })
  await useSession.getState().load()
  return { get: useSession.getState, save, session }
}
