import { useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Loader2, RotateCcw, Trash2, AlertTriangle } from 'lucide-react'
import { restoreDeletedPage, useDeletedPages } from '../hooks/useWiki'
import type { DeletedPage } from '../types'

function formatDate(timestamp: string): string {
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? timestamp.split('T')[0] : date.toLocaleString()
}

/** A "Restore page" button that recreates a deleted page and opens it. */
export function RestorePageButton({ wikiId, slug, onRestored }: { wikiId: string; slug: string; onRestored?: () => void }) {
  const navigate = useNavigate()
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const restore = async () => {
    setRestoring(true)
    setError(null)
    try {
      const restored = await restoreDeletedPage(wikiId, slug)
      onRestored?.()
      navigate(`/wiki/${wikiId}/page/${restored}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Restore failed')
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        onClick={() => void restore()}
        disabled={restoring}
        className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-[var(--accent)] text-[var(--accent)] hover:bg-[var(--accent-faint)] disabled:opacity-50 transition-colors"
      >
        {restoring ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
        Restore page
      </button>
      {error && (
        <span className="flex items-center gap-1 text-xs text-[var(--error)]">
          <AlertTriangle size={12} />
          {error}
        </span>
      )}
    </div>
  )
}

function DeletedPageRow({ wikiId, page, onRestored }: { wikiId: string; page: DeletedPage; onRestored: () => void }) {
  return (
    <li className="flex items-start gap-3 p-4 rounded-lg border border-[var(--border)] bg-[var(--bg-surface)]">
      <Trash2 size={16} className="mt-0.5 flex-shrink-0 text-[var(--text-muted)]" />
      <div className="flex-1 min-w-0">
        <p className="font-medium text-[var(--text-primary)] truncate">{page.slug}</p>
        <p className="text-xs text-[var(--text-muted)]">Deleted {formatDate(page.deleted_at)}</p>
        {page.instruction && (
          <p className="mt-1 text-sm text-[var(--text-secondary)] break-words">AI Edit: {page.instruction}</p>
        )}
      </div>
      <RestorePageButton wikiId={wikiId} slug={page.slug} onRestored={onRestored} />
    </li>
  )
}

/** Pages AI Edit deleted, newest first, each with a Restore button. */
export default function DeletedPagesView() {
  const { wikiId = '' } = useParams<{ wikiId: string }>()
  const { pages, loading, reload } = useDeletedPages(wikiId)

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="animate-spin text-[var(--accent)]" size={24} />
      </div>
    )
  }

  return (
    <div className="max-w-3xl mx-auto px-8 py-10">
      <div className="flex items-center gap-3 mb-2">
        <Trash2 size={20} className="text-[var(--accent)]" />
        <h1 className="text-2xl font-semibold text-[var(--text-primary)]">Deleted pages</h1>
      </div>
      <p className="text-sm text-[var(--text-muted)] mb-8">
        Pages that AI Edit deleted. Restoring a page brings back the text it had when it was deleted.
      </p>
      {pages.length === 0 ? (
        <p className="text-[var(--text-muted)]">No deleted pages.</p>
      ) : (
        <ul className="space-y-3">
          {pages.map((page) => (
            <DeletedPageRow key={page.page} wikiId={wikiId} page={page} onRestored={reload} />
          ))}
        </ul>
      )}
    </div>
  )
}
