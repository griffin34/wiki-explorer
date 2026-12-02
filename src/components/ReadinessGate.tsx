import { useEffect, useState, type ReactNode } from 'react'
import { Loader2, AlertTriangle, LogIn, Download } from 'lucide-react'
import { api } from '../utils/api'

/** The fields of GET /api/ai/status (the agent service's /health) this gate reads. */
interface AIHealth {
  ready?: boolean
  /** e.g. "Kiro CLI" */
  backend_name?: string
  installed?: boolean
  signed_in?: boolean
  detail?: string
  /** The sign-in command as a user would type it, e.g. "kiro-cli login" */
  sign_in_hint?: string | null
  install_url?: string | null
}

type Phase = 'checking' | 'unreachable' | 'not-ready' | 'ready' | 'skipped'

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

const Code = ({ children }: { children: ReactNode }) => (
  <code className="px-1 rounded bg-[var(--bg-elevated)] text-[var(--text-primary)]">{children}</code>
)

const ClearsOnItsOwn = () => (
  <p className="text-xs text-[var(--text-muted)]">This screen clears on its own when it's done.</p>
)

/**
 * Keeps the whole app closed until the AI agent is usable: the agent service
 * is running and its agent CLI (Kiro CLI by default) is installed and signed
 * in. Children are not even mounted while blocked, so nothing can start an AI
 * job that would fail.
 *
 * The desktop app runs the same check before opening its window, with buttons
 * to install and sign in. This screen covers the browser (run from source).
 *
 * If the agent service is not running at all, the user may explicitly
 * continue without AI features. If it is running but the agent CLI isn't
 * ready, there is no way past this screen.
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
          if (data.ready === true) {
            setPhase('ready')
            return
          }
          setHealth(data)
          setPhase('not-ready')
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
          Wiki Explorer could not reach its AI agent service. Start it (for example with{' '}
          <Code>./scripts/start-ai.sh</Code>) and this screen will clear on its own.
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

  const name = health?.backend_name || 'the AI agent'

  if (health?.installed === false) {
    return (
      <Screen>
        <div role="status" aria-live="polite" className="space-y-4">
          <Download size={28} className="mx-auto text-[var(--accent)]" />
          <h1 className="text-lg font-semibold text-[var(--text-primary)]">Wiki Explorer needs {name}</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Wiki Explorer does its AI work with {name}, using your own account.{' '}
            {health.install_url ? (
              <>
                Install it from{' '}
                <a href={health.install_url} target="_blank" rel="noopener noreferrer" className="text-[var(--accent)] underline">
                  {health.install_url}
                </a>
                , then sign in.
              </>
            ) : (
              'Install it, then sign in.'
            )}
          </p>
          <ClearsOnItsOwn />
        </div>
      </Screen>
    )
  }

  if (health?.installed && health.signed_in === false) {
    return (
      <Screen>
        <div role="status" aria-live="polite" className="space-y-4">
          <LogIn size={28} className="mx-auto text-[var(--accent)]" />
          <h1 className="text-lg font-semibold text-[var(--text-primary)]">Sign in to {name}</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Wiki Explorer uses your {name} account for its AI work.
            {health.sign_in_hint && (
              <>
                {' '}
                Run <Code>{health.sign_in_hint}</Code> in a terminal and follow the steps.
              </>
            )}
          </p>
          <ClearsOnItsOwn />
        </div>
      </Screen>
    )
  }

  return (
    <Screen>
      <div role="status" aria-live="polite" className="space-y-4">
        <Loader2 size={28} className="mx-auto animate-spin text-[var(--accent)]" />
        <h1 className="text-lg font-semibold text-[var(--text-primary)]">Getting the AI agent ready</h1>
        <p className="text-sm text-[var(--text-secondary)]">
          {health?.detail || 'The AI agent is still starting. Wiki Explorer opens as soon as it is ready.'}
        </p>
      </div>
    </Screen>
  )
}
