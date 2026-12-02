import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Routes, Route } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import AskView, { linkWikiLinks, resolveCitedPage } from './AskView'
import { renderWithRouter } from '../test-utils'

const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body } as Response)

function renderAsk() {
  return renderWithRouter(
    <Routes>
      <Route path="ask" element={<AskView />} />
      <Route path="page/*" element={<div data-testid="page-view">page</div>} />
    </Routes>,
    { route: '/wiki/w1/ask', path: '/wiki/:wikiId/*' }
  )
}

async function ask(question: string) {
  await userEvent.type(screen.getByPlaceholderText(/ask a question/i), question)
  await userEvent.click(screen.getByRole('button', { name: 'Ask' }))
}

describe('linkWikiLinks', () => {
  it('turns [[target]] and [[target|label]] into routable markdown links', () => {
    expect(linkWikiLinks('See [[people/dana]] and [[q3-plan|the plan]].')).toBe(
      'See [people/dana](#wiki/people%2Fdana) and [the plan](#wiki/q3-plan).'
    )
  })
})

describe('resolveCitedPage', () => {
  const pages = [{ page: 'people/dana-reyes', title: 'Dana Reyes' }]
  it('matches a bare page name to the cited page in its folder', () => {
    expect(resolveCitedPage('dana-reyes', pages)).toBe('people/dana-reyes')
  })
  it('keeps an unknown target as it is', () => {
    expect(resolveCitedPage('nobody', pages)).toBe('nobody')
  })
})

describe('AskView', () => {
  beforeEach(() => {
    global.fetch = vi.fn()
  })

  it('sends the question and shows the answer with the cited pages', async () => {
    vi.mocked(global.fetch).mockImplementation(() =>
      json({
        answer: 'Dana Reyes leads Platform. See [[dana-reyes]].',
        pages: [{ page: 'people/dana-reyes', title: 'Dana Reyes' }],
      })
    )
    renderAsk()
    await ask('Who leads Platform?')

    expect(await screen.findByText(/Dana Reyes leads Platform/)).toBeInTheDocument()
    const [url, options] = vi.mocked(global.fetch).mock.calls[0]
    expect(String(url)).toMatch(/\/api\/ai\/ask$/)
    expect(JSON.parse(String((options as RequestInit).body))).toEqual({ wiki_id: 'w1', question: 'Who leads Platform?' })
    expect(screen.getByRole('button', { name: 'Dana Reyes' })).toBeInTheDocument()
  })

  it('opens the cited page when its inline link is clicked', async () => {
    vi.mocked(global.fetch).mockImplementation(() =>
      json({ answer: 'See [[dana-reyes]].', pages: [{ page: 'people/dana-reyes', title: 'Dana Reyes' }] })
    )
    renderAsk()
    await ask('Who?')

    const link = await screen.findByRole('link', { name: 'dana-reyes' })
    expect(link).toHaveAttribute('href', '/wiki/w1/page/people/dana-reyes')
    await userEvent.click(link)
    await waitFor(() => expect(screen.getByTestId('page-view')).toBeInTheDocument())
  })

  it('does not render HTML from the answer', async () => {
    vi.mocked(global.fetch).mockImplementation(() => json({ answer: 'Hi <img src=x onerror="alert(1)">', pages: [] }))
    const { container } = renderAsk()
    await ask('Greeting?')

    await screen.findByText(/^Hi/)
    expect(container.querySelector('img')).toBeNull()
  })

  it('shows the server\'s error, for example when the agent is signed out', async () => {
    vi.mocked(global.fetch).mockImplementation(() => json({ error: 'Kiro CLI: not signed in' }, 401))
    renderAsk()
    await ask('Who?')

    expect(await screen.findByText('Kiro CLI: not signed in')).toBeInTheDocument()
  })
})
