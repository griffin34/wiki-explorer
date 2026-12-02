import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect } from 'vitest'
import AIToast from './AIToast'

interface MockWebSocketLike {
  onmessage: ((e: { data: string }) => void) | null
}

function dispatchWsEvent(event: unknown) {
  const ws = (globalThis as unknown as { WebSocket: { lastInstance: MockWebSocketLike } }).WebSocket
    .lastInstance
  ws.onmessage?.({ data: JSON.stringify(event) })
}

function renderToast() {
  return render(
    <MemoryRouter>
      <AIToast />
    </MemoryRouter>
  )
}

describe('AIToast', () => {
  it('renders nothing when there are no toasts', () => {
    const { container } = renderToast()
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a processing toast, then where ADD filed the source', async () => {
    renderToast()
    dispatchWsEvent({ event: 'ai:ingest:start', data: { wikiId: 'w1', file: '/w/raw/inbox/offsite.eml' } })
    expect(await screen.findByText('Processing file...')).toBeInTheDocument()
    dispatchWsEvent({
      event: 'ai:ingest:done',
      data: {
        wikiId: 'w1',
        file: '/w/raw/inbox/offsite.eml',
        filedAs: 'raw/emails/2026-10-20-offsite.eml',
        pages: ['summaries/offsite.md', 'people/dana.md'],
        wikiPage: 'summaries/offsite',
      },
    })
    expect(await screen.findByText('Added to the wiki')).toBeInTheDocument()
    expect(screen.getByText(/filed as raw\/emails\/2026-10-20-offsite\.eml · 2 pages updated/i)).toBeInTheDocument()
  })

  it('shows the error when ADD fails', async () => {
    renderToast()
    dispatchWsEvent({ event: 'ai:ingest:start', data: { wikiId: 'w1', file: '/w/raw/inbox/a.pdf' } })
    await screen.findByText('Processing file...')
    dispatchWsEvent({ event: 'ai:ingest:error', data: { wikiId: 'w1', file: '/w/raw/inbox/a.pdf', error: 'Kiro CLI: not signed in' } })
    expect(await screen.findByText('Processing failed')).toBeInTheDocument()
    expect(screen.getByText('Kiro CLI: not signed in')).toBeInTheDocument()
  })

  it('dismisses a toast when its close button is clicked', async () => {
    renderToast()
    dispatchWsEvent({ event: 'ai:wiki:created', data: { wikiId: 'w1', page: 'summaries/a', title: 'A summary' } })
    const toastText = await screen.findByText('Wiki page created!')
    const toastEl = toastText.closest('div[class*="animate-slide-in"]') as HTMLElement
    const buttons = toastEl.querySelectorAll('button')
    ;(buttons[buttons.length - 1] as HTMLButtonElement).click()
    await waitFor(() => {
      expect(screen.queryByText('Wiki page created!')).not.toBeInTheDocument()
    })
  })
})
