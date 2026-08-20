/**
 * `orca serve --expose-ssh`: the in-app equivalent of
 * `ssh -N -R <remotePort>:127.0.0.1:<localPort> <target>` — an ssh2 connection to a relay
 * host that reverse-listens on the relay's loopback and pipes traffic back to the local
 * serve WebSocket port. No system ssh required.
 *
 * Auth and host-key verification live in ssh-client-config.ts, shared with the forward
 * (runtime-environment) tunnel so both directions authenticate identically.
 */
import { createConnection, type Socket } from 'node:net'
import { Client } from 'ssh2'
import {
  buildSshClientConnectConfig,
  resolveKnownHostsEntries,
  type SshClientAuthOptions
} from './ssh-client-config'
import { parseSshExposeTarget } from './serve-ssh-expose-target'

export const DEFAULT_EXPOSE_SSH_REMOTE_PORT = 5102

/** What the relay actually bound after tcpip-forward (0 lets sshd pick). */
export type SshExposeBinding = { host: string; port: number }

const RECONNECT_BASE_DELAY_MS = 1000
const RECONNECT_MAX_DELAY_MS = 30_000
const LOG_PREFIX = '[serve] ssh expose'

export type SshExposeStatus = {
  state: 'connecting' | 'listening' | 'reconnecting' | 'stopped'
  detail?: string
}

export type SshExposeOptions = SshClientAuthOptions & {
  /** `[user@]host[:port]`; user defaults to os.userInfo().username, port to 22. */
  target: string
  /** Port the relay listens on for its loopback. */
  remotePort: number
  /** Local serve WebSocket port, known only after runtimeRpc.start(). */
  localPort: number
  /** Test seam: reconnect backoff override. */
  reconnectDelayMs?: (attempt: number) => number
  onStatus?: (status: SshExposeStatus) => void
}

export type StartedSshExpose = {
  stop: () => Promise<void>
  /** Actual relay binding — null until the first forwardIn succeeds. */
  binding: () => SshExposeBinding | null
  /** `host:remotePort` — the endpoint remote clients dial on the relay. */
  advertisedAddress: () => string | null
}

function nextReconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS)
}

export async function startSshExpose(options: SshExposeOptions): Promise<StartedSshExpose> {
  const target = parseSshExposeTarget(options.target)
  // Why 0 is valid: it asks sshd to pick the port; the reply carries the real binding (and
  // ssh2 re-keys its forwarding table to it, so forwarded connections still match).
  if (
    !Number.isInteger(options.remotePort) ||
    options.remotePort < 0 ||
    options.remotePort > 65535
  ) {
    throw new Error(`Invalid --expose-ssh-port value: ${options.remotePort}`)
  }
  if (!Number.isInteger(options.localPort) || options.localPort < 1 || options.localPort > 65535) {
    throw new Error(`Invalid local port for SSH expose: ${options.localPort}`)
  }
  const entries = resolveKnownHostsEntries(options)
  const delayFor = options.reconnectDelayMs ?? nextReconnectDelayMs
  const log = (message: string): void => console.log(`${LOG_PREFIX}: ${message}`)
  const report = (status: SshExposeStatus): void => options.onStatus?.(status)

  let stopped = false
  let reconnectAttempts = 0
  let reconnectTimer: NodeJS.Timeout | null = null
  let activeClient: Client | null = null
  let boundPort: number | null = null
  const activeSockets = new Set<Socket>()

  const destroyActiveSockets = (): void => {
    for (const socket of activeSockets) {
      socket.destroy()
    }
  }

  const connectOnce = (): Promise<void> =>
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
        client.forwardIn('127.0.0.1', options.remotePort, (err, bound) => {
          if (err) {
            fail(new Error(`remote listen 127.0.0.1:${options.remotePort} failed: ${err.message}`))
            return
          }
          settled = true
          activeClient = client
          // Why: sshd picks the port when remotePort is 0; the reply carries the real one.
          boundPort =
            options.remotePort === 0 && typeof bound === 'number' ? bound : options.remotePort
          reconnectAttempts = 0
          log(`listening on ${target.host}:${boundPort} -> 127.0.0.1:${options.localPort}`)
          report({ state: 'listening', detail: `${target.host}:${boundPort}` })
          resolve()
        })
      })
      client.once('error', (err) => fail(err))
      client.on('close', () => {
        destroyActiveSockets()
        if (activeClient === client) {
          activeClient = null
        }
        // Why settled-check: the initial connect failure is reported by 'error'/'ready' paths;
        // close-reconnect only applies to an established session.
        if (!settled || stopped) {
          return
        }
        scheduleReconnect()
      })
      client.on('tcp connection', (_info, accept) => {
        const channel = accept()
        // Same pipe shape as the forward tunnel, direction flipped: the channel is the
        // relay-side connection, the socket is the local serve port.
        const socket = createConnection({ host: '127.0.0.1', port: options.localPort })
        activeSockets.add(socket)
        socket.once('error', () => {
          channel.close()
          socket.destroy()
        })
        socket.once('close', () => {
          activeSockets.delete(socket)
          channel.close()
        })
        channel.once('error', () => socket.destroy())
        channel.once('close', () => socket.destroy())
        socket.pipe(channel).pipe(socket)
      })

      client.connect(buildSshClientConnectConfig(target, options, entries, LOG_PREFIX))
    })

  const scheduleReconnect = (): void => {
    const delay = delayFor(reconnectAttempts)
    reconnectAttempts += 1
    report({ state: 'reconnecting', detail: `attempt ${reconnectAttempts} in ${delay}ms` })
    log(`connection lost; reconnecting in ${delay}ms`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (stopped) {
        return
      }
      report({ state: 'connecting' })
      connectOnce().catch((error: unknown) => {
        if (stopped) {
          return
        }
        log(`reconnect failed: ${error instanceof Error ? error.message : String(error)}`)
        scheduleReconnect()
      })
    }, delay)
  }

  log(`connecting to ${target.username}@${target.host}:${target.port}`)
  report({ state: 'connecting' })
  await connectOnce()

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
    report({ state: 'stopped' })
    log('stopped')
    if (!client) {
      return Promise.resolve()
    }
    client.unforwardIn('127.0.0.1', options.remotePort, () => {})
    return new Promise((resolve) => {
      client.once('close', () => resolve())
      client.end()
      // Why: ssh2 never emits 'close' when the transport is already torn down, and stop()
      // must not hang app quit behind a dead relay.
      setTimeout(resolve, 2000).unref()
    })
  }

  return {
    stop,
    binding: () => (boundPort === null ? null : { host: target.host, port: boundPort }),
    advertisedAddress: () => `${target.host}:${boundPort ?? options.remotePort}`
  }
}
