import { describe, expect, it } from 'vitest'
import { parseTunnelRemotePort } from './runtime-pairing-link-state'

describe('parseTunnelRemotePort', () => {
  it('treats an empty value as "let sshd pick"', () => {
    expect(parseTunnelRemotePort('')).toBe(0)
    expect(parseTunnelRemotePort('   ')).toBe(0)
  })

  it('accepts valid ports', () => {
    expect(parseTunnelRemotePort('5102')).toBe(5102)
    expect(parseTunnelRemotePort(' 22 ')).toBe(22)
    expect(parseTunnelRemotePort('65535')).toBe(65_535)
  })

  it('rejects out-of-range and non-numeric values', () => {
    expect(parseTunnelRemotePort('-1')).toBeNull()
    expect(parseTunnelRemotePort('65536')).toBeNull()
    expect(parseTunnelRemotePort('22.5')).toBeNull()
    expect(parseTunnelRemotePort('abc')).toBeNull()
  })
})
