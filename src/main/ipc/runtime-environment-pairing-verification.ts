import {
  addEnvironmentFromPairingCode,
  removeEnvironment,
  RuntimeEnvironmentStoreError
} from '../../shared/runtime-environment-store'
import { parseHostAccessLink } from '../../shared/remote-pairing-address'
import { rewriteEndpointToLoopback } from '../../shared/runtime-environment-tunnel-endpoint'
import {
  verifyRemotePairingRuntimeStatus,
  type VerifyAndAddRuntimeEnvironmentResult
} from '../../shared/remote-pairing-verification'
import { RemoteRuntimeClientError } from '../../shared/remote-runtime-client-error'
import { sendRemoteRuntimeRequest } from '../../shared/remote-runtime-client'
import { redactRuntimeEnvironment } from '../../shared/runtime-environments'
import type { PairingOffer } from '../../shared/pairing'
import type { RuntimeStatus } from '../../shared/runtime-types'
import { runtimeEnvironmentSshTunnelManager } from '../ssh/runtime-environment-ssh-tunnel'

type VerifyAndAddRuntimeEnvironmentArgs = {
  name: string
  pairingCode: string
  allowLoopback?: boolean
}

export async function verifyAndAddRuntimeEnvironmentFromPairingCode(
  userDataPath: string,
  args: VerifyAndAddRuntimeEnvironmentArgs
): Promise<VerifyAndAddRuntimeEnvironmentResult> {
  const parsed = parseHostAccessLink(args.pairingCode)
  if (!parsed.ok) {
    return { ok: false, kind: 'access-link-invalid', message: parsed.message }
  }
  const sshTunnel = parsed.value.pairing.sshTunnel
  if (parsed.value.endpointKind === 'loopback' && !args.allowLoopback && !sshTunnel) {
    return {
      ok: false,
      kind: 'host-unreachable',
      message: 'This access link points back to this device.'
    }
  }

  const usesSshTunnel =
    sshTunnel !== undefined ||
    (parsed.value.endpointKind === 'loopback' && args.allowLoopback === true)
  let environment: ReturnType<typeof addEnvironmentFromPairingCode>
  try {
    environment = addEnvironmentFromPairingCode(userDataPath, {
      ...args,
      ...(usesSshTunnel ? { connectionDependency: 'ssh-tunnel' as const } : {}),
      ...(sshTunnel
        ? { tunnel: { sshTarget: sshTunnel.sshTarget, remotePort: sshTunnel.remotePort } }
        : {})
    })
  } catch (error) {
    return {
      ok: false,
      kind: 'environment-save-failed',
      message:
        error instanceof RuntimeEnvironmentStoreError && error.code === 'invalid_argument'
          ? error.message
          : 'Orca verified the host but could not save it. Check local settings storage and try again.'
    }
  }

  // Why tunnel after save, with the real environment: the embedded endpoint is the relay's
  // loopback, unreachable directly. ensureTunnel is keyed by environment id and reused by the
  // dial paths, so this one tunnel serves both the probe below and every later connection.
  let pairingForVerify: PairingOffer = parsed.value.pairing
  if (sshTunnel) {
    try {
      const { localPort } = await runtimeEnvironmentSshTunnelManager.ensureTunnel(environment)
      pairingForVerify = {
        ...parsed.value.pairing,
        endpoint: rewriteEndpointToLoopback(parsed.value.pairing.endpoint, localPort)
      }
    } catch (error) {
      // Why rollback: a saved environment we cannot reach would be a dead entry the user has
      // to remove by hand.
      removeEnvironment(userDataPath, environment.id)
      return {
        ok: false,
        kind: 'host-unreachable',
        message: `Could not establish the SSH tunnel: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  let runtimeStatus: RuntimeStatus
  try {
    const response = await sendRemoteRuntimeRequest<RuntimeStatus>(
      pairingForVerify,
      'status.get',
      undefined,
      15_000
    )
    if (!response.ok) {
      // Why rollback: the environment was saved before verification so the tunnel could key off
      // it; any verification failure must not leave a dead entry the user has to remove by hand.
      removeEnvironment(userDataPath, environment.id)
      return {
        ok: false,
        kind: 'connection-interrupted',
        message: response.error.message
      }
    }
    const statusVerification = verifyRemotePairingRuntimeStatus(response.result)
    if (!statusVerification.ok) {
      removeEnvironment(userDataPath, environment.id)
      return statusVerification
    }
    runtimeStatus = statusVerification.runtimeStatus
  } catch (error) {
    removeEnvironment(userDataPath, environment.id)
    return classifyPairingVerificationError(error, parsed.value.displayEndpoint)
  }

  return {
    ok: true,
    environment: redactRuntimeEnvironment(environment),
    runtimeStatus
  }
}

function classifyPairingVerificationError(
  error: unknown,
  endpoint: string
): VerifyAndAddRuntimeEnvironmentResult {
  if (error instanceof RemoteRuntimeClientError) {
    if (error.code === 'invalid_argument') {
      return invalidAccessLinkResult()
    }
    if (error.code === 'unauthorized' || error.pairingStage === 'access-grant') {
      return {
        ok: false,
        kind: 'access-link-invalid',
        message: 'This access link is no longer valid. Generate a new link on the other host.'
      }
    }
    if (error.pairingStage === 'host-identity') {
      return {
        ok: false,
        kind: 'host-identity-mismatch',
        message: `Orca reached ${endpoint}, but that host does not match this access link.`
      }
    }
    if (error.pairingStage === 'runtime') {
      return {
        ok: false,
        kind: 'connection-interrupted',
        message: `The connection to ${endpoint} was interrupted during verification.`
      }
    }
    if (error.pairingStage === 'connect') {
      return unreachableHostResult(endpoint)
    }
  }
  if (error instanceof Error) {
    return error.message.startsWith('Invalid public key')
      ? invalidAccessLinkResult()
      : { ok: false, kind: 'connection-interrupted', message: error.message }
  }
  return unreachableHostResult(endpoint)
}

function invalidAccessLinkResult(): VerifyAndAddRuntimeEnvironmentResult {
  return {
    ok: false,
    kind: 'access-link-invalid',
    message: 'This access link contains invalid connection details.'
  }
}

function unreachableHostResult(endpoint: string): VerifyAndAddRuntimeEnvironmentResult {
  return {
    ok: false,
    kind: 'host-unreachable',
    message: `Cannot reach Orca at ${endpoint}. Confirm the other host is running and reachable.`
  }
}
