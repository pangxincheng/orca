/**
 * Process-level registry of GUI-started SSH exposes. `orca serve --expose-ssh` manages its own
 * single expose for the process lifetime; a desktop app sharing itself via "Share this host ->
 * SSH tunnel" needs the same reverse forward but scoped to the app, one per (target, port).
 * ensure() is idempotent so regenerating a pairing link does not pile up SSH connections.
 */
import { startSshExpose, type StartedSshExpose } from './serve-ssh-expose'

export type GuiSshExposeArgs = {
  sshTarget: string
  remotePort: number
  localPort: number
  hostKeyPolicy?: 'strict' | 'accept-new'
}

class GuiSshExposeManager {
  private readonly exposes = new Map<string, StartedSshExpose>()

  private key(args: GuiSshExposeArgs): string {
    return `${args.sshTarget}\0${args.remotePort}`
  }

  async ensure(args: GuiSshExposeArgs): Promise<StartedSshExpose> {
    const key = this.key(args)
    const existing = this.exposes.get(key)
    if (existing) {
      return existing
    }
    const started = await startSshExpose({
      target: args.sshTarget,
      remotePort: args.remotePort,
      localPort: args.localPort,
      ...(args.hostKeyPolicy ? { hostKeyPolicy: args.hostKeyPolicy } : {})
    })
    this.exposes.set(key, started)
    return started
  }

  async stopAll(): Promise<void> {
    const pending = [...this.exposes.values()].map((expose) => expose.stop())
    this.exposes.clear()
    await Promise.all(pending)
  }
}

export const guiSshExposeManager = new GuiSshExposeManager()
