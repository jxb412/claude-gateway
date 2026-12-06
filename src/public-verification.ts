import { randomBytes } from 'node:crypto'

export type PublicVerificationOptions = {
  baseURL: string
  instanceId: string
  clientKey: string
  model?: string
  signal?: AbortSignal
}

type VerificationStage = 'health' | 'auth' | 'model'

export class PublicVerificationError extends Error {
  readonly stage: VerificationStage

  constructor(stage: VerificationStage, message: string) {
    super(message)
    this.name = 'PublicVerificationError'
    this.stage = stage
  }
}

const HEADER_TIMEOUT_MS = 10_000
const TOTAL_TIMEOUT_MS = 90_000

async function limitedText(response: Response, limit: number): Promise<string> {
  if (!response.body) throw new Error()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) throw new Error()
      chunks.push(value)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } finally {
    reader.releaseLock()
  }
}

/** Verify the complete text-only Messages lifecycle, including the per-run challenge. */
function checkEvents(source: string, challenge: string): void {
  let expected = 'message_start'
  let text = ''
  const frames = source.replace(/\r\n?/g, '\n').split('\n\n')
  if (frames.pop()?.trim()) throw new Error() // An unfinished final event is not dispatched by SSE.
  for (const frame of frames) {
    let event = ''
    const data: string[] = []
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    if (!data.length) continue
    const value = JSON.parse(data.join('\n'))
    if (value?.type !== event || expected === 'complete') throw new Error()
    if (event === 'ping') continue
    if (expected === 'text' && event === 'content_block_delta' && value.index === 0 &&
        value.delta?.type === 'text_delta' && typeof value.delta.text === 'string') {
      text += value.delta.text
      continue
    }
    if (expected === 'text' && event === 'content_block_stop' && value.index === 0) {
      expected = 'message_delta'
      continue
    }
    if (event !== expected) throw new Error()
    switch (event) {
      case 'message_start':
        if (value.message?.type !== 'message' || value.message.role !== 'assistant') throw new Error()
        expected = 'content_block_start'
        break
      case 'content_block_start':
        if (value.index !== 0 || value.content_block?.type !== 'text') throw new Error()
        expected = 'text'
        break
      case 'message_delta':
        if (value.delta?.stop_reason !== 'end_turn') throw new Error()
        expected = 'message_stop'
        break
      case 'message_stop':
        expected = 'complete'
        break
      default:
        throw new Error()
    }
  }
  if (expected !== 'complete' || text.trim() !== challenge) throw new Error()
}

/** Sends one billable message only after the public endpoint identifies itself and enforces authentication. */
export async function verifyPublicGateway(
  options: PublicVerificationOptions,
  fetcher: typeof fetch = fetch
): Promise<void> {
  let stage: VerificationStage = 'health'
  let failure = '公网验证需要 HTTP 或 HTTPS 网关地址、实例标识和客户密钥。'
  const stop = new AbortController()
  const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal
  const overall = setTimeout(() => stop.abort(), TOTAL_TIMEOUT_MS)
  try {
    const url = new URL(options.baseURL)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        !options.clientKey || !options.instanceId.trim()) throw new Error()
    const base = url.href.replace(/\/+$/, '')
    async function request(path: string, init: RequestInit): Promise<Response> {
      signal.throwIfAborted()
      const timeout = setTimeout(() => stop.abort(), HEADER_TIMEOUT_MS)
      try {
        const destination = base + path
        const response = await fetcher(destination, {
          ...init, redirect: path === '/healthz' && url.protocol === 'http:' ? 'manual' : 'error',
          credentials: 'omit', cache: 'no-store', signal
        })
        if (response.redirected || (response.url && response.url !== destination)) throw new Error()
        return response
      } finally {
        clearTimeout(timeout)
      }
    }

    failure = '无法通过公网地址确认本机网关的身份。'
    const health = await request('/healthz', { method: 'GET', headers: { accept: 'application/json' } })
    if (url.protocol === 'http:' && [301, 302, 303, 307, 308].includes(health.status)) {
      const location = health.headers.get('location')
      if (location && new URL(location, base + '/healthz').protocol === 'https:') {
        failure = '公网服务把 HTTP 请求重定向到 HTTPS，该地址未通过 HTTP 直连验证。'
      }
      throw new Error()
    }
    if (health.status !== 200 || health.headers.get('x-gateway-instance') !== options.instanceId ||
        JSON.parse(await limitedText(health, 8192))?.status !== 'ok') throw new Error()

    stage = 'auth'
    failure = '公网网关未通过无密钥和错误密钥的认证检查。'
    const common = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }
    for (const key of [null, randomBytes(32).toString('hex')]) {
      // An accidentally unprotected node also rejects this empty conversation before running an agent.
      const auth = await request('/v1/messages', {
        method: 'POST', headers: key ? { ...common, 'x-api-key': key } : common,
        body: JSON.stringify({ messages: [] })
      })
      if (auth.status !== 401) throw new Error()
      const error = JSON.parse(await limitedText(auth, 8192))
      if (error?.type !== 'error' || error.error?.type !== 'authentication_error') throw new Error()
    }

    stage = 'model'
    failure = '公网 Messages 请求未返回完整且匹配的 Claude 流式回答。'
    const challenge = 'verified-' + randomBytes(6).toString('hex')
    const response = await request('/v1/messages', {
      method: 'POST',
      headers: { ...common, accept: 'text/event-stream', 'x-api-key': options.clientKey },
      body: JSON.stringify({
        ...(options.model ? { model: options.model } : {}), stream: true, max_tokens: 32,
        messages: [{ role: 'user', content: 'Respond with exactly this text, without any formatting: ' + challenge }]
      })
    })
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
      throw new Error()
    }
    checkEvents(await limitedText(response, 96 * 1024), challenge)
    signal.throwIfAborted()
  } catch {
    // Server bodies, URLs and lower-level exception messages may include deployment secrets.
    throw new PublicVerificationError(stage, failure)
  } finally {
    clearTimeout(overall)
    stop.abort()
  }
}
