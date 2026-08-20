import { beforeEach, describe, expect, it, vi } from 'vitest'

const { handleMock, ensureMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  ensureMock: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: { handle: handleMock }
}))

vi.mock('../ssh/gui-ssh-expose-manager', () => ({
  guiSshExposeManager: { ensure: ensureMock }
}))

import { registerSshTunnelPairingHandler } from './mobile-ssh-tunnel-pairing'

describe('registerSshTunnelPairingHandler', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()

  const rpcServer = {
    getWebSocketEndpoint: vi.fn(() => 'ws://127.0.0.1:6768'),
    createPairingOffer: vi.fn(() => ({
      available: true as const,
      pairingUrl: 'orca://pair?code=xyz',
      endpoint: 'ws://127.0.0.1:5102',
      deviceId: 'device-1'
    }))
  }

  beforeEach(() => {
    handlers.clear()
    handleMock.mockReset()
    ensureMock.mockReset()
    rpcServer.getWebSocketEndpoint.mockClear()
    rpcServer.createPairingOffer.mockClear()
    handleMock.mockImplementation((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  })

  const invoke = (args?: unknown): Promise<unknown> =>
    handlers.get('mobile:getSshTunnelPairingUrl')?.(null, args) as Promise<unknown>

  it('rejects a missing ssh target without touching the relay', async () => {
    registerSshTunnelPairingHandler(rpcServer as never)

    await expect(invoke({ sshTarget: '  ', remotePort: 5102 })).resolves.toEqual({
      available: false,
      reason: 'invalid_ssh_tunnel'
    })
    expect(ensureMock).not.toHaveBeenCalled()
    expect(rpcServer.createPairingOffer).not.toHaveBeenCalled()
  })

  it('rejects an out-of-range remote port', async () => {
    registerSshTunnelPairingHandler(rpcServer as never)

    await expect(invoke({ sshTarget: 'user@vps', remotePort: 70_000 })).resolves.toEqual({
      available: false,
      reason: 'invalid_ssh_tunnel'
    })
    expect(ensureMock).not.toHaveBeenCalled()
  })

  it('reports unavailable when the runtime websocket is not listening yet', async () => {
    rpcServer.getWebSocketEndpoint.mockReturnValueOnce(null as never)
    registerSshTunnelPairingHandler(rpcServer as never)

    await expect(invoke({ sshTarget: 'user@vps', remotePort: 5102 })).resolves.toEqual({
      available: false,
      reason: 'websocket_not_ready'
    })
    expect(ensureMock).not.toHaveBeenCalled()
  })

  it('embeds the relay route into the offer using the bound port', async () => {
    ensureMock.mockResolvedValue({
      binding: () => ({ host: '127.0.0.1', port: 6100 }),
      advertisedAddress: () => '127.0.0.1:6100',
      stop: vi.fn()
    })
    registerSshTunnelPairingHandler(rpcServer as never)

    await expect(invoke({ sshTarget: 'user@vps', remotePort: 0 })).resolves.toEqual({
      available: true,
      pairingUrl: 'orca://pair?code=xyz',
      endpoint: 'ws://127.0.0.1:5102',
      deviceId: 'device-1'
    })
    // Why: remotePort 0 asks sshd to pick; the offer must advertise what the relay actually bound.
    expect(ensureMock).toHaveBeenCalledWith({
      sshTarget: 'user@vps',
      remotePort: 0,
      localPort: 6768
    })
    expect(rpcServer.createPairingOffer).toHaveBeenCalledWith(
      expect.objectContaining({
        address: '127.0.0.1:6100',
        reach: 'this-computer',
        sshTunnel: { sshTarget: 'user@vps', remotePort: 6100 }
      })
    )
  })

  it('fails closed when the expose cannot be established', async () => {
    ensureMock.mockRejectedValue(new Error('auth failed'))
    registerSshTunnelPairingHandler(rpcServer as never)

    const result = (await invoke({ sshTarget: 'user@vps', remotePort: 5102 })) as {
      available: false
      reason: string
    }
    expect(result.available).toBe(false)
    expect(result.reason).toBe('ssh_expose_failed')
    expect(rpcServer.createPairingOffer).not.toHaveBeenCalled()
  })
})
