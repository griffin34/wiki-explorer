import { useEffect, useState, type ReactNode } from 'react'
import { Loader2, AlertTriangle } from 'lucide-react'
import { api } from '../utils/api'

/** The fields of GET /api/ai/status (the agent's /health) this gate reads. */
interface AIHealth {
  ready?: boolean
  ollama?: string
  missing_models?: string[]
}

type Phase = 'checking' | 'unreachable' | 'preparing' | 'ready' | 'skipped'

interface ReadinessGateProps {
  children: ReactNode
  /** How often to re-check while blocked. */
  pollMs?: number
}

function Screen({ children }: { children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--bg-base)] p-6">
      <div className="max-w-md w-full text-center space-y-4">{children}</div>
    </div>
  )
}

/**
 * Keeps the whole app closed until the AI services are fully available:
 * Ollama running and every required model installed. Children are not even
 * mounted while blocked, so nothing can call an unready backend.
 *
 * If the agent service is not running at all, the user may explicitly
 * continue without AI features (the documented "basic mode"). If it is
 * running but still preparing, there is no way past this screen.
 */
export default function ReadinessGate({ children, pollMs = 2000 }: ReadinessGateProps) {
  const [phase, setPhase] = useState<Phase>('checking')
  const [health, setHealth] = useState<AIHealth | null>(null)
  const done = phase === 'ready' || phase === 'skipped'

  useEffect(() => {
    if (done) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const check = async () => {
      try {
        const res = await fetch(api('/api/ai/status'))
        if (cancelled) return
        if (!res.ok) {
          setPhase('unreachable')
        } else {
          const data = (await res.json()) as AIHealth
          if (cancelled) return
          // An agent that predates the `ready` field is treated as ready.
          if (data.ready === false) {
            setHealth(data)
            setPhase('preparing')
          } else {
            setPhase('ready')
            return
          }
        }
      } catch {
        if (cancelled) return
        setPhase('unreachable')
      }
      timer = setTimeout(check, pollMs)
    }

    void check()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [done, pollMs])

  if (done) return <>{children}</>

  if (phase === 'checking') {
    return (
      <Screen>
        <div role="status" aria-label="Checking AI services" className="flex justify-center">
          <Loader2 size={28} className="animate-spin text-[var(--accent)]" />
        </div>
      </Screen>
    )
  }

  if (phase === 'unreachable') {
    return (
      <Screen>
        <AlertTriangle size={28} className="mx-auto text-[var(--warning,#f9e2af)]" />
        <h1 className="text-lg font-semibold text-[var(--text-primary)]">AI services are not running</h1>
        <p className="text-sm text-[var(--text-secondary)]">
          Wiki Explorer could not reach its AI agent. Start it (for example with{' '}
          <code className="px-1 rounded bg-[var(--bg-elevated)]">./scripts/start-ai.sh</code>) and this
          screen will clear on its own.
        </p>
        <button
          onClick={() => setPhase('skipped')}
          className="px-4 py-2 rounded-lg border border-[var(--border)] text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
        >
          Continue without AI features
        </button>
      </Screen>
    )
  }

  const missing = health?.missing_models ?? []
  const ollamaDown = health?.ollama !== undefined && health.ollama !== 'ok'

  return (
    <Screen>
      <div role="status" aria-live="polite" className="space-y-4">
        <Loader2 size={28} className="mx-auto animate-spin text-[var(--accent)]" />
        <h1 className="text-lg font-semibold text-[var(--text-primary)]">Setting up AI features</h1>
        {ollamaDown ? (
          <p className="text-sm text-[var(--text-secondary)]">
            Ollama is not running yet. Start Ollama and Wiki Explorer will open as soon as it is up.
          </p>
        ) : missing.length > 0 ? (
          <>
            <p className="text-sm text-[var(--text-secondary)]">
              Waiting for these AI models to finish downloading:
            </p>
            <ul className="text-sm font-mono text-[var(--text-primary)]">
              {missing.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
            <p className="text-xs text-[var(--text-muted)]">
              Not downloading? Run{' '}
              {missing.map((m, i) => (
                <span key={m}>
                  {i > 0 && ', '}
                  <code className="px-1 rounded bg-[var(--bg-elevated)]">ollama pull {m}</code>
                </span>
              ))}
              .
            </p>
          </>
        ) : (
          <p className="text-sm text-[var(--text-secondary)]">
            AI services are still starting. Wiki Explorer will open as soon as they are ready.
          </p>
        )}
      </div>
    </Screen>
  )
}
