/**
 * `--expose-ssh <[user@]host[:port]>` target parsing for `orca serve`. Split from
 * serve-ssh-expose.ts to keep both under the max-lines budget.
 */
import { userInfo } from 'node:os'

export type SshExposeTarget = {
  host: string
  port: number
  username: string
}

export function parseSshExposeTarget(target: string): SshExposeTarget {
  const trimmed = target.trim()
  if (!trimmed) {
    throw new Error('Empty SSH expose target')
  }
  let rest = trimmed
  let username = userInfo().username
  const atIndex = rest.lastIndexOf('@')
  if (atIndex !== -1) {
    username = rest.slice(0, atIndex) || username
    rest = rest.slice(atIndex + 1)
  }
  let host: string
  let port = 22
  const bracketed = rest.match(/^\[([^\]]+)\](?::(\d+))?$/)
  if (bracketed) {
    host = bracketed[1]!
    if (bracketed[2]) {
      port = Number(bracketed[2])
    }
  } else {
    const colonIndex = rest.lastIndexOf(':')
    // Why only one colon: multiple colons is a bare IPv6 literal, all address — not host:port.
    if (colonIndex !== -1 && rest.indexOf(':') === colonIndex) {
      const portText = rest.slice(colonIndex + 1)
      if (!/^\d+$/.test(portText)) {
        throw new Error(`Invalid SSH expose target: ${target}`)
      }
      port = Number(portText)
      rest = rest.slice(0, colonIndex)
    }
    host = rest
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SSH expose target: ${target}`)
  }
  return { host, port, username }
}
