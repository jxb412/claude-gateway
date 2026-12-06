import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  answerFailure,
  HttpError,
  presentedKey,
  presentsKey,
  readJsonObject,
  readMessagesRequest,
  sendJson
} from './anthropic-http.ts'
import type { ClaudeQuota, QuotaWindow } from './claude-quota.ts'
import { clientKeyDigest, clientOwner } from './client-access.ts'
import { ConversationIndex, flushOnExit } from './conversation-index.ts'
import { answeredKey, historyKey, type MessagesRequest } from './messages-request.ts'
import {
  loadRouterConfig,
  MIN_KEY_LENGTH,
  parseNode,
  saveNodes,
  saveOverrides,
  type RouterConfig,
  type RouterNode,
  type RouterOverrides
} from './router-config.ts'

const BUSY_RETRY_MS = 1000
const PROBE_TIMEOUT_MS = 2000
const QUOTA_INTERVAL_MS = 60_000
const QUOTA_TIMEOUT_MS = 30_000
const RECENT_REQUESTS = 200
// The page holds no data of its own: it asks for the key and reads /stats with it.
const DASHBOARD = readFileSync(new URL('./router-dashboard.html', import.meta.url))
const DASHBOARD_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer'
}

/** One routed request as the dashboard lists it; never the conversation's content. */
type RoutedRequest = {
  at: number
  ms: number
  node: string | null
  /** 0 when the upstream hung up before an answer. */
  status: number
  complete: boolean
  kind: 'new' | 'resumed' | 'moved'
  stream: boolean
  model: string | null
}

type NodeState = RouterNode & {
  healthy: boolean
  /** Runs the node last reported, which includes requests that did not come through this router. */
  running: number
  maxConcurrency: number
  /** Requests this router has open on the node; ahead of `running` between two probes. */
  inflight: number
  lastPickedAt: number
  /** Null until the node has told its Claude plan usage; older nodes never do. */
  quota: ClaudeQuota | null
}

type MessageClient = { id: string; key: string }

function load(node: NodeState): number {
  return Math.max(node.running, node.inflight) / Math.max(node.maxConcurrency, 1)
}

/** Opens the node's response. `fetch` is avoided: it gives up on a slow non-streaming answer. */
function forward(
  node: NodeState,
  body: Buffer,
  signal: AbortSignal,
  client: MessageClient | undefined
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const url = new URL('/v1/messages', node.url)
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const upstream = send(
      url,
      {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          'x-api-key': client?.key ?? node.apiKey,
          ...(client ? {
            'x-gateway-require-client': '1',
            'x-gateway-expected-client': client.id
          } : {})
        }
      },
      resolve
    )
    upstream.on('error', reject)
    upstream.end(body)
  })
}

/** Collects the answer text out of a relayed event stream, to key the conversation it extends. */
class RelayedAnswer {
  text = ''
  complete = false
  private readonly decoder = new StringDecoder('utf8')
  private pending = ''

  push(chunk: Buffer): void {
    this.pending += this.decoder.write(chunk)
    const lines = this.pending.split('\n')
    this.pending = lines.pop()!
    for (const line of lines) {
      if (!line.startsWith('data: ')) {
        continue
      }
      try {
        const event = JSON.parse(line.slice(6))
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          this.text += event.delta.text
        } else if (event.type === 'message_stop') {
          this.complete = true
        }
      } catch {
        // Not ours to judge: the bytes were already passed on as the node sent them.
      }
    }
  }
}

