import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import PageHistory, { hunksToDiff, type Revision } from './PageHistory'
import { renderWithRouter } from '../test-utils'

const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body } as Response)

const REVISIONS: Revision[] = [
  {
    id: 'edit_2', timestamp: '2026-10-29T10:00:00Z', type: 'manual', reason: 'promotion', revision: 3,
    hunks: [{ line_start: 9, line_end: 9, before: 'Director of Platform.', after: 'VP of Platform.' }],
    restorable: true,
  },
  {
    id: 'agent_add_1', timestamp: '2026-10-21T10:00:00Z', type: 'agent_add', action: 'create', revision: 2,
    instruction: 'ADD raw/emails/2026-10-20-offsite.eml', hunks: [], restorable: true,
  },
  {
    id: 'edit_old', timestamp: '2026-10-19T10:00:00Z', type: 'manual', revision: 1, hunks: [], restorable: false,
  },
]

function renderHistory() {
  return renderWithRouter(<PageHistory slug="people/dana" />, { route: '/wiki/w1/page/people/dana', path: '/wiki/:wikiId/page/*' })
}

describe('hunksToDiff', () => {
  it('writes removed lines with - and added lines with +', () => {
    expect(hunksToDiff([{ line_start: 4, line_end: 4, before: 'old', after: 'new\nmore' }])).toBe(
      '@@ line 4 @@\n-old\n+new\n+more'
    )
  })
})

describe('PageHistory', () => {
  beforeEach(() => {
    global.fetch = vi.fn()
  })

  it('lists manual edits and changes the AI made when adding a source', async () => {
    vi.mocked(global.fetch).mockImplementation(() => json({ revisions: REVISIONS }))
    renderHistory()

    expect(await screen.findByText('promotion')).toBeInTheDocument()
    expect(screen.getByText('Added by AI')).toBeInTheDocument()
    expect(screen.getByText('Created from raw/emails/2026-10-20-offsite.eml')).toBeInTheDocument()
  })

  it('shows the diff from the recorded hunks', async () => {
    vi.mocked(global.fetch).mockImplementation(() => json({ revisions: REVISIONS }))
    renderHistory()

    await userEvent.click(await screen.findByRole('button', { name: /diff/i }))
    expect(screen.getByText('-Director of Platform.')).toBeInTheDocument()
    expect(screen.getByText('+VP of Platform.')).toBeInTheDocument()
  })

  it('offers Restore only for older versions that can be restored exactly', async () => {
    vi.mocked(global.fetch).mockImplementation(() => json({ revisions: REVISIONS }))
    renderHistory()

    await screen.findByText('promotion')
    expect(screen.getAllByRole('button', { name: /restore/i })).toHaveLength(1)
  })

  it('restores by revision id, then reloads the history', async () => {
    vi.mocked(global.fetch).mockImplementation((_url, options) =>
      (options as RequestInit | undefined)?.method === 'POST' ? json({ success: true }) : json({ revisions: REVISIONS })
    )
    const onRevert = vi.fn()
    renderWithRouter(<PageHistory slug="people/dana" onRevert={onRevert} />, {
      route: '/wiki/w1/page/people/dana',
      path: '/wiki/:wikiId/page/*',
    })

    await userEvent.click(await screen.findByRole('button', { name: /restore/i }))
    await waitFor(() => expect(onRevert).toHaveBeenCalled())
    const post = vi.mocked(global.fetch).mock.calls.find(([, o]) => (o as RequestInit | undefined)?.method === 'POST')!
    expect(String(post[0])).toMatch(/\/api\/wikis\/w1\/pages\/people%2Fdana\/revert$/)
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ revision_id: 'agent_add_1' })
  })

  it('filters to the AI\'s changes', async () => {
    vi.mocked(global.fetch).mockImplementation(() => json({ revisions: REVISIONS }))
    renderHistory()

    await screen.findByText('promotion')
    await userEvent.click(screen.getByRole('button', { name: 'AI' }))
    expect(screen.queryByText('promotion')).not.toBeInTheDocument()
    expect(screen.getByText('Added by AI')).toBeInTheDocument()
  })
})
