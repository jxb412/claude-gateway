import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Published at localhost.run/docs/security and localhost-run/agent-skills (scripts/known_hosts).
// ED25519 SHA256:pG6qrBxubYfWa1Zadu/V0NUgjEDiBds/7e2xzte/QNM
const KNOWN_HOST = 'localhost.run ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILVqOuSMnyeGDVO1lG6EaG5In/dXABCchhmHKkuRU2s9\n'

export type PublicTunnel = {
  readonly url: string
  closed: Promise<void>
  close(): Promise<void>
}

// Keep a pipe from the application open. Even if the application is killed, EOF makes
// the watcher stop ssh. No arguments or output from the service are evaluated as shell code.
const SUPERVISOR = `
exec 3<&0
/usr/bin/ssh "$@" </dev/null 3<&- &
connection=$!
( while IFS= read -r line <&3; do :; done; kill "$connection" 2>/dev/null ) &
watcher=$!
trap 'kill "$connection" "$watcher" 2>/dev/null' EXIT HUP INT TERM
wait "$connection"
exit "$?"
`

export async function startPublicTunnel(
  port: number,
  onUrlChange?: (url: string) => void,
  signal?: AbortSignal
): Promise<PublicTunnel> {
  if (process.platform !== 'darwin') throw new Error('the automatic public tunnel requires macOS')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid local tunnel port')
  signal?.throwIfAborted()
  const directory = mkdtempSync(join(tmpdir(), 'gateway-tunnel-'))
  const cleanup = (): void => rmSync(directory, { recursive: true, force: true })
  try {
    writeFileSync(join(directory, 'known_hosts'), KNOWN_HOST, { mode: 0o600, flag: 'wx' })
    const args = [
      '-F', '/dev/null', '-T',
      '-o', 'BatchMode=yes', '-o', 'IdentityAgent=none', '-o', 'PubkeyAuthentication=no',
      '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
      '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlgorithms=ssh-ed25519',
      '-o', 'UserKnownHostsFile=./known_hosts', '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'UpdateHostKeys=no', '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-R', `80:127.0.0.1:${port}`, 'nokey@localhost.run', '--', '--output', 'json'
    ]
    const child = spawn('/bin/sh', ['-c', SUPERVISOR, 'gateway-tunnel', ...args], {
      cwd: directory, env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: 'pipe'
    })
    child.once('close', cleanup)
    return await waitForTunnel(child, onUrlChange, signal)
  } catch (error) {
    cleanup()
    throw error
  }
}

/** Read localhost.run's JSON Lines control events. Request logs and banner text never supply a URL. */
export function waitForTunnel(
  child: ChildProcess,
  onUrlChange?: (url: string) => void,
  signal?: AbortSignal,
  startupTimeoutMs = 30_000
): Promise<PublicTunnel> {
  let publish!: (result: PublicTunnel) => void
  let rejectStartup!: (error: Error) => void
  const ready = new Promise<PublicTunnel>((resolve, reject) => {
    publish = resolve
    rejectStartup = reject
  })
  let finish!: () => void
  const closed = new Promise<void>((resolve) => { finish = resolve })
  let url = ''
  let stopping = false
  let killTimer: NodeJS.Timeout | undefined
  let startupError = 'the SSH tunnel ended before publishing an HTTP address'

  function stop(): void {
    if (stopping) return
    stopping = true
    child.stdin?.end()
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), 2500)
    killTimer.unref()
  }
  function endProcess(): void {
    child.stdin?.destroy()
    child.kill('SIGTERM')
  }
  const publicTunnel: PublicTunnel = {
    get url() { return url },
    closed,
    close() {
      stop()
      return closed
    }
  }
  function fail(message: string): void {
    startupError = message
    stop()
  }
  function registration(line: string): void {
    if (stopping) return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (event?.type === 'run.localhost.tunnel.denied') return fail('localhost.run declined the tunnel')
    if (event?.type !== 'run.localhost.tunnel.registered') return
    const address = event.data?.address
    if (typeof address !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.lhr\.life$/i.test(address)) {
      return fail('localhost.run returned an unexpected public hostname')
    }
    const next = 'http://' + address.toLowerCase()
    if (next === url) return
    const first = !url
    url = next
    clearTimeout(timeout)
    if (first) {
      publish(publicTunnel)
    } else {
      try {
        onUrlChange?.(url)
      } catch {
        stop()
      }
    }
  }
  const timeout = setTimeout(() => fail('timed out waiting for localhost.run to assign an HTTP address'), startupTimeoutMs)
  let pending = ''
  let discard = false
  const maxLine = 64 * 1024
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    pending += chunk
    let end: number
    while ((end = pending.indexOf('\n')) !== -1) {
      if (!discard && end <= maxLine) registration(pending.slice(0, end))
      pending = pending.slice(end + 1)
      discard = false
    }
    if (pending.length > maxLine) {
      pending = ''
      discard = true
    }
  })
  child.stderr?.setEncoding('utf8').on('data', (line: string) => {
    if (/host key verification failed|host identification has changed/i.test(line)) {
      startupError = 'localhost.run SSH host key verification failed'
    }
  })
  child.once('error', () => fail('could not start the SSH tunnel process'))
  child.once('close', () => {
    stopping = true
    clearTimeout(timeout)
    clearTimeout(killTimer)
    signal?.removeEventListener('abort', stop)
    process.off('exit', endProcess)
    if (!url) rejectStartup(new Error(startupError))
    finish()
  })
  process.once('exit', endProcess)
  signal?.addEventListener('abort', stop, { once: true })
  if (signal?.aborted) stop()
  return ready
}
