/**
 * Free local ports for the app's own services (its server and its AI agent
 * service), so another program on a port the app prefers doesn't stop it.
 *
 * A port counts as free only if it can be bound on both loopback addresses.
 * The window loads http://localhost:<port>, and "localhost" can reach ::1,
 * where another program (a Node dev server, for example) may be listening even
 * though 127.0.0.1 is free.
 */
import net from 'net'

/** Whether `host:port` can be bound now. A missing address (no IPv6) counts as free. */
function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')
    })
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)))
  })
}

export async function isPortFree(port: number): Promise<boolean> {
  return (await canBind(port, '127.0.0.1')) && (await canBind(port, '::1'))
}

/** A port the operating system picks, on 127.0.0.1. */
function systemPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

/**
 * The first free port from `preferred`, trying `attempts` ports and skipping
 * `avoid` (ports already given to another of the app's services). If all of
 * those are taken, a free port the operating system picks.
 */
export async function findFreePort(preferred: number, options: { avoid?: number[]; attempts?: number } = {}): Promise<number> {
  const avoid = new Set(options.avoid ?? [])
  const attempts = options.attempts ?? 100
  for (let port = preferred; port < preferred + attempts && port <= 65535; port++) {
    if (!avoid.has(port) && (await isPortFree(port))) return port
  }
  for (let i = 0; i < 10; i++) {
    const port = await systemPort()
    if (!avoid.has(port) && (await isPortFree(port))) return port
  }
  throw new Error('No free network port was found on this computer for the app.')
}