function startRouter(config: RouterConfig): void {
  const namedClients = config.clientKeys.size > 0
  const pins = new ConversationIndex({ file: join(config.stateDir, 'pins.json') })
  flushOnExit(pins)
  const startedAt = Date.now()
  const recent: RoutedRequest[] = []
  let routed = 0
  const tracked = (node: RouterNode): NodeState => ({
    ...node,
    healthy: false,
    running: 0,
    maxConcurrency: 1,
    inflight: 0,
    lastPickedAt: 0,
    quota: null
  })
  const nodes: NodeState[] = config.nodes.map(tracked)

  async function readQuota(node: NodeState): Promise<void> {
    try {
      const reply = await fetch(new URL('/quota', node.url), {
        redirect: 'error',
        headers: { 'x-api-key': node.apiKey },
        signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS)
      })
      node.quota = reply.ok ? ((await reply.json()) as ClaudeQuota) : null
    } catch {
      node.quota = null
    }
  }

  async function probe(node: NodeState): Promise<void> {
    try {
      const reply = await fetch(new URL('/healthz', node.url), {
        headers: namedClients ? { 'x-api-key': node.apiKey } : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
      const status = (await reply.json()) as {
        running?: unknown
        max_concurrency?: unknown
        client_isolation?: unknown
      }
      if (!reply.ok) {
        throw new Error(`status ${reply.status}`)
      }
      if (namedClients && status.client_isolation !== true) {
        throw new Error('node did not confirm client isolation')
      }
      if (!node.healthy) {
        console.log(`node ${node.name} is up`)
        void readQuota(node)
      }
      node.healthy = true
      node.running = typeof status.running === 'number' ? status.running : 0
      node.maxConcurrency =
        typeof status.max_concurrency === 'number' ? status.max_concurrency : 1
    } catch {
      if (node.healthy) {
        console.log(`node ${node.name} is down`)
      }
      node.healthy = false
    }
  }

  /** The least loaded healthy node; among equals, the one left alone the longest. */
  /** The node's plan windows that are full and have not reset yet, as it last reported them. */
  function usedUp(node: NodeState): QuotaWindow[] {
    if (!config.skipExhausted || !node.quota?.available) {
      return []
    }
    return node.quota.windows.filter(
      (window) =>
        (window.utilization ?? 0) >= 100 &&
        (window.resets_at === null || !(Date.parse(window.resets_at) <= Date.now()))
    )
  }

  /** A full overall window stops every request; a full per-model window only that model's. */
  function outOfQuota(node: NodeState, model: string | null): boolean {
    return usedUp(node).some(({ key }) => {
      if (key === 'five_hour' || key === 'seven_day') {
        return true
      }
      const scope = key.startsWith('model:') ? key.slice('model:'.length) : key.replace('seven_day_', '')
      return model !== null && model.toLowerCase().includes(scope.toLowerCase())
    })
  }

  function leastBusy(excluded: ReadonlySet<string>, model: string | null): NodeState | null {
    let best: NodeState | null = null
    for (const node of nodes) {
      if (!node.healthy || excluded.has(node.name) || outOfQuota(node, model)) {
        continue
      }
      if (
        !best ||
        load(node) < load(best) ||
        (load(node) === load(best) && node.lastPickedAt < best.lastPickedAt)
      ) {
        best = node
      }
    }
    return best
  }

  async function relay(
    node: NodeState,
    upstream: IncomingMessage,
    res: ServerResponse,
    request: MessagesRequest,
    owner: string
  ): Promise<{ status: number; complete: boolean }> {
    const status = upstream.statusCode ?? 502
    const contentType = upstream.headers['content-type'] ?? 'application/json'
    const streamed = contentType.startsWith('text/event-stream')
    res.writeHead(status, {
      'content-type': contentType,
      'x-gateway-node': node.name,
      ...(streamed ? { 'cache-control': 'no-cache', 'x-accel-buffering': 'no' } : {})
    })
    const answer = new RelayedAnswer()
    const chunks: Buffer[] = []
    for await (const chunk of upstream) {
      res.write(chunk)
      if (streamed) {
        answer.push(chunk as Buffer)
      } else {
        chunks.push(chunk as Buffer)
      }
    }
    res.end()
    if (!streamed && status === 200) {
      try {
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        answer.text = message.content?.[0]?.text ?? ''
        answer.complete = true
      } catch {
        // An answer that cannot be read pins nothing; its follow-up is routed like a new conversation.
      }
    }
    if (status === 200 && answer.complete) {
      // The node keys its session the same way, so the follow-up finds both this pin and that session.
      pins.set(answeredKey(request, owner, answer.text), node.name)
    }
    return { status, complete: status === 200 && answer.complete }
  }

  async function handleMessages(
    req: IncomingMessage,
    res: ServerResponse,
    client?: MessageClient
  ): Promise<void> {
    const owner = client ? `client:${client.id}` : 'single'
    const { request, body } = await readMessagesRequest(req)
    const abort = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) {
        abort.abort()
      }
    })

    const previous = historyKey(request, owner)
    const pinnedName = previous ? pins.get(previous) : undefined
    const pinnedNode =
      nodes.find(
        (node) => node.name === pinnedName && node.healthy && !outOfQuota(node, request.model)
      ) ?? null
    if (pinnedName && !pinnedNode) {
      console.log(
        `node ${pinnedName} is unavailable or out of quota; its conversation moves and replays history`
      )
    }
    // A follow-up only has its session on the node that answered before, so it waits for that node.
    let pinned = pinnedNode
    const excluded = new Set<string>()
    const waitUntil = Date.now() + config.busyWaitMs
    let sawBusy = false
    const entry: RoutedRequest = {
      at: Date.now(),
      ms: 0,
      node: null,
      status: 0,
      complete: false,
      kind: !pinnedName ? 'new' : pinnedNode ? 'resumed' : 'moved',
      stream: request.stream,
      model: request.model
    }

    try {
      while (!abort.signal.aborted) {
        if (pinned && (!nodes.includes(pinned) || !pinned.healthy || outOfQuota(pinned, request.model))) {
          pinned = null
          entry.kind = 'moved'
        }
        const node = pinned ?? leastBusy(excluded, request.model)
        if (!node) {
          entry.node = null
          if (sawBusy) {
            throw new HttpError(429, 'rate_limit_error', 'every node is at its concurrency limit')
          }
          if (nodes.some((other) => other.healthy && outOfQuota(other, request.model))) {
            throw new HttpError(
              429,
              'rate_limit_error',
              'every available node has used up its Claude quota for this request'
            )
          }
          throw new HttpError(503, 'overloaded_error', 'no healthy node is available')
        }
        node.inflight += 1
        node.lastPickedAt = Date.now()
        entry.node = node.name
        try {
          let upstream: IncomingMessage
          try {
            upstream = await forward(node, body, abort.signal, client)
          } catch {
            if (!abort.signal.aborted) {
              console.log(`node ${node.name} did not answer; trying another`)
              node.healthy = false
              excluded.add(node.name)
              if (pinned) {
                entry.kind = 'moved'
              }
              pinned = null
            }
            continue
          }
          if (upstream.statusCode === 429) {
            sawBusy = true
            if (pinned && Date.now() < waitUntil) {
              upstream.resume()
              await sleep(BUSY_RETRY_MS, undefined, { signal: abort.signal }).catch(() => {})
              continue
            }
            if (!pinned) {
              upstream.resume()
              excluded.add(node.name)
              continue
            }
          }
          entry.status = upstream.statusCode ?? 502
          entry.complete = (await relay(node, upstream, res, request, owner)).complete
          return
        } finally {
          node.inflight -= 1
        }
      }
    } catch (error) {
      if (abort.signal.aborted) {
        entry.status = 0
      } else if (error instanceof HttpError) {
        entry.status = error.status
      } else if (entry.status === 0) {
        entry.status = 502
      }
      throw error
    } finally {
      entry.ms = Date.now() - entry.at
      routed += 1
      recent.unshift(entry)
      recent.length = Math.min(recent.length, RECENT_REQUESTS)
    }
  }

  function nodeStatus(): object[] {
    return nodes.map((node) => ({
      name: node.name,
      url: node.url.origin,
      healthy: node.healthy,
      running: Math.max(node.running, node.inflight),
      max_concurrency: node.maxConcurrency,
      quota: node.quota,
      used_up: usedUp(node)
    }))
  }

  const invalid = (message: string): HttpError =>
    new HttpError(400, 'invalid_request_error', message)

  /** Adds the node, or changes the address or key of the one with that name. */
  function saveNode(name: string, input: Record<string, unknown>): NodeState {
    const existing = nodes.find((node) => node.name === name)
    const key = typeof input.apiKey === 'string' && input.apiKey !== '' ? input.apiKey : undefined
    if (key !== undefined && key.length < MIN_KEY_LENGTH) {
      throw invalid(`"apiKey" must be at least ${MIN_KEY_LENGTH} characters, like the node's own`)
    }
    let next: RouterNode
    try {
      next = parseNode(
        { name, url: input.url, apiKey: key ?? existing?.apiKey ?? '' },
        'node',
        config.clientKeys
      )
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : String(error))
    }
    // Otherwise the stored key would be sent to whatever address a dashboard user typed.
    if (existing && key === undefined && next.url.origin !== existing.url.origin) {
      throw invalid('a node moved to another address needs its "apiKey" entered again')
    }
    // A probe of an old address or credential must never enable routing to its replacement.
    const node = existing && existing.url.href === next.url.href && existing.apiKey === next.apiKey
      ? existing
      : tracked(next)
    const updated = [...nodes]
    if (existing) {
      updated[updated.indexOf(existing)] = node
    } else {
      updated.push(node)
    }
    saveNodes(config.nodesFile, updated)
    nodes.splice(0, nodes.length, ...updated)
    console.log(`node ${name} ${existing ? 'changed' : 'added'} from the dashboard: ${next.url.origin}`)
    void probe(node)
    return node
  }

  /** The limit lives on the node, which enforces and keeps it; the router only passes it on. */
  async function setConcurrency(node: NodeState, value: unknown): Promise<void> {
    let reply: Response
    try {
      reply = await fetch(new URL('/config', node.url), {
        method: 'PUT',
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-api-key': node.apiKey },
        body: JSON.stringify({ max_concurrency: value }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
    } catch {
      throw new HttpError(502, 'api_error', `node ${node.name} could not be reached to set its limit`)
    }
    const answer = (await reply.json().catch(() => null)) as {
      max_concurrency?: number
      error?: { message?: string }
    } | null
    if (reply.status === 400) {
      throw invalid(answer?.error?.message ?? 'the node refused that limit')
    }
    if (!reply.ok || typeof answer?.max_concurrency !== 'number') {
      throw new HttpError(
        502,
        'api_error',
        `node ${node.name} did not take the limit (status ${reply.status}); it may run an older version`
      )
    }
    node.maxConcurrency = answer.max_concurrency
    console.log(`node ${node.name} max concurrency set to ${answer.max_concurrency} from the dashboard`)
  }

  function removeNode(name: string): void {
    const index = nodes.findIndex((node) => node.name === name)
    if (index < 0) {
      throw new HttpError(404, 'not_found_error', `no node named ${name}`)
    }
    if (nodes.length === 1) {
      throw invalid('the last node cannot be removed')
    }
    nodes.splice(index, 1)
    saveNodes(config.nodesFile, nodes)
    console.log(`node ${name} removed from the dashboard`)
  }

  function bounded(value: unknown, name: string, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw invalid(`"${name}" must be an integer from ${min} to ${max}`)
    }
    return value
  }

  function saveSettings(input: Record<string, unknown>): void {
    const next: RouterOverrides = { ...config.overrides }
    // A value sent back unchanged is not an override: the environment keeps deciding it.
    if (input.health_interval_ms !== undefined && input.health_interval_ms !== config.healthIntervalMs) {
      next.healthIntervalMs = bounded(input.health_interval_ms, 'health_interval_ms', 500, 600_000)
    }
    if (input.busy_wait_ms !== undefined && input.busy_wait_ms !== config.busyWaitMs) {
      next.busyWaitMs = bounded(input.busy_wait_ms, 'busy_wait_ms', 1000, 3_600_000)
    }
    if (input.skip_exhausted !== undefined && input.skip_exhausted !== config.skipExhausted) {
      if (typeof input.skip_exhausted !== 'boolean') {
        throw invalid('"skip_exhausted" must be true or false')
      }
      next.skipExhausted = input.skip_exhausted
    }
    if (input.api_key !== undefined) {
      if (typeof input.api_key !== 'string' || input.api_key.trim().length < MIN_KEY_LENGTH) {
        throw invalid(`"api_key" must be at least ${MIN_KEY_LENGTH} characters`)
      }
      next.apiKey = input.api_key.trim()
      if (config.clientKeys.has(clientKeyDigest(next.apiKey))) {
        throw invalid('the router administration key must differ from every client key')
      }
    }
    // Saved before it applies: a key that could not be kept must not lock the next start out.
    saveOverrides(config.overridesFile, next)
    const changed = Object.keys(next).filter(
      (field) => next[field as keyof RouterOverrides] !== config[field as keyof RouterOverrides]
    )
    config.overrides = next
    Object.assign(config, next)
    scheduleProbes()
    console.log(`settings changed from the dashboard: ${changed.join(', ') || 'nothing'}`)
  }

  function settings(): object {
    return {
      host: config.host,
      port: config.port,
      nodes_file: config.nodesFile,
      state_dir: config.stateDir,
      health_interval_ms: config.healthIntervalMs,
      busy_wait_ms: config.busyWaitMs,
      skip_exhausted: config.skipExhausted,
      overridden: Object.keys(config.overrides)
    }
  }

  function nodeNamed(path: string): string | null {
    if (!path.startsWith('/nodes/')) {
      return null
    }
    try {
      return decodeURIComponent(path.slice('/nodes/'.length))
    } catch {
      throw invalid('the node name in the path is not valid')
    }
  }

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://router').pathname
      if (req.method === 'GET' && path === '/healthz') {
        const healthy = nodes.filter((node) => node.healthy).length
        sendJson(res, healthy > 0 ? 200 : 503, JSON.stringify({ status: 'ok', healthy_nodes: healthy }))
        return
      }
      if (req.method === 'GET' && (path === '/' || path === '/dashboard')) {
        res.writeHead(200, DASHBOARD_HEADERS)
        res.end(DASHBOARD)
        return
      }
      if (req.method === 'POST' && path === '/v1/messages' && namedClients) {
        const id = clientOwner(req, config.clientKeys)
        const key = presentedKey(req)
        if (id === undefined || key === undefined) {
          throw new HttpError(401, 'authentication_error', 'invalid client key')
        }
        await handleMessages(req, res, { id, key })
        return
      }
      if (!presentsKey(req, config.apiKey)) {
        throw new HttpError(401, 'authentication_error', 'invalid x-api-key')
      }
      if (req.method === 'GET' && path === '/nodes') {
        sendJson(res, 200, JSON.stringify(nodeStatus()))
        return
      }
      if (path === '/config' && req.method === 'GET') {
        sendJson(res, 200, JSON.stringify(settings()))
        return
      }
      if (path === '/config' && req.method === 'PUT') {
        saveSettings(await readJsonObject(req))
        sendJson(res, 200, JSON.stringify(settings()))
        return
      }
      const named = nodeNamed(path)
      if (named !== null && req.method === 'PUT') {
        const input = await readJsonObject(req)
        const node = saveNode(named, input)
        if (input.max_concurrency !== undefined) {
          await setConcurrency(node, input.max_concurrency)
        }
        sendJson(res, 200, JSON.stringify(nodeStatus()))
        return
      }
      if (named !== null && req.method === 'DELETE') {
        removeNode(named)
        sendJson(res, 200, JSON.stringify(nodeStatus()))
        return
      }
      if (req.method === 'GET' && path === '/stats') {
        sendJson(
          res,
          200,
          JSON.stringify({
            started_at: startedAt,
            now: Date.now(),
            pinned_conversations: pins.size,
            routed_requests: routed,
            nodes: nodeStatus(),
            requests: recent
          })
        )
        return
      }
      if (req.method === 'POST' && path === '/v1/messages') {
        await handleMessages(req, res)
        return
      }
      throw new HttpError(404, 'not_found_error', `no route for ${req.method} ${path}`)
    })().catch((error: unknown) => {
      // The upstream hung up mid-relay: there is nobody left to answer.
      if (!res.destroyed) {
        answerFailure(res, error, 502)
      }
    })
  })

  const probeAll = (): Promise<unknown> => Promise.all(nodes.map(probe))
  let probeTimer: NodeJS.Timeout | null = null
  function scheduleProbes(): void {
    if (probeTimer) {
      clearInterval(probeTimer)
    }
    probeTimer = setInterval(() => void probeAll(), config.healthIntervalMs)
  }
  void probeAll().then(() => {
    scheduleProbes()
    setInterval(() => {
      for (const node of nodes) {
        if (node.healthy) {
          void readQuota(node)
        }
      }
    }, QUOTA_INTERVAL_MS)
    server.listen(config.port, config.host, () => {
      console.log(`claude-gateway router listening on http://${config.host}:${config.port}`)
      for (const node of nodes) {
        console.log(`  ${node.name}: ${node.url.origin} (${node.healthy ? 'up' : 'down'})`)
      }
    })
  })
}

try {
  startRouter(loadRouterConfig())
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
