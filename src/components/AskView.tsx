import { useState, useRef, useEffect, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Components } from 'react-markdown'
import { MessageCircleQuestion, Send, Loader2, BookOpen } from 'lucide-react'
import { api } from '../utils/api'

/** A cited page that exists in the wiki (POST /api/ai/ask). */
interface AskPage {
  page: string
  title: string
}

interface AskResponse {
  answer?: string
  pages?: AskPage[]
  error?: string
}

interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  pages?: AskPage[]
  error?: boolean
}

const WIKI_HREF = '#wiki/'

/**
 * Turn [[target]] and [[target|label]] into markdown links the renderer below
 * can route. The answer comes from a model, so it is rendered as markdown only
 * (no raw HTML).
 */
export function linkWikiLinks(answer: string): string {
  return answer.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (_m, target: string, label?: string) => {
    const name = (label ?? target).trim().replace(/[[\]]/g, '')
    return `[${name}](${WIKI_HREF}${encodeURIComponent(target.trim())})`
  })
}

/** Match a [[link]] target to a cited page: exact id, or the id's last part. */
export function resolveCitedPage(target: string, pages: AskPage[]): string {
  const exact = pages.find((p) => p.page === target)
  if (exact) return exact.page
  const byName = pages.find((p) => p.page.split('/').pop() === target.split('/').pop())
  return byName ? byName.page : target
}

function errorText(status: number, data: AskResponse): string {
  if (status === 503 && !data.error) return 'The AI agent service is not running.'
  return data.error || `The AI agent could not answer (error ${status}).`
}

export default function AskView() {
  const { wikiId = '' } = useParams<{ wikiId: string }>()
  const navigate = useNavigate()
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ behavior: 'smooth' })
  }, [messages])

  const openPage = useCallback(
    (page: string) => navigate(`/wiki/${wikiId}/page/${page}`),
    [navigate, wikiId]
  )

  const submit = useCallback(async () => {
    const question = input.trim()
    if (!question || loading) return

    setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'user', content: question }])
    setInput('')
    setLoading(true)

    const reply = (msg: Omit<Message, 'id' | 'role'>) =>
      setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'assistant', ...msg }])

    try {
      const res = await fetch(api('/api/ai/ask'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wiki_id: wikiId, question }),
      })
      const data = (await res.json().catch(() => ({}))) as AskResponse
      if (!res.ok) {
        reply({ content: errorText(res.status, data), error: true })
        return
      }
      reply({ content: data.answer?.trim() || 'No answer came back.', pages: data.pages ?? [] })
    } catch {
      reply({ content: 'The AI agent service is not running.', error: true })
    } finally {
      setLoading(false)
    }
  }, [input, loading, wikiId])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void submit()
    }
  }

  const answerComponents = (pages: AskPage[]): Components => ({
    a({ href, children }) {
      if (href?.startsWith(WIKI_HREF)) {
        const target = decodeURIComponent(href.slice(WIKI_HREF.length))
        const page = resolveCitedPage(target, pages)
        return (
          <a
            href={`/wiki/${wikiId}/page/${page}`}
            className="wiki-link"
            onClick={(e) => {
              e.preventDefault()
              openPage(page)
            }}
          >
            {children}
          </a>
        )
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      )
    },
  })

  return (
    <div className="min-h-0 flex flex-col h-full bg-[var(--bg-base)]">
      {/* Header */}
      <div className="px-6 py-4 border-b border-[var(--border)] flex-shrink-0">
        <div className="flex items-center gap-2 mb-0.5">
          <MessageCircleQuestion size={18} className="text-[var(--accent)]" />
          <h1 className="text-lg font-semibold text-[var(--text-primary)] flex-1">Ask</h1>
        </div>
        <p className="text-sm text-[var(--text-muted)]">
          The AI reads this wiki and answers from it, citing the pages it used.
        </p>
      </div>

      {/* Messages area */}
      <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
        {messages.length === 0 && !loading ? (
          <div className="flex flex-col items-center justify-center h-full gap-4 text-center py-16">
            <div className="p-4 rounded-full bg-[var(--accent-faint)]">
              <MessageCircleQuestion size={32} className="text-[var(--accent)]" />
            </div>
            <div>
              <p className="text-[var(--text-primary)] font-medium mb-1">Ask anything about your wiki</p>
              <p className="text-sm text-[var(--text-muted)]">
                Try: "What are the main topics?" · "Summarise my notes on X" · "What changed this month?"
              </p>
            </div>
          </div>
        ) : (
          <>
            {messages.map((msg) => (
              <div key={msg.id} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[80%] rounded-xl px-4 py-2.5 text-sm ${
                    msg.role === 'user'
                      ? 'bg-[var(--accent)] text-white'
                      : msg.error
                      ? 'bg-[var(--error-faint,rgba(243,139,168,0.12))] border border-[var(--error-border,rgba(243,139,168,0.3))] text-[var(--error,#f38ba8)]'
                      : 'bg-[var(--bg-surface)] border border-[var(--border)] text-[var(--text-primary)]'
                  }`}
                >
                  {msg.role === 'assistant' && !msg.error ? (
                    <div className="wiki-prose text-sm">
                      <ReactMarkdown remarkPlugins={[remarkGfm]} components={answerComponents(msg.pages ?? [])}>
                        {linkWikiLinks(msg.content)}
                      </ReactMarkdown>
                    </div>
                  ) : (
                    <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                  )}

                  {/* Cited pages */}
                  {msg.pages && msg.pages.length > 0 && (
                    <div className="mt-3 pt-2 border-t border-[var(--border)]">
                      <p className="text-xs font-semibold text-[var(--text-muted)] uppercase tracking-wider flex items-center gap-1 mb-1.5">
                        <BookOpen size={11} />
                        Pages used
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {msg.pages.map((p) => (
                          <button
                            key={p.page}
                            onClick={() => openPage(p.page)}
                            className="px-2 py-0.5 rounded bg-[var(--accent-faint)] text-[var(--accent)] text-xs hover:underline"
                            title={p.page}
                          >
                            {p.title || p.page}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ))}

            {loading && (
              <div className="flex justify-start">
                <div className="bg-[var(--bg-surface)] border border-[var(--border)] rounded-xl px-4 py-2.5 flex items-center gap-2 text-sm text-[var(--text-muted)]">
                  <Loader2 size={14} className="animate-spin" />
                  <span className="animate-pulse">Reading the wiki… this can take a minute.</span>
                </div>
              </div>
            )}
          </>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Input area */}
      <div className="flex-shrink-0 border-t border-[var(--border)] px-6 py-4">
        <div className="flex items-center gap-3 bg-[var(--bg-surface)] border border-[var(--border)] rounded-xl px-4 py-2.5 focus-within:border-[var(--accent-border-strong,var(--accent))]">
          <input
            type="text"
            placeholder="Ask a question about this wiki…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={loading}
            className="flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none disabled:opacity-50"
          />
          <button
            onClick={() => void submit()}
            disabled={!input.trim() || loading}
            aria-label="Ask"
            className="flex-shrink-0 p-1.5 rounded-lg bg-[var(--accent)] text-white disabled:opacity-40 disabled:cursor-not-allowed hover:opacity-90 transition-opacity"
          >
            {loading ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
          </button>
        </div>
      </div>
    </div>
  )
}
