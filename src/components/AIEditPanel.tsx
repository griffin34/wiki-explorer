import { useState, useCallback } from 'react'
import { useParams } from 'react-router-dom'
import {
  Wand2,
  X,
  ChevronDown,
  ChevronRight,
  Loader2,
  Check,
  AlertTriangle,
  CheckSquare,
  Square,
  Play,
  Eye,
  FileText,
  Diff,
  Send,
  Trash2,
} from 'lucide-react'
import { api } from '../utils/api'

interface EditHunk {
  line_start: number
  line_end: number
  before: string
  after: string
}

interface PageChange {
  page: string  // e.g., "project-team.md"
  revision: number
  hunks: EditHunk[]
  original_content?: string
  edited_content?: string
}

/** A page the AI asked to delete; it's deleted only if the user applies it. */
interface PageDeletion {
  page: string // e.g., "people/marcus.md"
  content: string // the page's text, which the delete removes
}
interface PreviewResult {
  edit_id: string
  instruction: string
  changes: PageChange[]
  affected_pages: string[]
  preview_diff: string
  /** The agent's reply: what it did, or why it changed nothing */
  message?: string
  deletions?: PageDeletion[]
}
/** An earlier exchange, sent with a reply so the AI knows what it said. */
interface EditTurn {
  instruction: string
  reply: string
}
/** The reply the "Make these changes" button sends. */
export const MAKE_CHANGES_REPLY = 'Make the changes you suggested.'

interface AIEditPanelProps {
  /** Whether the panel is open */
  isOpen: boolean
  /** Called when the panel should close */
  onClose: () => void
  /** Called after changes are applied */
  onApplyComplete?: () => void
}

/** Simple unified diff display with highlighting */
function DiffViewer({ diff }: { diff: string }) {
  const lines = diff.split('\n')

  return (
    <div className="font-mono text-xs leading-relaxed overflow-x-auto">
      {lines.map((line, i) => {
        let className = 'px-3 py-0.5 whitespace-pre'
        if (line.startsWith('+') && !line.startsWith('+++')) {
          className += ' bg-[var(--success-faint,rgba(166,227,161,0.12))] text-[var(--success,#a6e3a1)]'
        } else if (line.startsWith('-') && !line.startsWith('---')) {
          className += ' bg-[var(--error-faint,rgba(243,139,168,0.12))] text-[var(--error,#f38ba8)]'
        } else if (line.startsWith('@@')) {
          className += ' text-[var(--accent)] bg-[var(--accent-faint)]'
        } else {
          className += ' text-[var(--text-muted)]'
        }
        return (
          <div key={i} className={className}>
            {line || ' '}
          </div>
        )
      })}
    </div>
  )
}

