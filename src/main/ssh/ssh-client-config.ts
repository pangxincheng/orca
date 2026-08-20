/**
 * Shared ssh2 client config: auth (identity file, ~/.ssh default keys, agent) and host-key
 * verification against known_hosts. Extracted from serve-ssh-expose.ts so the forward-tunnel
 * path (runtime-environment-ssh-tunnel) reuses the exact same auth/host-key behavior as the
 * reverse path instead of drifting into a second implementation.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { utils, type ConnectConfig } from 'ssh2'
import {
  formatHostKeyFingerprint,
  matchKnownHosts,
  parseKnownHosts,
  readHostKeyType,
  type KnownHostsEntry
} from './ssh-known-hosts'
import type { SshExposeTarget } from './serve-ssh-expose-target'

export const SSH_KEEPALIVE_INTERVAL_MS = 15_000
export const SSH_KEEPALIVE_COUNT_MAX = 3

export type SshClientAuthOptions = {
  identityFile?: string
  /** Non-interactive auth; mainly for tests — no CLI flag exposes a password. */
  password?: string
  hostKeyPolicy?: 'strict' | 'accept-new'
  /** Test seam: known_hosts contents instead of the default ~/.ssh files. */
  knownHostsContents?: string
  /** Test seam: defaults off, since deterministic key auth needs no agent. */
  tryAgent?: boolean
}

export function loadDefaultKnownHostsEntries(): KnownHostsEntry[] {
  const files = [join(homedir(), '.ssh', 'known_hosts'), join(homedir(), '.ssh', 'known_hosts2')]
  const entries: KnownHostsEntry[] = []
  for (const file of files) {
    let contents: string
    try {
      contents = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    entries.push(...parseKnownHosts(contents))
  }
  return entries
}

type HostKeyDecision = 'accept' | 'accept-new' | 'reject'

function decideHostKey(
  key: Buffer,
  entries: readonly KnownHostsEntry[],
  target: SshExposeTarget,
  policy: 'strict' | 'accept-new',
  logPrefix: string
): HostKeyDecision {
  const fingerprint = formatHostKeyFingerprint(createHash('sha256').update(key).digest('base64'))
  const outcome = matchKnownHosts(entries, {
    host: target.host,
    port: target.port,
    keyType: readHostKeyType(key) ?? 'unknown',
    key
  })
  if (outcome === 'match') {
    return 'accept'
  }
  if (outcome === 'unknown' && policy === 'accept-new') {
    // Why warn, not silently trust: trust-on-first-use with nowhere to persist — the printed
    // fingerprint is the only record the operator ever sees.
    console.warn(
      `${logPrefix}: trusting new host key for ${target.host}:${target.port} ` +
        `(fingerprint ${fingerprint}); add it to ~/.ssh/known_hosts to silence this warning`
    )
    return 'accept-new'
  }
  console.error(
    `${logPrefix}: host key verification failed for ${target.host}:${target.port} ` +
      `(fingerprint ${fingerprint}, known_hosts: ${outcome}); ` +
      `run \`ssh-keyscan -p ${target.port} ${target.host} >> ~/.ssh/known_hosts\` or use accept-new`
  )
  return 'reject'
}

export function resolveKnownHostsEntries(options: SshClientAuthOptions): KnownHostsEntry[] {
  return options.knownHostsContents !== undefined
    ? parseKnownHosts(options.knownHostsContents)
    : loadDefaultKnownHostsEntries()
}

export function buildSshClientConnectConfig(
  target: SshExposeTarget,
  options: SshClientAuthOptions,
  entries: readonly KnownHostsEntry[],
  logPrefix: string
): ConnectConfig {
  const policy = options.hostKeyPolicy ?? 'strict'
  const config: ConnectConfig = {
    host: target.host,
    port: target.port,
    username: target.username,
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
    hostVerifier: (key: Buffer) =>
      decideHostKey(key, entries, target, policy, logPrefix) !== 'reject'
  }
  const agent = options.tryAgent !== false ? process.env.SSH_AUTH_SOCK : undefined
  if (agent) {
    config.agent = agent
  }
  if (options.password) {
    config.password = options.password
  }
  const keyPaths = options.identityFile
    ? [options.identityFile]
    : [
        join(homedir(), '.ssh', 'id_ed25519'),
        join(homedir(), '.ssh', 'id_rsa'),
        join(homedir(), '.ssh', 'id_ecdsa')
      ]
  for (const keyPath of keyPaths) {
    let key: string
    try {
      key = readFileSync(keyPath, 'utf8')
    } catch {
      continue
    }
    // Why parseKey first: ssh2 never prompts for a passphrase, so an encrypted key file is only
    // usable when an agent can answer for it — handing it to ssh2 without one fails the handshake.
    let parsed: ReturnType<typeof utils.parseKey>
    try {
      parsed = utils.parseKey(key)
    } catch {
      // Why: parseKey throws (not Error-returns) on malformed/garbage key files.
      continue
    }
    // Why per-element checks: a multi-key file parses to (ParsedKey|Error)[], not a single Error.
    const keys = (Array.isArray(parsed) ? parsed : [parsed]).filter(
      (k): k is NonNullable<typeof k> & { isEncrypted(): boolean } =>
        k !== null && !(k instanceof Error) && typeof k.isEncrypted === 'function'
    )
    if (keys.length === 0) {
      continue
    }
    const usable = keys.some((k) => config.agent !== undefined || !k.isEncrypted())
    if (usable) {
      config.privateKey = key
      break
    }
  }
  return config
}
