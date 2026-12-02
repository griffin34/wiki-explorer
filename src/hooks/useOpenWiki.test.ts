import { renderHook } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useOpenWiki } from './useOpenWiki'

type Call = { url: string; body: { session: string }; keepalive?: boolean }

function calls(): Call[] {
  return vi.mocked(global.fetch).mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse(String((init as RequestInit).body)),
    keepalive: (init as RequestInit).keepalive,
  }))
}

describe('useOpenWiki', () => {
  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) } as Response)
  })

  it('opens the wiki for AI work when shown and closes it when left', () => {
    const { unmount } = renderHook(() => useOpenWiki('w1'))
    expect(calls()).toHaveLength(1)
    expect(calls()[0].url).toMatch(/\/api\/ai\/wikis\/w1\/open$/)

    unmount()
    const [open, close] = calls()
    expect(close.url).toMatch(/\/api\/ai\/wikis\/w1\/close$/)
    expect(close.body.session).toBe(open.body.session)
    expect(close.keepalive).toBe(true)
  })

  it('closes the old wiki and opens the new one when switching, with a new session', () => {
    const { rerender } = renderHook(({ id }) => useOpenWiki(id), { initialProps: { id: 'w1' } })
    rerender({ id: 'w2' })
    const [open1, close1, open2] = calls()
    expect([open1.url, close1.url, open2.url].map((u) => u.split('/api/ai/wikis/')[1])).toEqual([
      'w1/open',
      'w1/close',
      'w2/open',
    ])
    expect(open2.body.session).not.toBe(open1.body.session)
  })

  it('closes the wiki when the window is closed', () => {
    renderHook(() => useOpenWiki('w1'))
    window.dispatchEvent(new Event('pagehide'))
    expect(calls()[1].url).toMatch(/\/w1\/close$/)
  })

  it('does nothing without a wiki id', () => {
    renderHook(() => useOpenWiki(''))
    expect(global.fetch).not.toHaveBeenCalled()
  })
})
