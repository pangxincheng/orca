import type { KnownRuntimeEnvironment } from '../../shared/runtime-environments'
import { getPreferredPairingOffer } from '../../shared/runtime-environments'
import type { PairingOffer } from '../../shared/pairing'
import { rewriteEndpointToLoopback } from '../../shared/runtime-environment-tunnel-endpoint'
import { runtimeEnvironmentSshTunnelManager } from '../ssh/runtime-environment-ssh-tunnel'

// Why at PairingOffer construction: all three dial paths and the cached-connection key derive
// from this object, so rewriting here keeps them consistent without touching each WebSocket site.
export async function resolveTunnelPairingOffer(
  environment: KnownRuntimeEnvironment
): Promise<PairingOffer> {
  const pairing = getPreferredPairingOffer(environment)
  if (!environment.tunnel) {
    return pairing
  }
  const { localPort } = await runtimeEnvironmentSshTunnelManager.ensureTunnel(environment)
  return { ...pairing, endpoint: rewriteEndpointToLoopback(pairing.endpoint, localPort) }
}
