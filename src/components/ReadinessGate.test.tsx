import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { vi, test, expect, beforeEach } from 'vitest'
import ReadinessGate from './ReadinessGate'

const json = (body: unknown, ok = true, status = 200) =>
  Promise.resolve({ ok, status, json: async () => body } as Response)

const BASE = { status: 'unavailable', backend: 'kiro', backend_name: 'Kiro CLI', install_url: 'https://kiro.dev/cli' }
const READY = { ...BASE, status: 'ok', ready: true, installed: true, signed_in: true }
const NOT_INSTALLED = { ...BASE, ready: false, installed: false, signed_in: false }
const SIGNED_OUT = { ...BASE, ready: false, installed: true, signed_in: false, sign_in_hint: 'kiro-cli login' }

function renderGate() {
  return render(
    <ReadinessGate pollMs={10}>
      <div data-testid="app">the app</div>
    </ReadinessGate>
  )
}

beforeEach(() => {
  global.fetch = vi.fn()
})

test('renders the app once the agent is installed and signed in', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(READY))
  renderGate()

  await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
})

test('does not mount the app at all while the first check is in flight', () => {
  vi.mocked(global.fetch).mockImplementation(() => new Promise(() => {}))
  renderGate()

  expect(screen.queryByTestId('app')).not.toBeInTheDocument()
})

test('explains how to install the agent CLI when it is missing', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(NOT_INSTALLED))
  renderGate()

  await waitFor(() => expect(screen.getByText('Wiki Explorer needs Kiro CLI')).toBeInTheDocument())
  expect(screen.getByRole('link', { name: 'https://kiro.dev/cli' })).toHaveAttribute('href', 'https://kiro.dev/cli')
  expect(screen.queryByTestId('app')).not.toBeInTheDocument()
})

test('gives the sign-in command when the agent CLI is signed out', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(SIGNED_OUT))
  renderGate()

  await waitFor(() => expect(screen.getByText('Sign in to Kiro CLI')).toBeInTheDocument())
  expect(screen.getByText('kiro-cli login')).toBeInTheDocument()
  expect(screen.queryByTestId('app')).not.toBeInTheDocument()
})

test('offers no way past the screen while the agent CLI is not ready', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(SIGNED_OUT))
  renderGate()

  await waitFor(() => screen.getByText('Sign in to Kiro CLI'))
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

test('opens the app automatically once sign-in finishes', async () => {
  vi.mocked(global.fetch)
    .mockImplementationOnce(() => json(SIGNED_OUT))
    .mockImplementationOnce(() => json(SIGNED_OUT))
    .mockImplementation(() => json(READY))
  renderGate()

  await waitFor(() => screen.getByText('Sign in to Kiro CLI'))
  await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
  expect(screen.queryByText('Sign in to Kiro CLI')).not.toBeInTheDocument()
})

test('shows the agent service\'s reason for any other not-ready state', async () => {
  vi.mocked(global.fetch).mockImplementation(() =>
    json({ ...BASE, ready: false, installed: true, signed_in: true, detail: 'Kiro CLI did not answer.' })
  )
  renderGate()

  await waitFor(() => expect(screen.getByText('Kiro CLI did not answer.')).toBeInTheDocument())
  expect(screen.queryByTestId('app')).not.toBeInTheDocument()
})

test('an agent service without the ready field does not open the app', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json({ status: 'ok', ollama: 'ok', chroma: 'ok' }))
  renderGate()

  await waitFor(() => expect(screen.getByText('Getting the AI agent ready')).toBeInTheDocument())
  expect(screen.queryByTestId('app')).not.toBeInTheDocument()
})

test('stops polling once ready', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(READY))
  renderGate()

  await waitFor(() => screen.getByTestId('app'))
  const callsWhenReady = vi.mocked(global.fetch).mock.calls.length
  await new Promise((r) => setTimeout(r, 60))

  expect(vi.mocked(global.fetch).mock.calls.length).toBe(callsWhenReady)
})

test('agent service not running: offers an explicit way to continue without AI', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json({ status: 'unavailable' }, false, 503))
  renderGate()

  await waitFor(() => expect(screen.getByText('AI services are not running')).toBeInTheDocument())
  expect(screen.queryByTestId('app')).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /continue without ai features/i }))

  expect(screen.getByTestId('app')).toBeInTheDocument()
})

test('a network error is treated like the agent service not running', async () => {
  vi.mocked(global.fetch).mockImplementation(() => Promise.reject(new Error('offline')))
  renderGate()

  await waitFor(() => expect(screen.getByText('AI services are not running')).toBeInTheDocument())
})

test('when the service comes up while the continue screen is showing, it moves on, then opens', async () => {
  vi.mocked(global.fetch)
    .mockImplementationOnce(() => json({ status: 'unavailable' }, false, 503))
    .mockImplementationOnce(() => json(SIGNED_OUT))
    .mockImplementation(() => json(READY))
  renderGate()

  await waitFor(() => screen.getByTestId('app'))
})