/** Expandable card for a single page change */
function ChangeCard({
  change,
  selected,
  onToggle,
}: {
  change: PageChange
  selected: boolean
  onToggle: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  
  // Extract page name from "page.md" format
  const pageName = change.page.replace(/\.md$/, '')
  
  // Generate diff from hunks
  const generateDiff = (): string => {
    const lines: string[] = [
      `--- ${change.page}`,
      `+++ ${change.page} (revision ${change.revision})`,
    ]
    for (const hunk of change.hunks) {
      lines.push(`@@ -${hunk.line_start},${hunk.line_end} @@`)
      for (const line of hunk.before.split('\n')) {
        lines.push(`- ${line}`)
      }
      for (const line of hunk.after.split('\n')) {
        lines.push(`+ ${line}`)
      }
    }
    return lines.join('\n')
  }

  return (
    <div
      className={`rounded-lg border transition-colors ${
        selected
          ? 'border-[var(--accent)] bg-[var(--accent-faint)]'
          : 'border-[var(--border)] bg-[var(--bg-surface)]'
      }`}
    >
      <div className="flex items-center gap-3 p-3">
        {/* Checkbox */}
        <button
          onClick={(e) => {
            e.stopPropagation()
            onToggle()
          }}
          className="flex-shrink-0 text-[var(--text-secondary)] hover:text-[var(--accent)] transition-colors"
        >
          {selected ? (
            <CheckSquare size={18} className="text-[var(--accent)]" />
          ) : (
            <Square size={18} />
          )}
        </button>

        {/* Page info */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <FileText size={14} className="text-[var(--text-muted)] flex-shrink-0" />
            <span className="font-medium text-[var(--text-primary)] truncate">{pageName}</span>
            <span className="text-xs text-[var(--text-muted)]">rev {change.revision}</span>
          </div>
          <p className="text-xs text-[var(--text-muted)] truncate">{change.hunks.length} changes</p>
        </div>

        {/* Expand toggle */}
        <button
          onClick={() => setExpanded(!expanded)}
          className="flex items-center gap-1 px-2 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded transition-colors"
        >
          <Diff size={12} />
          Diff
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
      </div>

      {/* Expanded diff view */}
      {expanded && (
        <div className="border-t border-[var(--border)] max-h-64 overflow-y-auto">
          <DiffViewer diff={generateDiff()} />
        </div>
      )}
    </div>
  )
}

/** Card for a page the AI asked to delete */
function DeletionCard({
  deletion,
  selected,
  onToggle,
}: {
  deletion: PageDeletion
  selected: boolean
  onToggle: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const pageName = deletion.page.replace(/\.md$/, '')
  return (
    <div
      className={`rounded-lg border transition-colors ${
        selected
          ? 'border-[var(--error-border,var(--error))] bg-[var(--error-faint)]'
          : 'border-[var(--border)] bg-[var(--bg-surface)]'
      }`}
    >
      <div className="flex items-center gap-3 p-3">
        <button
          onClick={onToggle}
          aria-label={`Select deleting ${pageName}`}
          className="flex-shrink-0 text-[var(--text-secondary)] hover:text-[var(--accent)] transition-colors"
        >
          {selected ? (
            <CheckSquare size={18} className="text-[var(--accent)]" />
          ) : (
            <Square size={18} />
          )}
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <Trash2 size={14} className="text-[var(--error)] flex-shrink-0" />
            <span className="font-medium text-[var(--text-primary)] truncate">{pageName}</span>
          </div>
          <p className="text-xs text-[var(--error)]">Delete page (you can restore it later)</p>
        </div>
        <button
          onClick={() => setExpanded(!expanded)}
          className="flex items-center gap-1 px-2 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded transition-colors"
        >
          <FileText size={12} />
          Page
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
      </div>
      {expanded && (
        <div className="border-t border-[var(--border)] max-h-64 overflow-y-auto">
          <DiffViewer diff={deletion.content.split('\n').map((line) => `- ${line}`).join('\n')} />
        </div>
      )}
    </div>
  )
}

export default function AIEditPanel({ isOpen, onClose, onApplyComplete }: AIEditPanelProps) {
  const { wikiId = '' } = useParams<{ wikiId: string }>()

  const [instruction, setInstruction] = useState('')
  const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null)
  const [selectedSlugs, setSelectedSlugs] = useState<Set<string>>(new Set())
  const [previewing, setPreviewing] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  /** The agent's reply when it changed nothing (not an error: it may have refused for a reason) */
  const [notice, setNotice] = useState<string | null>(null)
  /** The last preview's request and reply, kept so the user can answer the AI. */
  const [lastRun, setLastRun] = useState<{ turns: EditTurn[]; instruction: string; reply: string } | null>(null)
  const [followUp, setFollowUp] = useState('')

  const resetState = useCallback(() => {
    setPreviewResult(null)
    setSelectedSlugs(new Set())
    setError(null)
    setSuccess(null)
    setNotice(null)
  }, [])

  const handleClose = useCallback(() => {
    resetState()
    setInstruction('')
    setLastRun(null)
    setFollowUp('')
    onClose()
  }, [resetState, onClose])

  /** Preview `text`; `turns` are the earlier exchanges when it's a reply to the AI. */
  const runPreview = useCallback(async (text: string, turns: EditTurn[]) => {
    if (!text.trim() || previewing) return

    setPreviewing(true)
    resetState()

    try {
      const res = await fetch(api('/api/ai/edit/preview'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          wiki_id: wikiId,
          instruction: text.trim(),
          history: turns,
        }),
      })

      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        if (res.status === 503 && !data.error) throw new Error('The AI agent service is not running.')
        throw new Error(data.error || `Preview failed (${res.status})`)
      }

      const data = (await res.json()) as PreviewResult
      const deletions = data.deletions ?? []
      setLastRun({ turns, instruction: text.trim(), reply: data.message?.trim() ?? '' })
      setFollowUp('')

      if (data.changes.length === 0 && deletions.length === 0) {
        setNotice(data.message?.trim() || 'The AI made no changes for this instruction.')
      } else {
        setPreviewResult({ ...data, deletions })
        // Select all changes by default
        setSelectedSlugs(new Set([...data.changes.map((c) => c.page), ...deletions.map((d) => d.page)]))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to preview changes')
    } finally {
      setPreviewing(false)
    }
  }, [previewing, wikiId, resetState])

  /** A new instruction starts a new conversation. */
  const handlePreview = useCallback(() => runPreview(instruction, []), [runPreview, instruction])

  /** Answer the AI's last reply, e.g. "Make the changes you suggested." */
  const handleReply = useCallback((reply: string) => {
    if (!lastRun || !reply.trim()) return
    return runPreview(reply, [...lastRun.turns, { instruction: lastRun.instruction, reply: lastRun.reply }])
  }, [lastRun, runPreview])

  const handleApply = useCallback(
    async (applyAll: boolean) => {
      if (!previewResult || applying) return

      const pagesToApply = applyAll
        ? [...previewResult.changes.map((c) => c.page), ...(previewResult.deletions ?? []).map((d) => d.page)]
        : Array.from(selectedSlugs)

      if (pagesToApply.length === 0) {
        setError('No changes selected to apply.')
        return
      }

      setApplying(true)
      setError(null)

      try {
        const res = await fetch(api('/api/ai/edit/apply'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            wiki_id: wikiId,
            edit_id: previewResult.edit_id,
            selected_pages: pagesToApply,
          }),
        })

        if (!res.ok) {
          const data = await res.json().catch(() => ({}))
          throw new Error(data.error || `Apply failed (${res.status})`)
        }

        const data = (await res.json()) as {
          applied_pages: string[]
          revision_count: number
          skipped_pages?: string[]
          deleted_pages?: string[]
        }
        const skipped = data.skipped_pages ?? []
        const applied = data.applied_pages.length
        const deleted = data.deleted_pages?.length ?? 0
        let summary = `Applied ${applied} change${applied === 1 ? '' : 's'}.`
        if (deleted > 0) {
          summary += ` Deleted ${deleted} page${deleted === 1 ? '' : 's'}; you can restore ${deleted === 1 ? 'it' : 'them'} from Deleted pages in the sidebar.`
        }

        if (skipped.length > 0) {
          // Pages edited since the preview are left alone, not overwritten.
          setSuccess(
            `${summary} Skipped ${skipped.join(', ')}: ` +
              'changed since the preview. Preview again to include them.'
          )
          onApplyComplete?.()
          return
        }

        setSuccess(summary)

        // Clear state after successful apply. A delete gets longer, so the
        // user can read where to restore it.
        setTimeout(() => {
          handleClose()
          onApplyComplete?.()
        }, deleted > 0 ? 4000 : 1500)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to apply changes')
      } finally {
        setApplying(false)
      }
    },
    [previewResult, applying, selectedSlugs, wikiId, handleClose, onApplyComplete]
  )

  const toggleSelection = useCallback((slug: string) => {
    setSelectedSlugs((prev) => {
      const next = new Set(prev)
      if (next.has(slug)) {
        next.delete(slug)
      } else {
        next.add(slug)
      }
      return next
    })
  }, [])

  const allPages = previewResult
    ? [...previewResult.changes.map((c) => c.page), ...(previewResult.deletions ?? []).map((d) => d.page)]
    : []

  const toggleAll = useCallback(() => {
    if (!previewResult) return
    if (selectedSlugs.size === allPages.length) {
      setSelectedSlugs(new Set())
    } else {
      setSelectedSlugs(new Set(allPages))
    }
  }, [previewResult, selectedSlugs.size, allPages])

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-[var(--bg-base)] rounded-xl shadow-2xl border border-[var(--border)] max-w-3xl w-full mx-4 max-h-[85vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--border)]">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-lg bg-[var(--accent-faint)]">
              <Wand2 size={18} className="text-[var(--accent)]" />
            </div>
            <div>
              <h2 className="font-semibold text-[var(--text-primary)]">AI Bulk Edit</h2>
              <p className="text-xs text-[var(--text-muted)]">Make changes across multiple pages</p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="p-2 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-lg transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        {/* Instruction input */}
        <div className="px-6 py-4 border-b border-[var(--border)]">
          <label className="block text-sm font-medium text-[var(--text-primary)] mb-2">
            Describe the changes you want to make
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handlePreview()
                }
              }}
              placeholder='e.g., "Replace all mentions of Jessica with Amanda" or "Add #reviewed tag to all entity pages"'
              className="flex-1 px-4 py-2.5 rounded-lg border border-[var(--border)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)] text-sm"
              disabled={previewing}
            />
            <button
              onClick={() => void handlePreview()}
              disabled={!instruction.trim() || previewing}
              className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors text-sm font-medium"
            >
              {previewing ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Eye size={16} />
              )}
              Preview
            </button>
          </div>
        </div>

        {/* Error/Success messages */}
        {error && (
          <div className="mx-6 mt-4 px-4 py-3 rounded-lg bg-[var(--error-faint)] border border-[var(--error-border)] text-[var(--error)] text-sm flex items-center gap-2">
            <AlertTriangle size={16} />
            {error}
          </div>
        )}

        {success && (
          <div className="mx-6 mt-4 px-4 py-3 rounded-lg bg-[var(--success-faint)] border border-[var(--success-border)] text-[var(--success)] text-sm flex items-center gap-2">
            <Check size={16} />
            {success}
          </div>
        )}

        {/* The AI changed nothing, e.g. it only listed what it found. The reply
            scrolls (min-h-0 + overflow) and the reply box under it stays visible. */}
        {notice && (
          <div className="mx-6 my-4 min-h-0 flex flex-col gap-3">
            <div className="min-h-0 overflow-y-auto px-4 py-3 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border)] text-sm text-[var(--text-secondary)]">
              <p className="font-medium text-[var(--text-primary)] mb-1">No pages changed</p>
              <p className="whitespace-pre-wrap">{notice}</p>
            </div>
            {lastRun && (
              <form
                className="flex-shrink-0 flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  void handleReply(followUp)
                }}
              >
                <button
                  type="button"
                  onClick={() => void handleReply(MAKE_CHANGES_REPLY)}
                  className="flex items-center gap-2 px-4 py-2 text-sm rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] transition-colors font-medium flex-shrink-0"
                >
                  <Wand2 size={14} />
                  Make these changes
                </button>
                <input
                  type="text"
                  aria-label="Reply to the AI"
                  value={followUp}
                  onChange={(e) => setFollowUp(e.target.value)}
                  placeholder='Or reply, e.g. "Merge 1 and 3, leave 2"'
                  className="flex-1 min-w-0 px-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)] text-sm"
                />
                <button
                  type="submit"
                  disabled={!followUp.trim()}
                  className="flex items-center gap-1.5 px-3 py-2 text-sm rounded-lg border border-[var(--accent)] text-[var(--accent)] hover:bg-[var(--accent-faint)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex-shrink-0"
                >
                  <Send size={14} />
                  Send
                </button>
              </form>
            )}
          </div>
        )}

        {/* Changes list */}
        {previewResult && (
          <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
            {/* Selection header */}
            <div className="px-6 py-3 border-b border-[var(--border)] bg-[var(--bg-elevated)] flex items-center justify-between">
              <div className="flex items-center gap-3">
                <button
                  onClick={toggleAll}
                  className="text-[var(--text-secondary)] hover:text-[var(--accent)] transition-colors"
                >
                  {selectedSlugs.size === allPages.length ? (
                    <CheckSquare size={16} className="text-[var(--accent)]" />
                  ) : (
                    <Square size={16} />
                  )}
                </button>
                <span className="text-sm text-[var(--text-secondary)]">
                  {selectedSlugs.size} of {allPages.length} pages selected
                </span>
              </div>
              <span className="text-xs text-[var(--text-muted)]">
                Click on a card to expand diff
              </span>
            </div>

            {/* Scrollable changes */}
            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-3">
              {previewResult.message?.trim() && (
                <div className="px-4 py-3 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border)] text-sm text-[var(--text-secondary)] whitespace-pre-wrap">
                  {previewResult.message.trim()}
                </div>
              )}
              {previewResult.changes.map((change) => (
                <ChangeCard
                  key={change.page}
                  change={change}
                  selected={selectedSlugs.has(change.page)}
                  onToggle={() => toggleSelection(change.page)}
                />
              ))}
              {(previewResult.deletions ?? []).map((deletion) => (
                <DeletionCard
                  key={deletion.page}
                  deletion={deletion}
                  selected={selectedSlugs.has(deletion.page)}
                  onToggle={() => toggleSelection(deletion.page)}
                />
              ))}
            </div>

            {/* Action buttons */}
            <div className="px-6 py-4 border-t border-[var(--border)] bg-[var(--bg-surface)] flex items-center justify-between">
              <button
                onClick={handleClose}
                className="px-4 py-2 text-sm rounded-lg border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
              >
                Cancel
              </button>
              <div className="flex gap-2">
                <button
                  onClick={() => void handleApply(false)}
                  disabled={applying || selectedSlugs.size === 0}
                  className="flex items-center gap-2 px-4 py-2 text-sm rounded-lg border border-[var(--accent)] text-[var(--accent)] hover:bg-[var(--accent-faint)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {applying ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Play size={14} />
                  )}
                  Apply Selected ({selectedSlugs.size})
                </button>
                <button
                  onClick={() => void handleApply(true)}
                  disabled={applying}
                  className="flex items-center gap-2 px-4 py-2 text-sm rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {applying ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Check size={14} />
                  )}
                  Apply All ({allPages.length})
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Empty state */}
        {!previewResult && !previewing && !error && !notice && (
          <div className="flex-1 flex flex-col items-center justify-center py-12 text-center">
            <div className="p-4 rounded-full bg-[var(--bg-elevated)] mb-4">
              <Wand2 size={32} className="text-[var(--text-muted)]" />
            </div>
            <p className="text-[var(--text-secondary)] mb-1">
              Enter an instruction to preview changes
            </p>
            <p className="text-xs text-[var(--text-muted)] max-w-md">
              The AI follows this wiki's rules on a copy of it and shows you the changes. Nothing
              changes in your wiki until you apply them.
            </p>
          </div>
        )}

        {/* Loading state */}
        {previewing && (
          <div className="flex-1 flex flex-col items-center justify-center py-12">
            <Loader2 size={32} className="animate-spin text-[var(--accent)] mb-4" />
            <p className="text-[var(--text-secondary)]">The AI is working on a copy of the wiki...</p>
            <p className="text-xs text-[var(--text-muted)] mt-1">This can take a few minutes.</p>
          </div>
        )}
      </div>
    </div>
  )
}
