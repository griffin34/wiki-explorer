// ─── Wiki ─────────────────────────────────────────────────────────────────────

export interface WikiConfig {
  id: string
  name: string
  path: string
  color: string
  createdAt: string
  /** 'wiki' = structured wiki folder (has wiki/ and raw/); 'folder' = plain markdown folder */
  mode?: 'wiki' | 'folder'
  stats?: {
    pageCount: number
    sourceCount: number
    lastActivity: string
  }
}

// ─── Wiki Pages ───────────────────────────────────────────────────────────────

export interface WikiPageMeta {
  id: string
  title: string
  type: PageType
  tags: string[]
  sources: number
  created: string
  updated: string
  links: string[]
  wordCount: number
  excerpt: string
}

export interface WikiPageDetail {
  id: string
  frontmatter: Record<string, unknown>
  content: string
  links: string[]
  backlinks: string[]
}

/**
 * A page's frontmatter `type`. Free-form: the wiki template lets the AI use any
 * label that fits (person, project, concept, tool, summary, ...).
 */
export type PageType = string

// ─── Graph ────────────────────────────────────────────────────────────────────

export interface GraphNode {
  id: string
  title: string
  type: PageType
  tags: string[]
  linkCount: number
  wordCount: number
  x?: number
  y?: number
  vx?: number
  vy?: number
  fx?: number | null
  fy?: number | null
}

export interface GraphData {
  nodes: GraphNode[]
  links: Array<{ source: string | GraphNode; target: string | GraphNode }>
}

// ─── Other ────────────────────────────────────────────────────────────────────

export interface SearchResult {
  id: string
  title: string
  type: PageType
  excerpt: string
  score: number
}

export interface RawFile {
  path: string
  name: string
  size: number
  modified: string
}

export interface LogEntry {
  header: string
  body: string
}

/** A page AI Edit deleted, which can be restored (GET /api/wikis/:id/deleted-pages). */
export interface DeletedPage {
  /** Path relative to wiki/, e.g. "people/marcus.md" */
  page: string
  /** Page id for routes, e.g. "people/marcus" */
  slug: string
  deleted_at: string
  entry_id: string
  /** The AI Edit instruction behind the delete */
  instruction?: string
}

export type WsEvent =
  | { event: 'file:add'; data: { path: string; wikiId: string } }
  | { event: 'file:change'; data: { path: string; wikiId: string } }
  | { event: 'file:remove'; data: { path: string; wikiId: string } }
  | { event: 'ai:ingest:start'; data: { wikiId: string; file: string } }
  | {
      event: 'ai:ingest:done'
      data: {
        wikiId: string
        file: string
        /** Where the app filed the source, e.g. raw/emails/2026-10-20-offsite.eml */
        filedAs?: string
        /** Wiki pages the agent created or changed (paths relative to wiki/) */
        pages?: string[]
        /** The summary page id, if the agent wrote one */
        wikiPage?: string | null
      }
    }
  | { event: 'ai:ingest:error'; data: { wikiId: string; file: string; error: string } }
  | { event: 'ai:wiki:created'; data: { wikiId: string; page: string; title: string; pages?: string[] } }

export const PAGE_TYPE_COLORS: Record<string, string> = {
  overview: '#89b4fa',
  entity: '#a6e3a1',
  concept: '#cba6f7',
  source: '#f9e2af',
  comparison: '#89dceb',
  timeline: '#fab387',
  question: '#f38ba8',
  analysis: '#74c7ec',
  page: '#6c7086',
  // Types the wiki template suggests
  person: '#a6e3a1',
  project: '#fab387',
  summary: '#f9e2af',
}

export const WIKI_DEFAULT_COLORS = [
  '#89b4fa', '#a6e3a1', '#cba6f7', '#f9e2af',
  '#89dceb', '#fab387', '#f38ba8', '#74c7ec',
]

/** Extra colors for page types not in PAGE_TYPE_COLORS. */
const EXTRA_TYPE_COLORS = ['#f5c2e7', '#94e2d5', '#b4befe', '#eba0ac', '#f2cdcd', '#a6adc8']

/** A page type's color: a fixed one for common types, otherwise a stable pick by name. */
export function typeColor(type: string | undefined): string {
  if (!type) return PAGE_TYPE_COLORS.page
  if (PAGE_TYPE_COLORS[type]) return PAGE_TYPE_COLORS[type]
  let hash = 0
  for (const ch of type) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return EXTRA_TYPE_COLORS[hash % EXTRA_TYPE_COLORS.length]
}
