import type * as Os from 'node:os'
import { connect as netConnect, createServer, type Server, type Socket } from 'node:net'
import { Server as SshServer, utils, type Connection } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startSshExpose, type StartedSshExpose } from './serve-ssh-expose'
import { parseSshExposeTarget } from './serve-ssh-expose-target'

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof Os>()
  return { ...actual, userInfo: () => ({ username: 'defaultuser' }) }
})

// Why ssh2's own keygen: node crypto emits PKCS8 PEM ("BEGIN PRIVATE KEY"), which ssh2's
// Server rejects as an unsupported host-key format; utils.generateKeyPairSync emits OpenSSH.
const SERVER_HOST_KEY = utils.generateKeyPairSync('ed25519').private

function hostKeyBase64(pem: string): string {
  const parsed = utils.parseKey(pem)
  if (parsed instanceof Error || Array.isArray(parsed)) {
    throw new Error('test host key did not parse')
  }
  return parsed.getPublicSSH().toString('base64')
}

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('no address'))
        return
      }
      resolve(address.port)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

/** A currently-free TCP port: reserve by listening, release, reuse. */
async function freePort(): Promise<number> {
  const probe = createServer()
  const port = await listen(probe)
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

function readOnce(socket: Socket): Promise<Buffer> {
  return new Promise((resolve) => socket.once('data', resolve))
}

/** ssh2 Server that accepts password auth and honors tcpip-forward by listening locally. */
class TestRelay {
  server: SshServer
  port = 0
  readonly forwardedServers = new Set<Server>()
  private readonly openSockets = new Set<Socket>()
  private readonly clients = new Set<Connection>()

  constructor() {
    this.server = new SshServer({ hostKeys: [SERVER_HOST_KEY] }, (client: Connection) => {
      this.clients.add(client)
      client.on('close', () => this.clients.delete(client))
      client
        .on('authentication', (ctx) => {
          if (ctx.method === 'password' && ctx.password === 'secret') {
            ctx.accept()
            return
          }
          ctx.reject(['password'])
        })
        .on('ready', () => {
          client.on('request', (accept, _reject, name, info) => {
            if (name !== 'tcpip-forward' || !accept) {
              return
            }
            const bind = info as { bindAddr: string; bindPort: number }
            const forwardServer = createServer((socket) => {
              this.openSockets.add(socket)
              socket.on('close', () => this.openSockets.delete(socket))
              // Why the actual listen port as destPort, not bind.bindPort: forwarded-tcpip's
              // dest fields are the address the remote client *connected to* (RFC 4254 §5.1),
              // and ssh2's client matches its forwarding table by it — with a dynamic bind
              // (port 0) the requested port never matches the ephemeral one and the channel
              // gets rejected before 'tcp connection' fires.
              const destPort =
                forwardServer.address() && typeof forwardServer.address() !== 'string'
                  ? (forwardServer.address() as { port: number }).port
                  : bind.bindPort
              client.forwardOut(
                bind.bindAddr,
                destPort,
                socket.remoteAddress ?? '127.0.0.1',
                socket.remotePort ?? 0,
                (err, channel) => {
                  if (err) {
                    socket.destroy()
                    return
                  }
                  socket.pipe(channel).pipe(socket)
                }
              )
            })
            this.forwardedServers.add(forwardServer)
            forwardServer.on('close', () => this.forwardedServers.delete(forwardServer))
            // Why accept inside 'listening' with the bare port number: bindPort 0 asks sshd to
            // pick, and ssh2's client re-keys its forwarding table from the accept reply — an
            // empty accept would leave the table keyed at :0 and blackhole every connection.
            // ssh2's server-side accept takes the chosen port as a number, not an object.
            forwardServer.once('listening', () => {
              const address = forwardServer.address()
              accept(
                address && typeof address !== 'string' && bind.bindPort === 0
                  ? address.port
                  : undefined
              )
            })
            forwardServer.listen(bind.bindPort, bind.bindAddr)
          })
        })
        .on('error', () => {})
    })
  }

  async start(port = 0): Promise<void> {
    this.port = await listen(this.server as unknown as Server, port)
  }

  async close(): Promise<void> {
    for (const socket of this.openSockets) {
      socket.destroy()
    }
    this.openSockets.clear()
    for (const server of this.forwardedServers) {
      server.close()
    }
    this.forwardedServers.clear()
    // Why end() live sessions: Server.close() only stops *new* connections, so without this a
    // "relay restart" leaves the expose client's SSH session alive and no reconnect ever fires.
    for (const client of this.clients) {
      client.end()
    }
    this.clients.clear()
    // Why await: a fire-and-forget close leaves the listener bound until the event loop drains,
    // and a same-port relisten (relay-restart test) then fails with EADDRINUSE.
    await closeServer(this.server as unknown as Server)
  }
}

describe('parseSshExposeTarget', () => {
  it('parses the [user@]host[:port] forms', () => {
    expect(parseSshExposeTarget('example.com')).toEqual({
      host: 'example.com',
      port: 22,
      username: 'defaultuser'
    })
    expect(parseSshExposeTarget('deploy@example.com')).toEqual({
      host: 'example.com',
      port: 22,
      username: 'deploy'
    })
    expect(parseSshExposeTarget('example.com:2222')).toEqual({
      host: 'example.com',
      port: 2222,
      username: 'defaultuser'
    })
    expect(parseSshExposeTarget('deploy@example.com:2222')).toEqual({
      host: 'example.com',
      port: 2222,
      username: 'deploy'
    })
    expect(parseSshExposeTarget(' deploy@[2001:db8::1]:2222 ')).toEqual({
      host: '2001:db8::1',
      port: 2222,
      username: 'deploy'
    })
    expect(parseSshExposeTarget('2001:db8::1')).toEqual({
      host: '2001:db8::1',
      port: 22,
      username: 'defaultuser'
    })
  })

  it('rejects malformed targets', () => {
    for (const target of ['', 'user@', 'host:notaport', 'host:0', 'host:65536', '@:22']) {
      expect(() => parseSshExposeTarget(target), target).toThrow()
    }
  })
})

describe('startSshExpose', () => {
  let relay: TestRelay
  let echoServer: Server
  let echoPort: number
  let expose: StartedSshExpose | null = null
  const echoSockets = new Set<Socket>()

  beforeEach(async () => {
    echoServer = createServer((socket) => {
      echoSockets.add(socket)
      socket.on('close', () => echoSockets.delete(socket))
      socket.pipe(socket)
    })
    echoPort = await listen(echoServer)
    relay = new TestRelay()
    await relay.start()
  })

  afterEach(async () => {
    await expose?.stop()
    expose = null
    await relay.close()
    for (const socket of echoSockets) {
      socket.destroy()
    }
    echoSockets.clear()
    await closeServer(echoServer)
  })

  const startTestExpose = (
    overrides: Partial<Parameters<typeof startSshExpose>[0]> = {}
  ): Promise<StartedSshExpose> =>
    startSshExpose({
      target: `tester@127.0.0.1:${relay.port}`,
      remotePort: 0,
      localPort: echoPort,
      password: 'secret',
      hostKeyPolicy: 'accept-new',
      knownHostsContents: '',
      tryAgent: false,
      reconnectDelayMs: () => 20,
      ...overrides
    })

  it('reverse-forwards relay loopback traffic to the local port', async () => {
    expose = await startTestExpose()
    // Why: remotePort 0 asks the relay to pick; the test relay is a real TCP listener, so
    // the binding must be its actual ephemeral port, not the requested 0.
    const binding = expose.binding()
    expect(binding).not.toBeNull()
    expect(binding!.port).toBeGreaterThan(0)
    expect(expose.advertisedAddress()).toBe(`127.0.0.1:${binding!.port}`)
    const forwardServer = [...relay.forwardedServers][0]
    expect(forwardServer).toBeDefined()
    if (!forwardServer!.listening) {
      await new Promise<void>((resolve) => forwardServer!.once('listening', resolve))
    }
    const relayPort = (forwardServer!.address() as { port: number }).port
    expect(binding!.port).toBe(relayPort)

    const socket = netConnect(relayPort, '127.0.0.1')
    const echoed = readOnce(socket)
    socket.write('ping')
    expect((await echoed).toString()).toBe('ping')
    socket.destroy()
  })

  it('strict policy accepts a matching known_hosts entry', async () => {
    const knownHosts = `[127.0.0.1]:${relay.port} ssh-ed25519 ${hostKeyBase64(SERVER_HOST_KEY)}`
    expose = await startTestExpose({ hostKeyPolicy: 'strict', knownHostsContents: knownHosts })
    expect(expose.binding()?.host).toBe('127.0.0.1')
  })

  it('strict policy rejects an unknown host key', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(
      startTestExpose({ hostKeyPolicy: 'strict', knownHostsContents: '' })
    ).rejects.toThrow()
    errorSpy.mockRestore()
  })

  it('reconnects and re-forwards after the relay drops', async () => {
    // Why a fixed remotePort here: the dynamic-port case re-requests 0 after reconnect and the
    // restarted relay picks a *new* ephemeral port, so 'listening' fires on a different binding —
    // a fixed port is the only shape where "same forward restored" is checkable.
    const remotePort = await freePort()
    const statuses: string[] = []
    expose = await startTestExpose({
      remotePort,
      onStatus: (s) => statuses.push(s.state)
    })
    expect(relay.forwardedServers.size).toBe(1)
    const relayPort = relay.port

    // Why close-and-relisten on the same port: that is what a relay restart looks like.
    await relay.close()
    relay = new TestRelay()
    await relay.start(relayPort)

    await vi.waitFor(
      () => {
        expect(statuses.filter((s) => s === 'listening').length).toBeGreaterThanOrEqual(2)
      },
      { timeout: 5000 }
    )
    expect(relay.forwardedServers.size).toBe(1)
  })

  it('does not reconnect after stop()', async () => {
    const statuses: string[] = []
    expose = await startTestExpose({ onStatus: (s) => statuses.push(s.state) })
    await expose.stop()
    await relay.close()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(statuses.filter((s) => s === 'reconnecting')).toEqual([])
    expect(statuses.at(-1)).toBe('stopped')
  })
})
