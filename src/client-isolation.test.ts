import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const user = (content: unknown) => ({ role: 'user', content })
const ack = { role: 'assistant', content: [{ type: 'text', text: 'ack' }] }
const loader = new URL('../scripts/test-fixtures/agent-sdk.mjs', import.meta.url).href

async function availablePort(): Promise<number> {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address === 'object')
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return address.port
}

type AgentCall = { cwd: string; session: string; resume: string | null; content: unknown }

test('named clients through node and router HTTP endpoints', { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'gateway-isolation-'))
  const work = join(temp, 'work')
  mkdirSync(work)
  const keys = { alice: randomUUID(), bob: randomUUID(), carol: randomUUID() }
  const clientsFile = join(temp, 'clients.json')
  const agentLog = join(temp, 'calls.jsonl')
  writeFileSync(clientsFile, JSON.stringify(keys), { mode: 0o600 })
  const processes: ChildProcess[] = []
  t.after(async () => {
    for (const child of processes.reverse()) {
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }
    }
    rmSync(temp, { recursive: true, force: true })
  })

  async function start(entry: 'server' | 'router', port: number, settings: NodeJS.ProcessEnv) {
    const script = fileURLToPath(new URL('./' + entry + '.ts', import.meta.url))
    const child = spawn(process.execPath, ['--import', loader, script], {
      cwd: temp, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, TEST_AGENT_LOG: agentLog, ...settings }
    })
    processes.push(child)
    let log = ''
    child.stdout.on('data', chunk => { log += chunk })
    child.stderr.on('data', chunk => { log += chunk })
    const url = 'http://127.0.0.1:' + port
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (log.includes('listening on ' + url)) return url
      await sleep(25)
    }
    throw new Error(entry + ' failed to start: ' + log)
  }

  const admin = randomUUID()
  const nodePort = await availablePort()
  const node = await start('server', nodePort, {
    GATEWAY_PORT: String(nodePort), GATEWAY_CWD: work, GATEWAY_API_KEY: admin,
    GATEWAY_CLIENT_KEYS_FILE: clientsFile, GATEWAY_STATE_DIR: join(temp, 'node-state')
  })
  const routerAdmin = randomUUID()
  const nodesFile = join(temp, 'nodes.json')
  writeFileSync(nodesFile, JSON.stringify([{ name: 'first', url: node, apiKey: admin }]), { mode: 0o600 })
  const port = await availablePort()
  const router = await start('router', port, {
    ROUTER_PORT: String(port), ROUTER_API_KEY: routerAdmin, ROUTER_CLIENT_KEYS_FILE: clientsFile,
    ROUTER_NODES_FILE: nodesFile, ROUTER_STATE_DIR: join(temp, 'router-state')
  })

  const post = (url: string, key: string, messages: unknown[], stream = false, signal?: AbortSignal) =>
    fetch(url + '/v1/messages', {
      method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ messages, stream }), signal
    })
  async function run(url: string, key: string, messages: unknown[]): Promise<AgentCall> {
    const response = await post(url, key, messages)
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body))
    assert.deepEqual(body.content, ack.content)
    return JSON.parse(readFileSync(agentLog, 'utf8').trimEnd().split('\n').at(-1)!)
  }

  await t.test('role separation and authenticated isolation capability', async () => {
    const health = (key?: string) => fetch(node + '/healthz', { headers: key ? { 'x-api-key': key } : {} })
    assert.equal((await (await health(admin)).json()).client_isolation, true)
    assert.notEqual((await (await health()).json()).client_isolation, true)
    for (const [url, master, adminPath] of [[node, admin, '/quota'], [router, routerAdmin, '/stats']]) {
      assert.ok([401, 403].includes((await post(url, master, [user('test')])).status))
      assert.ok([401, 403].includes((await post(url, 'invalid', [user('test')])).status))
      assert.ok([401, 403].includes((await fetch(url + adminPath, { headers: { 'x-api-key': keys.alice } })).status))
      assert.equal((await fetch(url + adminPath, { headers: { 'x-api-key': master } })).status, 200)
    }
  })

  await t.test('identical visible turns keep distinct documents, workspaces and SDK sessions', async () => {
    const opening = (data: string) => user([
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data } },
      { type: 'text', text: 'remember this' }
    ])
    const red = opening('red'), blue = opening('blue')
    const aliceRed = await run(node, keys.alice, [red])
    const aliceBlue = await run(router, keys.alice, [blue])
    const bobNoSession = await run(router, keys.bob, [red, ack, user('next')])
    assert.equal(bobNoSession.resume, null)
    const bobRed = await run(router, keys.bob, [red])
    assert.equal(bobNoSession.cwd, bobRed.cwd)
    assert.equal(aliceRed.cwd, aliceBlue.cwd)
    assert.notEqual(aliceRed.cwd, bobRed.cwd)
    for (const path of [aliceRed.cwd, bobRed.cwd]) {
      assert.equal(dirname(realpathSync(path)), realpathSync(work))
      if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o077, 0)
    }
    const aliceNext = await run(router, keys.alice, [red, ack, user('next')])
    assert.equal(aliceNext.resume, aliceRed.session)
    assert.notEqual(aliceNext.session, aliceRed.session)
    const aliceBranch = await run(node, keys.alice, [red, ack, user('different question')])
    assert.equal(aliceBranch.resume, aliceRed.session)
    assert.notEqual(aliceBranch.session, aliceNext.session)
    assert.equal((await run(node, keys.alice, [blue, ack, user('next')])).resume, aliceBlue.session)
    assert.equal((await run(node, keys.bob, [red, ack, user('next')])).resume, bobRed.session)
  })

  await t.test('three live streams can run and a fourth receives 429', async () => {
    const cancel = new AbortController()
    try {
      for (const key of Object.values(keys)) {
        const stream = await post(node, key, [user('wait for disconnect')], true, cancel.signal)
        assert.equal(stream.status, 200)
        assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/)
      }
      const full = await post(node, keys.alice, [user('overflow')])
      assert.equal(full.status, 429)
    } finally {
      cancel.abort()
    }
  })
})
