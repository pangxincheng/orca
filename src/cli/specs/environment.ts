import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

export const ENVIRONMENT_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['environment', 'add'],
    summary: 'Save a remote Orca runtime environment from a pairing code',
    usage:
      'orca environment add --name <name> --pairing-code <code> [--tunnel-ssh <[user@]host[:port]>] [--tunnel-port <port>] [--tunnel-key <path>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'name', 'tunnel-ssh', 'tunnel-port', 'tunnel-key'],
    notes: [
      '--tunnel-ssh reaches the paired host through a forward SSH tunnel (like `ssh -L`): the client dials the given relay over SSH and forwards the relay loopback --tunnel-port to a local port, then connects there. Use it to reach a serve port exposed via `orca serve --expose-ssh`.',
      '--tunnel-port is the port the relay listens on (the --expose-ssh-port the server bound); --tunnel-key selects a private key, defaulting to ~/.ssh keys and ssh-agent.'
    ],
    examples: [
      'orca environment add --name work-laptop --pairing-code orca://pair?code=...',
      'orca environment add --name gpu-box --pairing-code orca://pair?code=... --tunnel-ssh deploy@vps.example.com --tunnel-port 5102'
    ]
  },
  {
    path: ['environment', 'list'],
    summary: 'List saved Orca runtime environments',
    usage: 'orca environment list [--json]',
    allowedFlags: [...GLOBAL_FLAGS]
  },
  {
    path: ['environment', 'show'],
    summary: 'Show one saved Orca runtime environment',
    usage: 'orca environment show --environment <selector> [--json]',
    allowedFlags: [...GLOBAL_FLAGS]
  },
  {
    path: ['environment', 'rm'],
    destructive: true,
    summary: 'Remove one saved Orca runtime environment',
    usage: 'orca environment rm --environment <selector> [--json]',
    allowedFlags: [...GLOBAL_FLAGS]
  }
]
