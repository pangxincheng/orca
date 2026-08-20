import type * as Os from 'node:os'
import { connect as netConnect, createServer, type Server, type Socket } from 'node:net'
import { Server as SshServer, utils, type Connection } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnownRuntimeEnvironment } from '../../shared/runtime-environments'
import {
  startRuntimeEnvironmentTunnel,
  type StartedRuntimeEnvironmentTunnel
} from './runtime-environment-ssh-tunnel'

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof Os>()
  return { ...actual, userInfo: () => ({ username: 'defaultuser' }) }
})

// Why ssh2's own keygen: node crypto emits PKCS8 PEM, which ssh2's Server rejects as an
// unsupported host-key format; utils.generateKeyPairSync emits OpenSSH.
const SERVER_HOST_KEY = utils.generateKeyPairSync('ed25519').private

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

function readOnce(socket: Socket): Promise<Buffer> {
  return new Promise((resolve) => socket.once('data', resolve))
}

function makeEnvironment(sshPort: number, remotePort: number): KnownRuntimeEnvironment {
  return {
    id: 'env-1',
    name: 'gpu-box',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    runtimeId: null,
    tunnel: { sshTarget: `tester@127.0.0.1:${sshPort}`, remotePort },
    endpoints: [
      {
        id: 'ws-env-1',
        kind: 'websocket',
        label: 'WebSocket',
        endpoint: 'ws://relay.example.com:5102/runtime',
        deviceToken: 'token',
        publicKeyB64: 'key'
      }
    ],
    preferredEndpointId: 'ws-env-1'
  }
}

/**
 * ssh2 Server that accepts password auth and answers direct-tcpip (forwardOut) by connecting
 * to the requested local destination — the "remote serve port" the tunnel forwards to.
 */
class TestForwardRelay {
  server: SshServer
  port = 0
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
          client.on('tcpip', (accept, _reject, info) => {
            const channel = accept()
            // Why info.destPort: direct-tcpip's dest is where the client wants to reach — the
            // remote serve port the tunnel was configured with.
            const upstream = netConnect(info.destPort, info.destIP ?? '127.0.0.1')
            this.openSockets.add(upstream)
            upstream.on('close', () => this.openSockets.delete(upstream))
            upstream.on('error', () => channel.close())
            channel.on('close', () => upstream.destroy())
            channel.on('error', () => upstream.destroy())
            upstream.pipe(channel).pipe(upstream)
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
    for (const client of this.clients) {
      client.end()
    }
    this.clients.clear()
    await closeServer(this.server as unknown as Server)
  }
}

describe('startRuntimeEnvironmentTunnel', () => {
  let relay: TestForwardRelay
  let echoServer: Server
  let echoPort: number
  let tunnel: StartedRuntimeEnvironmentTunnel | null = null
  const echoSockets = new Set<Socket>()

  beforeEach(async () => {
    echoServer = createServer((socket) => {
      echoSockets.add(socket)
      socket.on('close', () => echoSockets.delete(socket))
      socket.pipe(socket)
    })
    echoPort = await listen(echoServer)
    relay = new TestForwardRelay()
    await relay.start()
  })

  afterEach(async () => {
    await tunnel?.stop()
    tunnel = null
    await relay.close()
    for (const socket of echoSockets) {
      socket.destroy()
    }
    echoSockets.clear()
    await closeServer(echoServer)
  })

  const startTestTunnel = (
    environment: KnownRuntimeEnvironment
  ): Promise<StartedRuntimeEnvironmentTunnel> =>
    startRuntimeEnvironmentTunnel(environment, {
      password: 'secret',
      hostKeyPolicy: 'accept-new',
      knownHostsContents: '',
      tryAgent: false,
      reconnectDelayMs: () => 20
    })

  it('forward-tunnels the local listener to the remote serve port', async () => {
    tunnel = await startTestTunnel(makeEnvironment(relay.port, echoPort))
    expect(tunnel.localPort).toBeGreaterThan(0)

    const socket = netConnect(tunnel.localPort, '127.0.0.1')
    const echoed = readOnce(socket)
    socket.write('ping')
    expect((await echoed).toString()).toBe('ping')
    socket.destroy()
  })

  it('throws when the environment has no tunnel configured', async () => {
    const environment = makeEnvironment(relay.port, echoPort)
    delete (environment as { tunnel?: unknown }).tunnel
    await expect(startTestTunnel(environment)).rejects.toThrow(/no SSH tunnel/)
  })

  it('reconnects after the relay drops and keeps serving the same local port', async () => {
    tunnel = await startTestTunnel(makeEnvironment(relay.port, echoPort))
    const localPort = tunnel.localPort
    const relayPort = relay.port

    // Why close-and-relisten on the same port: that is what a relay restart looks like.
    await relay.close()
    relay = new TestForwardRelay()
    await relay.start(relayPort)

    // Why poll a raw round-trip instead of asserting inside waitFor: a failed dial (channel
    // error, ECONNREFUSED before reconnect) must reject the attempt so waitFor retries it,
    // not hang the deadline on a readOnce that never resolves.
    const tryRoundTrip = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = netConnect(localPort, '127.0.0.1')
        const timer = setTimeout(() => {
          socket.destroy()
          reject(new Error('round-trip timeout'))
        }, 1000)
        socket.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        socket.once('data', (data) => {
          clearTimeout(timer)
          socket.destroy()
          resolve(data.toString())
        })
        socket.write('ping')
      })
    await vi.waitFor(
      async () => {
        expect(await tryRoundTrip()).toBe('ping')
      },
      { timeout: 8000, interval: 50 }
    )
  })
})
