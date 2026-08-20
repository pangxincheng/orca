import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { useMountedRef } from '@/hooks/useMountedRef'
import { translate } from '@/i18n/i18n'
import {
  RUNTIME_PAIRING_DEFAULT_TUNNEL_PORT,
  cacheGeneratedRuntimePairingLink,
  parseTunnelRemotePort,
  runtimePairingLinkCache,
  runtimePairingReachForIntent,
  type RuntimePairingIntent
} from './runtime-pairing-link-state'

export type GeneratedPairingLink = {
  pairingUrl: string
  webClientUrl: string | null
  deviceId: string
  generatedAddress: string
}

// Why: the two generation flows (direct/LAN vs SSH tunnel) share the same cache, toasts, and
// busy flag but call different IPC surfaces; keeping them out of the component leaves the render
// path readable and the file under the line budget.
export function useRuntimePairingLinkGeneration({
  mountedRef,
  clearGeneratedUrls,
  loadRuntimeAccessGrants,
  onGenerated
}: {
  mountedRef: React.RefObject<boolean>
  clearGeneratedUrls: () => void
  loadRuntimeAccessGrants: () => Promise<void>
  onGenerated: (link: GeneratedPairingLink) => void
}): {
  isGeneratingPairing: boolean
  generateRuntimePairingUrl: (
    intent: RuntimePairingIntent,
    selectedAddress: string
  ) => Promise<void>
  generateSshTunnelPairingUrl: (tunnelTarget: string, tunnelPort: string) => Promise<void>
} {
  const [isGeneratingPairing, setIsGeneratingPairing] = useState(false)

  const reportFailure = useCallback(
    (error: unknown): void => {
      if (mountedRef.current) {
        toast.error(
          error instanceof Error
            ? error.message
            : translate(
                'auto.components.settings.RuntimePairingUrlGenerator.2ed55c841a',
                'Failed to generate pairing URL.'
              )
        )
      }
    },
    [mountedRef]
  )

  const finishGeneration = useCallback(
    async (link: GeneratedPairingLink): Promise<void> => {
      cacheGeneratedRuntimePairingLink({
        address: link.generatedAddress,
        pairingUrl: link.pairingUrl,
        webClientUrl: link.webClientUrl,
        deviceId: link.deviceId
      })
      if (mountedRef.current) {
        onGenerated(link)
      }
      await loadRuntimeAccessGrants()
      if (mountedRef.current) {
        toast.success(
          link.webClientUrl
            ? translate(
                'auto.components.settings.RuntimePairingUrlGenerator.6dd594a507',
                'Generated web client URL.'
              )
            : translate(
                'auto.components.settings.RuntimePairingUrlGenerator.11d5248e62',
                'Generated pairing URL.'
              )
        )
      }
    },
    [mountedRef, onGenerated, loadRuntimeAccessGrants]
  )

  const generateRuntimePairingUrl = useCallback(
    async (intent: RuntimePairingIntent, selectedAddress: string): Promise<void> => {
      const address = selectedAddress.trim()
      runtimePairingLinkCache.selectedAddress = address
      if (intent === 'custom') {
        runtimePairingLinkCache.customAddress = address
      }
      setIsGeneratingPairing(true)
      try {
        const result = await window.api.mobile.getRuntimePairingUrl({
          address,
          rotate: true,
          // Why: main gates the one-way network widen on this, so the declared choice must travel with the
          // address — the address alone cannot tell "This computer only" from a loopback tunnel front-end.
          reach: runtimePairingReachForIntent(intent)
        })
        if (!result.available) {
          clearGeneratedUrls()
          if (mountedRef.current) {
            // Why: STA-2370 — surface the specific network-exposure guidance when the widen failed; fall back
            // to the generic message for other unavailable cases (e.g. no reachable address).
            toast.error(
              result.guidance ??
                translate(
                  'auto.components.settings.RuntimePairingUrlGenerator.2752126f3e',
                  'Runtime pairing is unavailable.'
                )
            )
          }
          return
        }
        await finishGeneration({
          pairingUrl: result.pairingUrl,
          webClientUrl: result.webClientUrl,
          deviceId: result.deviceId,
          generatedAddress: address
        })
      } catch (error) {
        reportFailure(error)
      } finally {
        if (mountedRef.current) {
          setIsGeneratingPairing(false)
        }
      }
    },
    [mountedRef, clearGeneratedUrls, finishGeneration, reportFailure]
  )

  const generateSshTunnelPairingUrl = useCallback(
    async (tunnelTarget: string, tunnelPort: string): Promise<void> => {
      const sshTarget = tunnelTarget.trim()
      const remotePort = parseTunnelRemotePort(tunnelPort)
      setIsGeneratingPairing(true)
      try {
        const result = await window.api.mobile.getSshTunnelPairingUrl({
          sshTarget,
          remotePort: remotePort ?? RUNTIME_PAIRING_DEFAULT_TUNNEL_PORT,
          rotate: true
        })
        if (!result.available) {
          clearGeneratedUrls()
          if (mountedRef.current) {
            toast.error(
              result.guidance ??
                translate(
                  'auto.components.settings.RuntimePairingUrlGenerator.tunnelUnavailable',
                  'Runtime pairing over SSH tunnel is unavailable.'
                )
            )
          }
          return
        }
        // Why: key the link by the relay address so editing target/port marks the link stale.
        await finishGeneration({
          pairingUrl: result.pairingUrl,
          webClientUrl: null,
          deviceId: result.deviceId,
          generatedAddress: `${sshTarget}:${remotePort ?? RUNTIME_PAIRING_DEFAULT_TUNNEL_PORT}`
        })
      } catch (error) {
        reportFailure(error)
      } finally {
        if (mountedRef.current) {
          setIsGeneratingPairing(false)
        }
      }
    },
    [mountedRef, clearGeneratedUrls, finishGeneration, reportFailure]
  )

  return { isGeneratingPairing, generateRuntimePairingUrl, generateSshTunnelPairingUrl }
}

export { useMountedRef }
