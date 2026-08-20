/**
 * Forward SSH tunnel for a paired runtime environment: the in-app equivalent of
 * `ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort> <sshTarget>`. Lets the desktop
 * client reach a serve port that `--expose-ssh` reverse-forwarded onto a relay's loopback.
 *
 * Mirrors serve-ssh-expose.ts (direction flipped: `forwardOut` + a local listener instead of
 * `forwardIn`) and shares its auth/host-key config via ssh-client-config.ts. Tunnels are
 * keyed by environment id and kept alive across calls; `ensureTunnel` is idempotent.
 */
import { createServer, type Server, type Socket } from 'node:net'
import { Client } from 'ssh2'
import type { KnownRuntimeEnvironment } from '../../shared/runtime-environments'
import {
  buildSshClientConnectConfig,
  resolveKnownHostsEntries,
  type SshClientAuthOptions
} from './ssh-client-config'
import { parseSshExposeTarget } from './serve-ssh-expose-target'

const LOG_PREFIX = '[runtime-env] ssh tunnel'

export type StartedRuntimeEnvironmentTunnel = {
  /** The loopback port the rewritten endpoint should dial. */
  localPort: number
  stop: () => Promise<void>
}

export type RuntimeEnvironmentTunnelOptions = SshClientAuthOptions & {
  /** Test seam: reconnect backoff override. */
  reconnectDelayMs?: (attempt: number) => number
}

const RECONNECT_BASE_DELAY_MS = 1000
const RECONNECT_MAX_DELAY_MS = 30_000

function nextReconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS)
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    // Why port 0: the OS picks a free loopback port, so concurrent environment tunnels never
    // collide on a hardcoded number.
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('tunnel listener has no address'))
        return
      }
      resolve(address.port)
    })
  })
}

/** One environment's forward tunnel: SSH client up, local listener piping via forwardOut. */
export async function startRuntimeEnvironmentTunnel(
  environment: KnownRuntimeEnvironment,
  options: RuntimeEnvironmentTunnelOptions = {}
): Promise<StartedRuntimeEnvironmentTunnel> {
  const tunnel = environment.tunnel
  if (!tunnel) {
    throw new Error(`Environment ${environment.name} has no SSH tunnel configured`)
  }
  const target = parseSshExposeTarget(tunnel.sshTarget)
  // Why a test-only seam: the production path carries no interactive credential prompt, so an
  // in-process relay test can only authenticate through an env-injected password + accept-new.
  const testPassword = process.env.ORCA_TEST_SSH_TUNNEL_PASSWORD
  if (testPassword !== undefined && options.password === undefined) {
    options = {
      ...options,
      password: testPassword,
      hostKeyPolicy: 'accept-new',
      knownHostsContents: '',
      tryAgent: false
    }
  }
  const entries = resolveKnownHostsEntries(options)
  const delayFor = options.reconnectDelayMs ?? nextReconnectDelayMs
  const log = (message: string): void => console.log(`${LOG_PREFIX}: ${message}`)

  let stopped = false
  let reconnectAttempts = 0
  let reconnectTimer: NodeJS.Timeout | null = null
  let activeClient: Client | null = null
  const activeSockets = new Set<Socket>()

  const destroyActiveSockets = (): void => {
    for (const socket of activeSockets) {
      socket.destroy()
    }
  }

  const connectClient = (): Promise<Client> =>
    new Promise((resolve, reject) => {
      const client = new Client()
      let settled = false
      const fail = (error: Error): void => {
        if (settled) {
          return
        }
        settled = true
        client.end()
        reject(error)
      }
      client.once('ready', () => {
        settled = true
        activeClient = client
        reconnectAttempts = 0
        resolve(client)
      })
      client.once('error', (err) => fail(err))
      client.on('close', () => {
        destroyActiveSockets()
        if (activeClient === client) {
          activeClient = null
        }
        if (!settled || stopped) {
          return
        }
        scheduleReconnect()
      })
      client.connect(
        buildSshClientConnectConfig(
          target,
          { ...options, identityFile: tunnel.identityFile ?? options.identityFile },
          entries,
          LOG_PREFIX
        )
      )
    })

  const scheduleReconnect = (): void => {
    const delay = delayFor(reconnectAttempts)
    reconnectAttempts += 1
    log(`connection lost; reconnecting in ${delay}ms`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (stopped) {
        return
      }
      connectClient().catch((error: unknown) => {
        if (stopped) {
          return
        }
        log(`reconnect failed: ${error instanceof Error ? error.message : String(error)}`)
        scheduleReconnect()
      })
    }, delay)
  }

  log(`connecting to ${target.username}@${target.host}:${target.port}`)
  await connectClient()

  const server = createServer((socket) => {
    activeSockets.add(socket)
    socket.on('close', () => activeSockets.delete(socket))
    socket.on('error', () => socket.destroy())
    const client = activeClient
    if (!client) {
      socket.destroy()
      return
    }
    client.forwardOut(
      '127.0.0.1',
      // Why the listener's own port as srcPort: forwarded-tcpip src is informational; the
      // relay's sshd ignores it, and a fixed value keeps the pipe deterministic.
      (server.address() as { port: number }).port,
      '127.0.0.1',
      tunnel.remotePort,
      (err, channel) => {
        if (err) {
          socket.destroy()
          return
        }
        socket.pipe(channel).pipe(socket)
        channel.on('close', () => socket.destroy())
        channel.on('error', () => socket.destroy())
        socket.on('close', () => channel.close())
      }
    )
  })
  const localPort = await listen(server)
  log(`listening on 127.0.0.1:${localPort} -> ${target.host}:127.0.0.1:${tunnel.remotePort}`)

  const stop = (): Promise<void> => {
    if (stopped) {
      return Promise.resolve()
    }
    stopped = true
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    destroyActiveSockets()
    const client = activeClient
    activeClient = null
    return new Promise((resolve) => {
      server.close(() => {
        if (!client) {
          resolve()
          return
        }
        client.once('close', () => resolve())
        client.end()
        // Why: ssh2 may never emit 'close' on a torn-down transport; quit must not hang.
        setTimeout(resolve, 2000).unref()
      })
    })
  }

  return { localPort, stop }
}

/** Process-level registry: one live tunnel per environment id, shared by every RPC path. */
export class RuntimeEnvironmentSshTunnelManager {
  private readonly tunnels = new Map<string, StartedRuntimeEnvironmentTunnel>()

  async ensureTunnel(
    environment: KnownRuntimeEnvironment,
    options: RuntimeEnvironmentTunnelOptions = {}
  ): Promise<{ localPort: number }> {
    const existing = this.tunnels.get(environment.id)
    if (existing) {
      return { localPort: existing.localPort }
    }
    const started = await startRuntimeEnvironmentTunnel(environment, options)
    this.tunnels.set(environment.id, started)
    return { localPort: started.localPort }
  }

  async closeAll(): Promise<void> {
    const pending = [...this.tunnels.values()].map((tunnel) => tunnel.stop())
    this.tunnels.clear()
    await Promise.all(pending)
  }
}

export const runtimeEnvironmentSshTunnelManager = new RuntimeEnvironmentSshTunnelManager()
