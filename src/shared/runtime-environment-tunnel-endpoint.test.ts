import { describe, expect, it } from 'vitest'
import { rewriteEndpointToLoopback } from './runtime-environment-tunnel-endpoint'

describe('rewriteEndpointToLoopback', () => {
  it('rewrites host and port to the loopback forward and forces ws', () => {
    expect(rewriteEndpointToLoopback('wss://relay.example.com:5102/runtime', 7000)).toBe(
      'ws://127.0.0.1:7000/runtime'
    )
  })

  it('preserves path and query', () => {
    expect(rewriteEndpointToLoopback('ws://10.0.0.5:6768/runtime?token=abc', 7001)).toBe(
      'ws://127.0.0.1:7001/runtime?token=abc'
    )
  })

  it('downgrades wss to ws because the local forward leg is not TLS-terminated', () => {
    expect(rewriteEndpointToLoopback('wss://relay.example.com/runtime', 7002)).toBe(
      'ws://127.0.0.1:7002/runtime'
    )
  })

  it('handles an endpoint with no explicit path', () => {
    expect(rewriteEndpointToLoopback('ws://relay.example.com:5102', 7003)).toBe(
      'ws://127.0.0.1:7003/'
    )
  })
})
