import { useEffect, useState } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import rehypeRaw from 'rehype-raw'
import { Link2, ArrowLeft, FileText, Tag, Calendar, BookOpen, Loader2, AlertCircle, Edit3, History, Eye, Trash2 } from 'lucide-react'
import { useDeletedPages, useWikiPage } from '../hooks/useWiki'
import { RestorePageButton } from './DeletedPagesView'
import { useTheme } from '../ThemeContext'
import PageEditor from './PageEditor'
import PageHistory from './PageHistory'
import type { Components } from 'react-markdown'
import { typeColor } from '../types'

type PageTab = 'view' | 'edit' | 'history'

/** Pre-process markdown: replace [[WikiLink]] with anchor tags */
function processWikiLinks(content: string, wikiId: string): string {
  return content.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (_match, target, label) => {
    const display = label ?? target
    const href = `/wiki/${wikiId}/page/${target.trim()}`
    return `<a href="${href}" class="wiki-link" data-wiki-link="${target.trim()}">${display}</a>`
  })
}

/** Frontmatter `sources`: the template writes a list of raw/ paths; older pages a count. */
function sourceList(value: unknown): { count: number; paths: string[] } {
  if (Array.isArray(value)) {
    const paths = value.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    return { count: paths.length, paths }
  }
  if (typeof value === 'string' && value.trim()) return { count: 1, paths: [value.trim()] }
  const n = Number(value)
  return { count: Number.isFinite(n) && n > 0 ? n : 0, paths: [] }
}

function FrontmatterBadge({ type }: { type: string }) {
  const color = typeColor(type)
  return (
    <span
      className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium"
      style={{ backgroundColor: `${color}20`, color }}
    >
      {type}
    </span>
  )
}

function TagBadge({ tag }: { tag: string }) {
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-[var(--bg-elevated)] text-[var(--text-secondary)]">
      <Tag size={10} />
      {tag}
    </span>
  )
}

