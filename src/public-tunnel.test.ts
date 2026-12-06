import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test, type TestContext } from 'node:test'
import { waitForTunnel } from './public-tunnel.ts'

function fakeSsh(t: TestContext, script: string) {
  const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  return child
}

function registered(address: string): string {
  return JSON.stringify({ type: 'run.localhost.tunnel.registered', data: { address } })
}

test('only JSON registration events publish an assigned HTTP address, including later rotations', async (t) => {
  const child = fakeSsh(t, `
    const events = [
      'welcome https://untrusted.example',
      JSON.stringify({ type: 'run.localhost.tunnel.http.request', data: { address: 'log.lhr.life' } }),
      'x'.repeat(100000),
      ${JSON.stringify(registered('one.lhr.life'))}
    ];
    const rotated = ${JSON.stringify(registered('two.lhr.life'))};
    process.stdout.write(events.join('\\n') + '\\n');
    process.stdin.once('data', () => process.stdout.write(rotated + '\\n' + rotated + '\\n'));
    setInterval(() => {}, 1000);
  `)
  const rotations: string[] = []
  let confirm!: () => void
  const rotated = new Promise<void>((resolve) => { confirm = resolve })
  const tunnel = await waitForTunnel(child, (url) => { rotations.push(url); confirm() })
  assert.equal(tunnel.url, 'http://one.lhr.life')
  child.stdin.write('rotate\n')
  await rotated
  assert.equal(tunnel.url, 'http://two.lhr.life')
  assert.deepEqual(rotations, ['http://two.lhr.life'])
  await tunnel.close()
  await tunnel.closed
  await tunnel.close()
})

test('credentials, arbitrary hosts, URL syntax and unrelated control messages cannot publish an address', async (t) => {
  for (const address of [
    'other.example', 'one.lhr.life@other.example', 'one.lhr.life.other.example',
    'https://one.lhr.life', 'http://one.lhr.life', 'one.lhr.life/path', 'one.lhr.life:443', 'one.lhr.life\n'
  ]) {
    const child = fakeSsh(t, 'console.log(' + JSON.stringify(registered(address)) + ')')
    await assert.rejects(waitForTunnel(child), /unexpected public hostname/)
  }
  const child = fakeSsh(t, 'console.log(JSON.stringify({data:{address:"one.lhr.life"}}))')
  await assert.rejects(waitForTunnel(child), /ended before publishing/)
})

test('startup has a deadline, an abort stops the child, and host key failures surface', async (t) => {
  const slow = fakeSsh(t, 'setInterval(() => {}, 1000)')
  await assert.rejects(waitForTunnel(slow, undefined, undefined, 50), /timed out/)
  const abort = new AbortController()
  const active = fakeSsh(t, 'console.log(' + JSON.stringify(registered('one.lhr.life')) + ');setInterval(() => {}, 1000)')
  const tunnel = await waitForTunnel(active, undefined, abort.signal)
  abort.abort()
  await tunnel.closed
  const failed = fakeSsh(t, 'console.error("Host key verification failed.");process.exitCode=255')
  await assert.rejects(waitForTunnel(failed), /host key verification failed/)
})
