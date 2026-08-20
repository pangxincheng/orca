import type * as Os from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect as netConnect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server as SshServer, utils, type Connection } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPair, publicKeyToBase64 } from '../../shared/e2ee-crypto'
import { encodePairingOffer, type PairingOffer } from '../../shared/pairing'
import { addEnvironmentFromPairingCode } from '../../shared/runtime-environment-store'
import { runtimeEnvironmentSshTunnelManager } from '../ssh/runtime-environment-ssh-tunnel'
import { getRuntimeEnvironmentStatus } from './runtime-environment-transport-routing'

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

/** ssh2 Server answering direct-tcpip by piping to the requested loopback destination. */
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

// Why an env password: the routing path passes no auth options, so the in-process relay test
// authenticates through the manager's ORCA_TEST_SSH_TUNNEL_PASSWORD seam.
const SSH_TEST_PASSWORD = 'secret'

describe('runtime-environment transport routing with an SSH tunnel', () => {
  let userDataPath: string
  let relay: TestForwardRelay
  let upstreamServer: Server
  let upstreamPort: number
  const upstreamSockets = new Set<Socket>()

  beforeEach(async () => {
    process.env.ORCA_TEST_SSH_TUNNEL_PASSWORD = SSH_TEST_PASSWORD
    userDataPath = mkdtempSync(join(tmpdir(), 'orca-tunnel-routing-'))
    upstreamServer = createServer((socket) => {
      upstreamSockets.add(socket)
      socket.on('close', () => upstreamSockets.delete(socket))
    })
    upstreamPort = await listen(upstreamServer)
    relay = new TestForwardRelay()
    await relay.start()
  })

  afterEach(async () => {
    delete process.env.ORCA_TEST_SSH_TUNNEL_PASSWORD
    await runtimeEnvironmentSshTunnelManager.closeAll()
    await relay.close()
    for (const socket of upstreamSockets) {
      socket.destroy()
    }
    upstreamSockets.clear()
    await closeServer(upstreamServer)
    rmSync(userDataPath, { recursive: true, force: true })
  })

  it('dials the local forward, not the paired relay address, when a tunnel is configured', async () => {
    const keyPair = generateKeyPair()
    const offer: PairingOffer = {
      v: 2,
      endpoint: 'ws://relay.example.com:5102/runtime',
      deviceToken: 'a'.repeat(48),
      publicKeyB64: publicKeyToBase64(keyPair.publicKey)
    }
    const environment = addEnvironmentFromPairingCode(userDataPath, {
      name: 'gpu-box',
      pairingCode: encodePairingOffer(offer),
      tunnel: { sshTarget: `tester@127.0.0.1:${relay.port}`, remotePort: upstreamPort }
    })

    // Why the request still fails: the upstream is a bare TCP listener, not an Orca WebSocket,
    // so the status probe errors — but only after the tunnel routed the dial to loopback.
    const response = await getRuntimeEnvironmentStatus(userDataPath, environment.id, 2000)
    expect(response.ok).toBe(false)
    await vi.waitFor(
      () => {
        expect(upstreamSockets.size).toBeGreaterThan(0)
      },
      { timeout: 5000 }
    )
  })
})
