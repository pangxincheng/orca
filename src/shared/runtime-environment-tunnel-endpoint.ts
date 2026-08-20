// Why: a tunneled runtime environment dials the local SSH forward, not the relay address it
// paired with. Rewriting at PairingOffer-construction time (not at the WebSocket dial sites)
// keeps all three dial paths and the cached-connection key consistent for free.

/**
 * Rewrite a paired endpoint to the local loopback forward. Path and query survive; the
 * scheme is forced to `ws` because the local forward leg is never TLS-terminated.
 */
export function rewriteEndpointToLoopback(endpoint: string, localPort: number): string {
  const url = new URL(endpoint)
  url.protocol = 'ws:'
  url.hostname = '127.0.0.1'
  url.port = String(localPort)
  return url.toString()
}
