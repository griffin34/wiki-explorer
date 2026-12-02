import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithRouter } from '../test-utils'
import AIEditPanel, { MAKE_CHANGES_REPLY } from './AIEditPanel'

const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body } as Response)

const preview = (overrides: Record<string, unknown> = {}) => ({
  edit_id: 'edit_1',
  instruction: 'identify duplicates',
  changes: [],
  affected_pages: [],
  preview_diff: '',
  message: '',
  deletions: [],
  ...overrides,
})

const marcusLeeChange = {
  page: 'people/marcus-lee.md',
  revision: 0,
  hunks: [{ line_start: 4, line_end: 4, before: 'Leads Inventory Sync.', after: 'Leads Inventory Sync. Likes chess.' }],
}
const marcusDeletion = { page: 'people/marcus.md', content: '---\ntitle: Marcus\n---\nLikes chess.\n' }

function renderPanel(onApplyComplete = vi.fn()) {
  renderWithRouter(<AIEditPanel isOpen onClose={vi.fn()} onApplyComplete={onApplyComplete} />, {
    route: '/wiki/w1/page/index',
    path: '/wiki/:wikiId/*',
  })
}

/** The JSON body of the nth fetch call. */
const body = (n: number) => JSON.parse(vi.mocked(global.fetch).mock.calls[n][1]?.body as string)

async function askForPreview(text: string) {
  await userEvent.type(screen.getByPlaceholderText(/Replace all mentions/), text)
  await userEvent.click(screen.getByRole('button', { name: /Preview/ }))
}

describe('AIEditPanel', () => {
  beforeEach(() => {
    global.fetch = vi.fn()
  })

  it('lets the user accept suggestions the AI only described', async () => {
    vi.mocked(global.fetch)
      .mockImplementationOnce(() => json(preview({ message: '1. people/marcus.md duplicates people/marcus-lee.md' })))
      .mockImplementationOnce(() =>
        json(preview({
          instruction: `identify duplicates → ${MAKE_CHANGES_REPLY}`,
          changes: [marcusLeeChange],
          deletions: [marcusDeletion],
          affected_pages: ['people/marcus-lee.md', 'people/marcus.md'],
          message: 'Merged Marcus into marcus-lee.',
        }))
      )
    renderPanel()

    await askForPreview('identify duplicates')
    expect(await screen.findByText('No pages changed')).toBeInTheDocument()
    expect(screen.getByText(/duplicates people\/marcus-lee\.md/)).toBeInTheDocument()
    expect(body(0)).toEqual({ wiki_id: 'w1', instruction: 'identify duplicates', history: [] })

    await userEvent.click(screen.getByRole('button', { name: /Make these changes/ }))

    expect(await screen.findByText('2 of 2 pages selected')).toBeInTheDocument()
    expect(body(1)).toEqual({
      wiki_id: 'w1',
      instruction: MAKE_CHANGES_REPLY,
      history: [{ instruction: 'identify duplicates', reply: '1. people/marcus.md duplicates people/marcus-lee.md' }],
    })
    expect(screen.getByText('people/marcus')).toBeInTheDocument()
    expect(screen.getByText(/Delete page/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Apply All \(2\)/ })).toBeInTheDocument()
  })

  it('sends a typed reply with the whole conversation', async () => {
    vi.mocked(global.fetch)
      .mockImplementationOnce(() => json(preview({ message: 'Found 1 and 2.' })))
      .mockImplementationOnce(() => json(preview({ message: 'Which one should I keep?' })))
      .mockImplementationOnce(() => json(preview({ message: 'Done nothing.' })))
    renderPanel()

    await askForPreview('identify duplicates')
    await userEvent.type(await screen.findByLabelText('Reply to the AI'), 'Merge 1, leave 2')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await userEvent.type(await screen.findByLabelText('Reply to the AI'), 'Keep the longer one{Enter}')

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(3))
    expect(body(2)).toEqual({
      wiki_id: 'w1',
      instruction: 'Keep the longer one',
      history: [
        { instruction: 'identify duplicates', reply: 'Found 1 and 2.' },
        { instruction: 'Merge 1, leave 2', reply: 'Which one should I keep?' },
      ],
    })
  })

  it('starts a new conversation when the instruction is previewed again', async () => {
    vi.mocked(global.fetch).mockImplementation(() => json(preview({ message: 'Found 1.' })))
    renderPanel()

    await askForPreview('identify duplicates')
    await screen.findByText('No pages changed')
    await userEvent.click(screen.getByRole('button', { name: /Preview/ }))

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2))
    expect(body(1).history).toEqual([])
  })

  it('applies a deletion only when it is selected', async () => {
    const onApplyComplete = vi.fn()
    vi.mocked(global.fetch)
      .mockImplementationOnce(() => json(preview({ changes: [marcusLeeChange], deletions: [marcusDeletion] })))
      .mockImplementationOnce(() =>
        json({ edit_id: 'edit_1', applied_pages: ['people/marcus-lee.md'], revision_count: 1, skipped_pages: [], deleted_pages: [] })
      )
    renderPanel(onApplyComplete)

    await askForPreview('merge duplicates')
    await userEvent.click(await screen.findByRole('button', { name: 'Select deleting people/marcus' }))
    expect(screen.getByText('1 of 2 pages selected')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Apply Selected \(1\)/ }))

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2))
    expect(body(1)).toEqual({ wiki_id: 'w1', edit_id: 'edit_1', selected_pages: ['people/marcus-lee.md'] })
  })

  it('says where to restore deleted pages after applying', async () => {
    vi.mocked(global.fetch)
      .mockImplementationOnce(() => json(preview({ deletions: [marcusDeletion] })))
      .mockImplementationOnce(() =>
        json({ edit_id: 'edit_1', applied_pages: ['people/marcus.md'], revision_count: 1, skipped_pages: [], deleted_pages: ['people/marcus.md'] })
      )
    renderPanel()

    await askForPreview('merge duplicates')
    await userEvent.click(await screen.findByRole('button', { name: /Apply All \(1\)/ }))

    expect(await screen.findByText(/Deleted 1 page; you can restore it from Deleted pages/)).toBeInTheDocument()
    expect(body(1).selected_pages).toEqual(['people/marcus.md'])
  })
})
