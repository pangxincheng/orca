import { ipcMain } from 'electron'
import type { OrcaRuntimeRpcServer } from '../runtime/runtime-rpc'
import { getWebSocketPort } from '../runtime/windows-mobile-firewall'
import { guiSshExposeManager } from '../ssh/gui-ssh-expose-manager'

// Why: minting an SSH-tunneled share first reverse-forwards the runtime WebSocket to the relay,
// then embeds the relay route (sshTarget + bound port) in the offer so the client can build its
// own forward tunnel. The advertised endpoint stays loopback — the listener never widens off-host.
export function registerSshTunnelPairingHandler(rpcServer: OrcaRuntimeRpcServer): void {
  ipcMain.handle(
    'mobile:getSshTunnelPairingUrl',
    async (
      _event,
      args?: {
        sshTarget?: string
        remotePort?: number
        hostKeyPolicy?: 'strict' | 'accept-new'
        rotate?: boolean
      }
    ) => {
      const sshTarget = args?.sshTarget?.trim()
      const remotePort = args?.remotePort ?? 0
      // Why: 0 asks sshd to pick the exposed port; the actual binding then travels inside the
      // offer's sshTunnel so the client builds its forward tunnel to the right relay port.
      if (!sshTarget || !Number.isInteger(remotePort) || remotePort < 0 || remotePort > 65_535) {
        return { available: false as const, reason: 'invalid_ssh_tunnel' as const }
      }
      const localPort = getWebSocketPort(rpcServer.getWebSocketEndpoint())
      if (localPort === null) {
        return { available: false as const, reason: 'websocket_not_ready' as const }
      }
      let boundPort: number
      try {
        const expose = await guiSshExposeManager.ensure({
          sshTarget,
          remotePort,
          localPort,
          ...(args?.hostKeyPolicy ? { hostKeyPolicy: args.hostKeyPolicy } : {})
        })
        const binding = expose.binding()
        if (!binding) {
          return {
            available: false as const,
            reason: 'ssh_expose_failed' as const,
            guidance: `Orca could not establish a reverse tunnel through ${sshTarget}. Check the SSH target and your keys.`
          }
        }
        boundPort = binding.port
      } catch (error) {
        console.error('[mobile] SSH expose failed while creating a pairing offer:', error)
        return {
          available: false as const,
          reason: 'ssh_expose_failed' as const,
          guidance: `Orca could not establish a reverse tunnel through ${sshTarget}. Check the SSH target and your keys.`
        }
      }

      const offer = rpcServer.createPairingOffer({
        address: `127.0.0.1:${boundPort}`,
        rotate: args?.rotate,
        name: `Runtime ${new Date().toLocaleDateString()}`,
        scope: 'runtime',
        reach: 'this-computer',
        sshTunnel: { sshTarget, remotePort: boundPort }
      })
      if (!offer.available) {
        return { available: false as const }
      }
      return {
        available: true as const,
        pairingUrl: offer.pairingUrl,
        endpoint: offer.endpoint,
        deviceId: offer.deviceId
      }
    }
  )
}
