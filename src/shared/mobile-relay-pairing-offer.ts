import { z } from 'zod'
import {
  PAIRING_DEVICE_TOKEN_MAX_CHARACTERS,
  PAIRING_ENDPOINT_MAX_CHARACTERS,
  PAIRING_PUBLIC_KEY_MAX_CHARACTERS,
  PAIRING_RELAY_URL_MAX_CHARACTERS
} from './mobile-pairing-protocol-limits'

export const PAIRING_OFFER_VERSION = 2
const PairingScopeSchema = z.enum(['mobile', 'runtime'])
const BASE64URL_16_PATTERN = /^[A-Za-z0-9_-]{16}$/
const BASE64URL_43_PATTERN = /^[A-Za-z0-9_-]{43}$/
const MAX_INVITE_TTL_MS = 10 * 60 * 1000
// The cell stamps expiry from its own clock; without leeway, a cell clock
// even slightly ahead of this machine makes every invite fail validation
// (same class as the host-proof freshness incident).
const INVITE_EXPIRY_CLOCK_SKEW_MS = 30 * 1000

function isCanonicalHttpsOrigin(value: string): boolean {
  if (
    value.length > PAIRING_RELAY_URL_MAX_CHARACTERS ||
    new TextEncoder().encode(value).length > PAIRING_RELAY_URL_MAX_CHARACTERS
  ) {
    return false
  }
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && value === parsed.origin
  } catch {
    return false
  }
}

function isCanonicalBase64Key(value: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    return false
  }
  try {
    const decoded = atob(value)
    return decoded.length === 32 && btoa(decoded) === value
  } catch {
    return false
  }
}

export function createPairingOfferSchema(now: () => number = () => Date.now()) {
  const relaySchema = z.object({
    v: z.literal(1),
    directorUrl: z
      .string()
      .min(1)
      .refine(isCanonicalHttpsOrigin, 'Expected canonical HTTPS origin'),
    cellUrl: z.string().min(1).refine(isCanonicalHttpsOrigin, 'Expected canonical HTTPS origin'),
    assignmentEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    relayHostId: z.string().regex(BASE64URL_16_PATTERN),
    inviteToken: z.string().regex(BASE64URL_43_PATTERN),
    inviteExpiresAt: z
      .number()
      .int()
      .refine((value) => {
        const currentTime = now()
        return (
          value > currentTime &&
          value <= currentTime + MAX_INVITE_TTL_MS + INVITE_EXPIRY_CLOCK_SKEW_MS
        )
      }, 'Expected a future invite expiry no more than 10 minutes away'),
    e2eeFraming: z.literal(2)
  })

  // Why no credentials here: the offer carries only *how to reach* the relay (its SSH address
  // and exposed port). The client's own ~/.ssh keys + agent authenticate the tunnel — a
  // private key must never travel inside a copy-pasted pairing link.
  const sshTunnelSchema = z.object({
    sshTarget: z.string().min(1),
    remotePort: z.number().int().min(1).max(65535)
  })

  return z
    .object({
      v: z.literal(PAIRING_OFFER_VERSION),
      endpoint: z.string().min(1).max(PAIRING_ENDPOINT_MAX_CHARACTERS),
      deviceToken: z.string().min(1).max(PAIRING_DEVICE_TOKEN_MAX_CHARACTERS),
      // Why: the desktop's Curve25519 public key is pinned by the pairing
      // offer, while relayHostId is verified from its decoded bytes later.
      publicKeyB64: z.string().min(1).max(PAIRING_PUBLIC_KEY_MAX_CHARACTERS),
      pairedDeviceId: z.string().min(1).max(128).optional(),
      scope: PairingScopeSchema.optional(),
      relay: relaySchema.optional(),
      sshTunnel: sshTunnelSchema.optional()
    })
    .superRefine((offer, ctx) => {
      if (offer.relay && offer.scope === 'runtime') {
        // Why: relay v1 is mobile-only; accepting it on runtime offers would
        // imply routing and credential support that client does not have.
        ctx.addIssue({
          code: 'custom',
          path: ['relay'],
          message: 'Relay is invalid for runtime scope'
        })
      }
      if (offer.relay && !isCanonicalBase64Key(offer.publicKeyB64)) {
        // Why: relayHostId is derived from the decoded key bytes, so relay
        // offers cannot tolerate the permissive legacy base64 aliases.
        ctx.addIssue({
          code: 'custom',
          path: ['publicKeyB64'],
          message: 'Relay offers require a canonical 32-byte public key'
        })
      }
      if (offer.relay && offer.sshTunnel) {
        // Why: one link cannot route through both the cloud relay and an SSH tunnel.
        ctx.addIssue({
          code: 'custom',
          path: ['sshTunnel'],
          message: 'sshTunnel is mutually exclusive with relay'
        })
      }
      if (offer.sshTunnel) {
        // Why: an SSH-tunneled host is exposed on the relay's loopback, so the embedded
        // endpoint must be loopback — the client dials it through the tunnel, never directly.
        try {
          const endpoint = new URL(offer.endpoint)
          const hostname = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, '')
          const isLoopback =
            hostname === 'localhost' ||
            hostname === '::1' ||
            hostname.startsWith('127.') ||
            hostname.endsWith('.localhost')
          if (!isLoopback) {
            ctx.addIssue({
              code: 'custom',
              path: ['endpoint'],
              message: 'sshTunnel offers require a loopback endpoint'
            })
          }
        } catch {
          ctx.addIssue({ code: 'custom', path: ['endpoint'], message: 'Invalid endpoint' })
        }
      }
    })
}

export const PairingOfferSchema = createPairingOfferSchema()
export type PairingOffer = z.infer<typeof PairingOfferSchema>
export type PairingRelay = NonNullable<PairingOffer['relay']>
