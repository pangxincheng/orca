import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { RUNTIME_PAIRING_DEFAULT_TUNNEL_PORT } from './runtime-pairing-link-state'
import { translate } from '@/i18n/i18n'

// Why: the "Via SSH tunnel" intent edits a relay target + exposed port instead of an advertised
// address — main reverse-forwards the runtime there and embeds the route in the pairing offer.
export function RuntimePairingTunnelFields({
  tunnelTarget,
  tunnelPort,
  tunnelPortInvalid,
  onTunnelTargetChange,
  onTunnelPortChange
}: {
  tunnelTarget: string
  tunnelPort: string
  tunnelPortInvalid: boolean
  onTunnelTargetChange: (value: string) => void
  onTunnelPortChange: (value: string) => void
}): React.JSX.Element {
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <Label htmlFor="runtime-pairing-tunnel-target">
          {translate(
            'auto.components.settings.RuntimePairingUrlGenerator.tunnelTarget',
            'SSH relay host'
          )}
        </Label>
        <Input
          id="runtime-pairing-tunnel-target"
          value={tunnelTarget}
          onChange={(event) => onTunnelTargetChange(event.target.value)}
          placeholder={translate(
            'auto.components.settings.RuntimePairingUrlGenerator.tunnelTargetPlaceholder',
            'user@your-vps.example.com'
          )}
          className="font-mono"
          autoFocus
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="runtime-pairing-tunnel-port">
          {translate(
            'auto.components.settings.RuntimePairingUrlGenerator.tunnelPort',
            'Exposed port on the relay'
          )}
        </Label>
        <Input
          id="runtime-pairing-tunnel-port"
          value={tunnelPort}
          onChange={(event) => onTunnelPortChange(event.target.value)}
          placeholder={String(RUNTIME_PAIRING_DEFAULT_TUNNEL_PORT)}
          className="font-mono"
          aria-invalid={tunnelPortInvalid}
          aria-describedby="runtime-pairing-tunnel-help"
          inputMode="numeric"
        />
        <p
          id="runtime-pairing-tunnel-help"
          className={
            tunnelPortInvalid ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'
          }
        >
          {tunnelPortInvalid
            ? translate(
                'auto.components.settings.RuntimePairingUrlGenerator.tunnelPortInvalid',
                'Enter a port between 0 and 65535.'
              )
            : translate(
                'auto.components.settings.RuntimePairingUrlGenerator.tunnelHelp',
                'Orca reverse-forwards this runtime to the relay over SSH. Leave the port empty to let the server pick one. Authentication uses your SSH keys and agent.'
              )}
        </p>
      </div>
    </div>
  )
}