export default function WikiPage() {
  const params = useParams()
  const navigate = useNavigate()
  /* v8 ignore next */
  const wikiId = params.wikiId ?? ''
  /* v8 ignore next */
  const pageId = params['*'] || 'index'
  const { theme } = useTheme()
  const [activeTab, setActiveTab] = useState<PageTab>('view')

  useEffect(() => {
    if (theme === 'brand') {
      import('highlight.js/styles/github.css')
    } else {
      import('highlight.js/styles/tokyo-night-dark.css')
    }
  }, [theme])

  const { page, loading, error, reload } = useWikiPage(wikiId, pageId)
  // Only asked when the page is missing: was it deleted by AI Edit? (AI Edit
  // never deletes the index.)
  const missing = !loading && (Boolean(error) || !page) && pageId !== 'index'
  const { pages: deletedPages, loading: deletedLoading } = useDeletedPages(wikiId, pageId, missing)

  // Reset to view tab when page changes
  useEffect(() => {
    setActiveTab('view')
  }, [pageId])

  if (loading || (missing && deletedLoading)) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="animate-spin text-[var(--accent)]" size={24} />
      </div>
    )
  }

  if (error || !page) {
    // When landing on "index" with no matching file (common in plain-folder mode),
    // show a neutral prompt rather than a red error.
    if (pageId === 'index') {
      return (
        <div className="flex flex-col items-center justify-center h-full gap-3 text-[var(--text-muted)]">
          <FileText size={36} className="opacity-30" />
          <p className="text-sm">Select a file from the sidebar to get started.</p>
        </div>
      )
    }

    const deleted = deletedPages.find((d) => d.slug === pageId)
    if (deleted) {
      return (
        <div className="max-w-3xl mx-auto px-8 py-12">
          <div className="flex items-center gap-3 text-[var(--text-primary)] mb-4">
            <Trash2 size={20} className="text-[var(--text-muted)]" />
            <span className="font-medium">This page was deleted: {pageId}</span>
          </div>
          <p className="text-[var(--text-muted)] text-sm mb-4">
            AI Edit deleted it on {new Date(deleted.deleted_at).toLocaleDateString()}
            {deleted.instruction ? ` ("${deleted.instruction}")` : ''}. You can bring it back as it was.
          </p>
          <div className="flex items-center gap-4">
            <RestorePageButton wikiId={wikiId} slug={deleted.slug} onRestored={reload} />
            <button
              onClick={() => navigate(-1)}
              className="flex items-center gap-2 text-sm text-[var(--accent)] hover:underline"
            >
              <ArrowLeft size={14} />
              Go back
            </button>
          </div>
        </div>
      )
    }
    return (
      <div className="max-w-3xl mx-auto px-8 py-12">
        <div className="flex items-center gap-3 text-[var(--error)] mb-4">
          <AlertCircle size={20} />
          <span className="font-medium">Page not found: {pageId}</span>
        </div>
        <p className="text-[var(--text-muted)] text-sm">
          This page doesn't exist yet. Ask your LLM to create it, or check the spelling.
        </p>
        <button
          onClick={() => navigate(-1)}
          className="mt-4 flex items-center gap-2 text-sm text-[var(--accent)] hover:underline"
        >
          <ArrowLeft size={14} />
          Go back
        </button>
      </div>
    )
  }

  const fm = page.frontmatter
  const title = (fm.title as string) || pageId
  const type = (fm.type as string) || 'page'
  // Handle tags as array or comma-separated string
  const rawTags = fm.tags
  const tags: string[] = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
    ? rawTags.split(',').map((t) => t.trim()).filter(Boolean)
    : []
  const updated = fm.updated as string
  const { count: sources, paths: sourcePaths } = sourceList(fm.sources)

  const processedContent = processWikiLinks(page.content, wikiId)

  const markdownComponents: Components = {
    a({ href, children, className, ...props }) {
      const isWikiLink = (props as Record<string, unknown>)['data-wiki-link']
      if (isWikiLink && href) {
        return (
          <a
            href={href}
            className="wiki-link"
            onClick={(e) => {
              e.preventDefault()
              navigate(href)
            }}

            {...(props as React.AnchorHTMLAttributes<HTMLAnchorElement>)}
          >
            {children}
          </a>
        )
      }
      return (
        <a
          href={href}
          className={className}
          target="_blank"
          rel="noopener noreferrer"
          {...(props as React.AnchorHTMLAttributes<HTMLAnchorElement>)}
        >
          {children}
        </a>
      )
    },
    // Make sure h1 in content doesn't double up with the page title
    h1({ children }) {
      return <h2 className="wiki-prose-h1-demoted">{children}</h2>
    },
  }

  return (
    <div className="flex h-full">
      {/* Main content */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-8 py-10">
          {/* Page header */}
          <div className="mb-8">
            <div className="flex items-center gap-2 mb-3">
              <FrontmatterBadge type={type} />
              {sources > 0 && (
                <span
                  className="flex items-center gap-1 text-xs text-[var(--text-muted)]"
                  title={sourcePaths.length ? sourcePaths.join('\n') : undefined}
                >
                  <BookOpen size={11} />
                  {sources} source{sources !== 1 ? 's' : ''}
                </span>
              )}
              {updated && (
                <span className="flex items-center gap-1 text-xs text-[var(--text-muted)]">
                  <Calendar size={11} />
                  {updated}
                </span>
              )}
            </div>
            <h1 className="text-3xl font-semibold text-[var(--text-primary)] mb-3">{title}</h1>
            {tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {tags.map((t) => (
                  <TagBadge key={t} tag={t} />
                ))}
              </div>
            )}

            {/* Tabs */}
            <div className="flex items-center gap-1 mt-4 border-b border-[var(--border)]">
              <button
                onClick={() => setActiveTab('view')}
                className={`flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === 'view'
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Eye size={14} />
                View
              </button>
              <button
                onClick={() => setActiveTab('edit')}
                className={`flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === 'edit'
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Edit3 size={14} />
                Edit
              </button>
              <button
                onClick={() => setActiveTab('history')}
                className={`flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === 'history'
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <History size={14} />
                History
              </button>
            </div>
          </div>

          {/* Tab content */}
          {activeTab === 'view' && (
            <article className="wiki-prose">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[rehypeHighlight, rehypeRaw]}
                components={markdownComponents}
                skipHtml={false}
              >
                {processedContent}
              </ReactMarkdown>
            </article>
          )}

          {activeTab === 'edit' && (
            <PageEditor
              initialContent={page.content}
              slug={pageId}
              onSave={() => {
                reload()
                setActiveTab('view')
              }}
              onCancel={() => setActiveTab('view')}
              startInEditMode
            />
          )}

          {activeTab === 'history' && (
            <PageHistory
              slug={pageId}
              isOpen
              onRevert={() => {
                reload()
                setActiveTab('view')
              }}
            />
          )}
        </div>
      </div>

      {/* Right panel: backlinks & outgoing links */}
      {(page.backlinks.length > 0 || page.links.length > 0) && (
        <aside className="w-56 flex-shrink-0 border-l border-[var(--border)] overflow-y-auto p-4">
          {page.backlinks.length > 0 && (
            <div className="mb-6">
              <h3 className="text-xs font-semibold text-[var(--text-muted)] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                <Link2 size={11} />
                Backlinks ({page.backlinks.length})
              </h3>
              <ul className="space-y-1">
                {page.backlinks.map((id) => (
                  <li key={id}>
                    <button
                        onClick={() => navigate(`/wiki/${wikiId}/page/${id}`)}
                        className="text-xs text-[var(--link)] hover:text-[var(--text-primary)] text-left w-full truncate hover:underline"
                      >
                        {id.split('/').pop()}
                      </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {page.links.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold text-[var(--text-muted)] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                <FileText size={11} />
                Links ({page.links.length})
              </h3>
              <ul className="space-y-1">
                {page.links.map((link) => (
                  <li key={link}>
                    <button
                      onClick={() => navigate(`/wiki/${wikiId}/page/${link}`)}
                      className="text-xs text-[var(--link)] hover:text-[var(--text-primary)] text-left w-full truncate hover:underline"
                    >
                      {link.split('/').pop()}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </aside>
      )}
    </div>
  )
}
