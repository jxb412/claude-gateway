import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicVerificationError, verifyPublicGateway } from './public-verification.ts'

const options = {
  baseURL: 'https://gateway.example.com', instanceId: 'local-instance-42', clientKey: 'private-real-test-key'
}
const health = (instanceId = options.instanceId) =>
  Response.json({ status: 'ok' }, { headers: { 'x-gateway-instance': instanceId } })
const unauthorized = () =>
  Response.json({ type: 'error', error: { type: 'authentication_error' } }, { status: 401 })

function events(challenge: string): string[] {
  return [
    { type: 'message_start', message: { type: 'message', role: 'assistant' } },
    { type: 'ping' },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: challenge.slice(0, 4) } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: challenge.slice(4) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' }
  ].map(event => 'event: ' + event.type + '\r\ndata: ' + JSON.stringify(event) + '\r\n\r\n')
}

type Handler = (request: Request) => Promise<Response> | Response
function endpoint(model: Handler, preflight = () => health(), guard: Handler = unauthorized) {
  const requests: Request[] = []
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    requests.push(request)
    const key = request.headers.get('x-api-key')
    return request.method === 'GET' ? preflight() : key === options.clientKey ? model(request) : guard(request)
  }
  return { requests, fetcher }
}

async function reply(request: Request, modify: (events: string[]) => string = frames => frames.join('')) {
  const body = await request.json()
  const challenge = /verified-[\da-f]+$/.exec(body.messages[0].content)?.[0]
  assert.ok(challenge)
  assert.equal(body.stream, true)
  return new Response(modify(events(challenge)), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

test('binds the public origin, rejects both bad credentials, then makes one paid call', async () => {
  const { fetcher, requests } = endpoint(request => reply(request))
  await verifyPublicGateway(options, fetcher)
  assert.deepEqual(requests.map(r => r.method), ['GET', 'POST', 'POST', 'POST'])
  assert.deepEqual(requests.map(r => new URL(r.url).pathname), ['/healthz', ...Array(3).fill('/v1/messages')])
  const keys = requests.map(request => request.headers.get('x-api-key'))
  assert.equal(keys[0], null)
  assert.equal(keys[1], null)
  assert.ok(keys[2] && keys[2] !== options.clientKey)
  assert.equal(keys[3], options.clientKey)
  assert.ok(requests.every(r => r.redirect === 'error' && r.credentials === 'omit'))
  assert.ok(requests.every(r => !r.headers.has('x-gateway-instance')))
})

test('rejects unsupported or ambiguous URLs before network I/O', async () => {
  for (const baseURL of ['ftp://gateway.example.com', 'https://user:pass@gw.example', 'https://gw.example/#secret',
    'https://gw.example/?key=secret']) {
    const { fetcher, requests } = endpoint(() => assert.fail())
    await assert.rejects(verifyPublicGateway({ ...options, baseURL }, fetcher),
      { name: 'PublicVerificationError', stage: 'health' })
    assert.equal(requests.length, 0)
  }
})

test('direct HTTP uses HTTP for every stage and does not follow an upgrade to HTTPS', async () => {
  const http = { ...options, baseURL: 'http://gateway.example.com' }
  const direct = endpoint(request => reply(request))
  await verifyPublicGateway(http, direct.fetcher)
  assert.equal(direct.requests.length, 4)
  assert.ok(direct.requests.every(r => new URL(r.url).protocol === 'http:'))
  assert.equal(direct.requests[0].redirect, 'manual')
  assert.ok(direct.requests.slice(1).every(r => r.redirect === 'error'))
  for (const status of [301, 302, 303, 307, 308]) {
    const { fetcher, requests } = endpoint(() => assert.fail(), () => Response.redirect(options.baseURL, status))
    await assert.rejects(verifyPublicGateway(http, fetcher), (error: unknown) =>
      error instanceof PublicVerificationError && error.stage === 'health' && error.message.includes('重定向到 HTTPS'))
    assert.equal(requests.length, 1)
    assert.ok(!requests[0].headers.has('x-api-key'))
  }
})

test('keeps a reverse proxy base path for all calls', async () => {
  const { fetcher, requests } = endpoint(request => reply(request))
  await verifyPublicGateway({ ...options, baseURL: options.baseURL + '/claude/' }, fetcher)
  assert.deepEqual(requests.map(r => new URL(r.url).pathname),
    ['/claude/healthz', ...Array(3).fill('/claude/v1/messages')])
})

test('wrong instance, failed health or failed authentication never receive the real key', async () => {
  for (const preflight of [() => health('different'), () => Response.json({ status: 'ok' }),
    () => Response.redirect('https://other.example.com/'), () => new Response('x'.repeat(8193), {
      headers: { 'x-gateway-instance': options.instanceId }
    })]) {
    const { requests, fetcher } = endpoint(() => assert.fail(), preflight)
    await assert.rejects(verifyPublicGateway(options, fetcher), { stage: 'health' })
    assert.equal(requests.length, 1)
  }
  for (const guard of [() => Response.json({}), () => new Response('not an API', { status: 401 }),
    (req: Request) => req.headers.has('x-api-key') ? Response.json({}) : unauthorized()]) {
    const { requests, fetcher } = endpoint(() => assert.fail(), health, guard)
    await assert.rejects(verifyPublicGateway(options, fetcher), { stage: 'auth' })
    assert.ok(requests.every(r => r.headers.get('x-api-key') !== options.clientKey))
  }
})

test('incomplete, mismatched, errored and oversized streams fail without a second inference', async () => {
  const errorEvent = 'event: error\ndata: {"type":"error","error":{"message":"private provider failure"}}\n\n'
  const rewrites = [
    (frames: string[]) => frames.slice(1).join(''),
    (frames: string[]) => frames.slice(0, -1).join(''),
    (frames: string[]) => frames.join('').replace('end_turn', 'max_tokens'),
    (frames: string[]) => frames.join('').replace('veri', 'nope'),
    (frames: string[]) => frames.join('') + errorEvent,
    (frames: string[]) => frames.slice(0, 3).join('') + errorEvent,
    (frames: string[]) => frames.join('').trimEnd(),
    () => 'x'.repeat(96 * 1024 + 1)
  ]
  for (const change of rewrites) {
    const { requests, fetcher } = endpoint(request => reply(request, change))
    await assert.rejects(verifyPublicGateway(options, fetcher), (error: unknown) =>
      error instanceof PublicVerificationError && error.stage === 'model' &&
      !error.message.includes('private') && !error.message.includes(options.clientKey))
    assert.equal(requests.length, 4)
  }
})

test('cancellation and lower-level errors are sanitized', async () => {
  const { fetcher, requests } = endpoint(() => { throw new Error(options.clientKey) })
  await assert.rejects(verifyPublicGateway({ ...options, signal: AbortSignal.abort() }, fetcher), { stage: 'health' })
  assert.equal(requests.length, 0)
  await assert.rejects(verifyPublicGateway(options, fetcher), (error: unknown) =>
    error instanceof PublicVerificationError && error.stage === 'model' && !error.message.includes(options.clientKey))
})

test('cancelling a stalled public response interrupts verification without replaying inference', async () => {
  const cancel = new AbortController()
  let notifyOpened!: () => void
  const opened = new Promise<void>(resolve => { notifyOpened = resolve })
  const { requests, fetcher } = endpoint(request => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        request.signal.addEventListener('abort', () => controller.error(new Error(options.clientKey)), { once: true })
      }
    })
    notifyOpened()
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  })
  const pending = verifyPublicGateway({ ...options, signal: cancel.signal }, fetcher)
  await opened
  cancel.abort()
  await assert.rejects(pending, { name: 'PublicVerificationError', stage: 'model' })
  assert.equal(requests.length, 4)
})
