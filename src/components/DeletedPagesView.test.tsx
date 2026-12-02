import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Routes, Route } from 'react-router-dom'
import { renderWithRouter } from '../test-utils'
import DeletedPagesView from './DeletedPagesView'

vi.mock('../hooks/useWiki', () => ({
  useDeletedPages: vi.fn(),
  restoreDeletedPage: vi.fn(),
}))
import { useDeletedPages, restoreDeletedPage } from '../hooks/useWiki'

function renderView() {
  renderWithRouter(
    <Routes>
      <Route path="deleted" element={<DeletedPagesView />} />
      <Route path="page/*" element={<div data-testid="page-view">page</div>} />
    </Routes>,
    { route: '/wiki/w1/deleted', path: '/wiki/:wikiId/*' }
  )
}

describe('DeletedPagesView', () => {
  beforeEach(() => {
    vi.mocked(restoreDeletedPage).mockReset()
  })

  it('lists deleted pages with what deleted them', () => {
    vi.mocked(useDeletedPages).mockReturnValue({
      pages: [{
        page: 'people/marcus.md', slug: 'people/marcus', deleted_at: '2026-11-02T10:00:00Z',
        entry_id: 'e1', instruction: 'identify duplicates → Make the changes you suggested.',
      }],
      loading: false,
      reload: vi.fn(),
    })
    renderView()
    expect(screen.getByText('people/marcus')).toBeInTheDocument()
    expect(screen.getByText(/AI Edit: identify duplicates/)).toBeInTheDocument()
  })

  it('restores a page and opens it', async () => {
    const reload = vi.fn()
    vi.mocked(useDeletedPages).mockReturnValue({
      pages: [{ page: 'people/marcus.md', slug: 'people/marcus', deleted_at: '2026-11-02T10:00:00Z', entry_id: 'e1' }],
      loading: false,
      reload,
    })
    vi.mocked(restoreDeletedPage).mockResolvedValue('people/marcus')
    renderView()

    await userEvent.click(screen.getByRole('button', { name: /Restore page/ }))

    expect(await screen.findByTestId('page-view')).toBeInTheDocument()
    expect(restoreDeletedPage).toHaveBeenCalledWith('w1', 'people/marcus')
    expect(reload).toHaveBeenCalled()
  })

  it('shows why a restore failed', async () => {
    vi.mocked(useDeletedPages).mockReturnValue({
      pages: [{ page: 'people/marcus.md', slug: 'people/marcus', deleted_at: '2026-11-02T10:00:00Z', entry_id: 'e1' }],
      loading: false,
      reload: vi.fn(),
    })
    vi.mocked(restoreDeletedPage).mockRejectedValue(new Error('A page with this name exists'))
    renderView()

    await userEvent.click(screen.getByRole('button', { name: /Restore page/ }))

    await waitFor(() => expect(screen.getByText('A page with this name exists')).toBeInTheDocument())
  })

  it('says when nothing was deleted', () => {
    vi.mocked(useDeletedPages).mockReturnValue({ pages: [], loading: false, reload: vi.fn() })
    renderView()
    expect(screen.getByText('No deleted pages.')).toBeInTheDocument()
  })
})
