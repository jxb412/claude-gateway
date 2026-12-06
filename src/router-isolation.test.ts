import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

test('router authenticates clients separately, scopes pins, and excludes incompatible nodes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'router-isolation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const admin = randomBytes(24).toString('hex')
  const nodeKey = randomBytes(24).toString('hex')
  const alice = randomBytes(24).toString('hex')
  const bob = randomBytes(24).toString('hex')
  const messages: IncomingHttpHeaders[] = []
  let incompatibleMessages = 0
  const nodes: { name: string; url: string; apiKey: string }[] = []
  for (const name of ['old', 'current']) {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/healthz') {
        const isolated = name === 'current' && req.headers['x-api-key'] === nodeKey
        res.end(JSON.stringify({ client_isolation: isolated, max_concurrency: 2, running: 0 }))
      } else if (req.url === '/v1/messages') {
        req.resume()
        if (name === 'current') {
          messages.push(req.headers)
        } else {
          incompatibleMessages++
        }
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'hello' }] }))
      } else {
        res.end(JSON.stringify({ available: false }))
      }
    })
    const port = await listen(server)
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    nodes.push({ name, url: `http://127.0.0.1:${port}`, apiKey: nodeKey })
  }
  writeFileSync(join(directory, 'nodes.json'), JSON.stringify(nodes))
  writeFileSync(join(directory, 'clients.json'), JSON.stringify({ alice, bob }))
  const reservation = createServer()
  const port = await listen(reservation)
  const released = once(reservation, 'close')
  reservation.close()
  await released
  const child = spawn(process.execPath, [fileURLToPath(new URL('./router.ts', import.meta.url))], {
    cwd: directory,
    env: {
      ...process.env,
      ROUTER_PORT: String(port),
      ROUTER_HOST: '127.0.0.1',
      ROUTER_API_KEY: admin,
      ROUTER_NODES_FILE: 'nodes.json',
      ROUTER_STATE_DIR: join(directory, 'state'),
      ROUTER_CLIENT_KEYS_FILE: 'clients.json',
      ROUTER_SINGLE_USER: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  const stopped = once(child, 'exit')
  const startup = createInterface({ input: child.stdout })
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('router startup timed out')), 8000)
      startup.on('line', (line) => {
        if (line.includes('router listening')) {
          clearTimeout(timer)
          resolve()
        }
      })
      stopped.then(() => {
        clearTimeout(timer)
        reject(new Error('router exited'))
      }, reject)
    })
    const base = `http://127.0.0.1:${port}`
    const opening = [{ role: 'user', content: 'hi' }]
    const follow = [...opening, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' }]
    const post = (credential: string, turns = opening) => fetch(base + '/v1/messages', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/json',
        'x-client-id': 'spoofed',
        'x-gateway-require-client': '0',
        'x-gateway-expected-client': 'spoofed'
      },
      body: JSON.stringify({ messages: turns })
    })

    assert.equal((await (await fetch(base + '/healthz')).json()).healthy_nodes, 1)
    assert.equal((await post(admin)).status, 401)
    assert.equal((await fetch(base + '/stats', { headers: { 'x-api-key': alice } })).status, 401)
    assert.equal((await fetch(base + '/config', {
      method: 'PUT', headers: { 'x-api-key': admin }, body: JSON.stringify({ api_key: bob })
    })).status, 400)
    assert.equal((await post(alice)).status, 200)
    assert.equal((await post(alice, follow)).status, 200)
    assert.equal((await post(bob, follow)).status, 200)
    assert.equal(incompatibleMessages, 0)
    assert.deepEqual(messages.map((header) => header['x-api-key']), [alice, alice, bob])
    assert.deepEqual(messages.map((header) => header['x-gateway-expected-client']), ['alice', 'alice', 'bob'])
    for (const header of messages) {
      assert.equal(header['x-gateway-require-client'], '1')
      assert.equal(header['x-client-id'], undefined)
      assert.equal(header.authorization, undefined)
    }
    const stats = await fetch(base + '/stats', { headers: { 'x-api-key': admin } })
    const { requests } = await stats.json() as { requests: { kind: string }[] }
    assert.deepEqual(requests.map(({ kind }) => kind), ['new', 'resumed', 'new'])
    // Existing pins cannot authorize a replacement endpoint on the strength of its previous probe.
    const replacement = await fetch(base + '/nodes/current', {
      method: 'PUT',
      headers: { 'x-api-key': admin },
      body: JSON.stringify({ url: nodes[0]!.url, apiKey: nodeKey })
    })
    assert.equal(replacement.status, 200)
    assert.equal((await post(alice, follow)).status, 503)
    assert.equal(incompatibleMessages, 0)
  } finally {
    startup.close()
    child.kill()
    await stopped
  }
})
