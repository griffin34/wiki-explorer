import { describe, it, expect, afterEach } from 'vitest'
import net from 'net'
import { findFreePort, isPortFree } from './ports'

const open: net.Server[] = []

/** Listen on `host:port` (port 0: any) and return the port. */
function occupy(host: string, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen({ port, host }, () => {
      open.push(server)
      resolve((server.address() as net.AddressInfo).port)
    })
  })
}

/** Whether this machine has an IPv6 loopback. */
async function hasIpv6Loopback(): Promise<boolean> {
  try {
    await occupy('::1')
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))))
})

describe('isPortFree', () => {
  it('sees a port taken on 127.0.0.1', async () => {
    const port = await occupy('127.0.0.1')
    expect(await isPortFree(port)).toBe(false)
  })

  it('sees a port taken only on ::1, which "localhost" can reach', async () => {
    if (!(await hasIpv6Loopback())) return
    const port = await occupy('::1')
    expect(await isPortFree(port)).toBe(false)
  })

  it('reports a port nobody uses as free', async () => {
    const port = await occupy('127.0.0.1')
    await new Promise((r) => open.pop()!.close(r))
    expect(await isPortFree(port)).toBe(true)
  })
})

describe('findFreePort', () => {
  it('returns the preferred port when it is free', async () => {
    const port = await occupy('127.0.0.1')
    await new Promise((r) => open.pop()!.close(r))
    expect(await findFreePort(port)).toBe(port)
  })

  it('moves past ports other programs use', async () => {
    const taken = await occupy('127.0.0.1')
    const found = await findFreePort(taken)
    expect(found).not.toBe(taken)
    expect(found).toBeGreaterThan(taken)
    expect(await isPortFree(found)).toBe(true)
  })

  it("skips ports given to the app's other service", async () => {
    const port = await occupy('127.0.0.1')
    await new Promise((r) => open.pop()!.close(r))
    expect(await findFreePort(port, { avoid: [port] })).not.toBe(port)
  })

  it('lets the system pick a port when every port tried is taken', async () => {
    const taken = await occupy('127.0.0.1')
    const found = await findFreePort(taken, { attempts: 1 })
    expect(found).not.toBe(taken)
    expect(await isPortFree(found)).toBe(true)
  })
})
