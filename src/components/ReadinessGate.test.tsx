import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { vi, test, expect, beforeEach } from 'vitest'
import ReadinessGate from './ReadinessGate'

const json = (body: unknown, ok = true, status = 200) =>
  Promise.resolve({ ok, status, json: async () => body } as Response)

const READY = { status: 'ok', ollama: 'ok', ready: true, missing_models: [] }
const MISSING = { status: 'ok', ollama: 'ok', ready: false, missing_models: ['qwen3:8b'] }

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

test('renders the app once the AI services report ready', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(READY))
  renderGate()

  await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
})

test('does not mount the app at all while the first check is in flight', () => {
  vi.mocked(global.fetch).mockImplementation(() => new Promise(() => {}))
  renderGate()

  expect(screen.queryByTestId('app')).not.toBeInTheDocument()
})

test('blocks the app and names the missing models while they download', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(MISSING))
  renderGate()

  await waitFor(() => expect(screen.getByText('Setting up AI features')).toBeInTheDocument())
  expect(screen.getByText('qwen3:8b')).toBeInTheDocument()
  expect(screen.getByText('ollama pull qwen3:8b')).toBeInTheDocument()
  expect(screen.queryByTestId('app')).not.toBeInTheDocument()
})

test('offers no way past the screen while models are still being prepared', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json(MISSING))
  renderGate()

  await waitFor(() => screen.getByText('Setting up AI features'))
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

test('opens the app automatically once the models finish', async () => {
  vi.mocked(global.fetch)
    .mockImplementationOnce(() => json(MISSING))
    .mockImplementationOnce(() => json(MISSING))
    .mockImplementation(() => json(READY))
  renderGate()

  await waitFor(() => screen.getByText('Setting up AI features'))
  await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
  expect(screen.queryByText('Setting up AI features')).not.toBeInTheDocument()
})

test('explains when Ollama itself is not running', async () => {
  vi.mocked(global.fetch).mockImplementation(() =>
    json({ status: 'degraded', ollama: 'unavailable', ready: false, missing_models: [] })
  )
  renderGate()

  await waitFor(() => expect(screen.getByText(/Ollama is not running yet/)).toBeInTheDocument())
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

test('agent not running: offers an explicit way to continue without AI', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json({ status: 'unavailable' }, false, 503))
  renderGate()

  await waitFor(() => expect(screen.getByText('AI services are not running')).toBeInTheDocument())
  expect(screen.queryByTestId('app')).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /continue without ai features/i }))

  expect(screen.getByTestId('app')).toBeInTheDocument()
})

test('a network error is treated like the agent not running', async () => {
  vi.mocked(global.fetch).mockImplementation(() => Promise.reject(new Error('offline')))
  renderGate()

  await waitFor(() => expect(screen.getByText('AI services are not running')).toBeInTheDocument())
})

test('when the agent comes up while the continue screen is showing, it moves to setup then opens', async () => {
  vi.mocked(global.fetch)
    .mockImplementationOnce(() => json({ status: 'unavailable' }, false, 503))
    .mockImplementationOnce(() => json(MISSING))
    .mockImplementation(() => json(READY))
  renderGate()

  await waitFor(() => screen.getByTestId('app'))
})

test('an agent that predates the ready field is treated as ready', async () => {
  vi.mocked(global.fetch).mockImplementation(() => json({ status: 'ok', ollama: 'ok', chroma: 'ok' }))
  renderGate()

  await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
})
