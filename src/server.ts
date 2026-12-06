import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AgentRunError, runAgent, type AgentRunResult, type AgentUsage } from './agent-run.ts'
import {
  answerFailure,
  HttpError,
  presentsKey,
  readJsonObject,
  readMessagesRequest,
  sendJson
} from './anthropic-http.ts'
import { quotaReader } from './claude-quota.ts'
import { clientOwner, workspaceForClient } from './client-access.ts'
import { ConversationIndex, flushOnExit } from './conversation-index.ts'
import {
  loadGatewayConfig,
  MAX_CONCURRENCY_CEILING,
  saveMaxConcurrency,
  type GatewayConfig
} from './gateway-config.ts'
import { answeredKey, historyKey, promptWithHistory, type MessagesRequest } from './messages-request.ts'

const PING_INTERVAL_MS = 15_000

function messageEnvelope(id: string, model: string, usage: AgentUsage, text: string | null) {
  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content: text === null ? [] : [{ type: 'text', text }],
    stop_reason: text === null ? null : 'end_turn',
    stop_sequence: null,
    usage
  }
}

const NO_USAGE: AgentUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0
}

export function startGateway(config: GatewayConfig, managedInstance?: string) {
  const sessions = new ConversationIndex({ file: join(config.stateDir, 'sessions.json') })
  if (!managedInstance) flushOnExit(sessions)
  const quota = quotaReader(config.cwd)
  let running = 0

  /** Resumes the conversation's own session when this gateway has it, else replays its history. */
  async function answer(
    request: MessagesRequest,
    owner: string,
    runConfig: GatewayConfig,
    signal: AbortSignal,
    onText: (text: string) => void
  ): Promise<AgentRunResult> {
    const priorKey = historyKey(request, owner)
    let resume = priorKey ? sessions.get(priorKey) : undefined
    const base = {
      attachments: request.attachments,
      system: request.system,
      model: request.model,
      signal
    }
    let emitted = false
    const forward = (text: string): void => {
      emitted = true
      onText(text)
    }
    let result: AgentRunResult
    try {
      result = await runAgent(
        runConfig,
        resume
          ? { ...base, prompt: request.prompt, resume }
          : { ...base, prompt: promptWithHistory(request.history, request.prompt) },
        forward
      )
    } catch (error) {
      // A session that no longer loads (its transcript was cleaned up) must not fail the request.
      if (!resume || emitted || signal.aborted) {
        throw error
      }
      sessions.delete(priorKey!)
      resume = undefined
      result = await runAgent(
        runConfig,
        { ...base, prompt: promptWithHistory(request.history, request.prompt) },
        forward
      )
    }
    console.log(
      `session ${result.sessionId ?? '-'} ${resume ? 'resumed' : 'started'}, ` +
        `${result.usage.output_tokens} output tokens, tools: ${result.toolsUsed.join(',') || '-'}`
    )
    if (result.sessionId) {
      sessions.set(answeredKey(request, owner, result.text), result.sessionId)
    }
    return result
  }

  async function handleMessages(req: IncomingMessage, res: ServerResponse, clientId?: string): Promise<void> {
    const { request } = await readMessagesRequest(req)
    if (running >= config.maxConcurrency) {
      throw new HttpError(429, 'rate_limit_error', 'the gateway is at its concurrency limit')
    }
    const owner = clientId === undefined ? 'single' : `client:${clientId}`
    const runConfig = clientId === undefined ? config : { ...config, cwd: workspaceForClient(config.cwd, owner) }

    const abort = new AbortController()
    const timeout = setTimeout(() => abort.abort(), config.timeoutMs)
    // The upstream went away: stop the agent instead of letting it work for nobody.
    res.on('close', () => {
      if (!res.writableEnded) {
        abort.abort()
      }
    })
    const id = `msg_gw_${randomUUID().replaceAll('-', '')}`
    const requestedModel = config.forcedModel ?? request.model ?? 'claude'
    running += 1
    try {
      if (!request.stream) {
        const result = await answer(request, owner, runConfig, abort.signal, () => {})
        sendJson(
          res,
          200,
          JSON.stringify(
            messageEnvelope(id, result.model ?? requestedModel, result.usage, result.text)
          )
        )
        return
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        // Tunnels and reverse proxies otherwise hold the stream back until it ends.
        'x-accel-buffering': 'no'
      })
      const send = (event: string, data: unknown): void => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      }
      send('message_start', {
        type: 'message_start',
        message: messageEnvelope(id, requestedModel, NO_USAGE, null)
      })
      // Tool calls can run for a long time with no text; pings keep the tunnel from idling out.
      const ping = setInterval(() => send('ping', { type: 'ping' }), PING_INTERVAL_MS)
      let blockOpen = false
      const closeBlock = (): void => {
        if (blockOpen) {
          send('content_block_stop', { type: 'content_block_stop', index: 0 })
          blockOpen = false
        }
      }
      try {
        const result = await answer(request, owner, runConfig, abort.signal, (text) => {
          if (!blockOpen) {
            send('content_block_start', {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' }
            })
            blockOpen = true
          }
          send('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text }
          })
        })
        closeBlock()
        send('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: result.usage
        })
        send('message_stop', { type: 'message_stop' })
      } catch (error) {
        closeBlock()
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[${id}] agent run failed: ${message}`)
        send('error', { type: 'error', error: { type: 'api_error', message } })
      } finally {
        clearInterval(ping)
        res.end()
      }
    } finally {
      running -= 1
      clearTimeout(timeout)
    }
  }

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://gateway').pathname
      const admin = presentsKey(req, config.apiKey)
      if (req.method === 'GET' && path === '/healthz') {
        if (managedInstance) {
          res.setHeader('x-gateway-instance', managedInstance)
          res.setHeader('cache-control', 'no-store')
        }
        // The router reads the load from here to pick the least busy node.
        sendJson(
          res,
          200,
          JSON.stringify({
            status: 'ok', running, max_concurrency: config.maxConcurrency,
            ...(admin && config.clientKeys.size ? { client_isolation: true } : {})
          })
        )
        return
      }
      if (req.method === 'POST' && path === '/v1/messages') {
        const client = clientOwner(req, config.clientKeys)
        const expected = req.headers['x-gateway-expected-client']
        if (expected !== undefined && (client === undefined || client !== expected)) {
          throw new HttpError(401, 'authentication_error', 'client credential does not match node configuration')
        }
        const singleUser = !config.clientKeys.size && admin && !req.headers['x-gateway-require-client']
        if (client === undefined && !singleUser) {
          throw new HttpError(401, 'authentication_error', 'a valid client API key is required')
        }
        await handleMessages(req, res, client)
        return
      }
      if (!admin) throw new HttpError(401, 'authentication_error', 'invalid admin API key')
      // The one setting a router may change: it cannot widen what the agent is allowed to do.
      if (req.method === 'PUT' && path === '/config') {
        const value = (await readJsonObject(req)).max_concurrency
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 1 ||
          value > MAX_CONCURRENCY_CEILING
        ) {
          throw new HttpError(
            400,
            'invalid_request_error',
            `"max_concurrency" must be an integer from 1 to ${MAX_CONCURRENCY_CEILING}`
          )
        }
        saveMaxConcurrency(config.settingsFile, value)
        config.maxConcurrency = value
        console.log(`max concurrency set to ${value}`)
        sendJson(res, 200, JSON.stringify({ max_concurrency: value }))
        return
      }
      if (req.method === 'GET' && path === '/quota') {
        sendJson(res, 200, JSON.stringify(await quota()))
        return
      }
      throw new HttpError(404, 'not_found_error', `no route for ${req.method} ${path}`)
    })().catch((error: unknown) => {
      answerFailure(res, error, error instanceof AgentRunError ? 502 : 500)
    })
  })

  server.listen(config.port, config.host, () => {
    if (managedInstance) return
    console.log(`claude-gateway listening on http://${config.host}:${config.port}`)
    console.log(`  public URL: ${config.publicUrl ?? '(set GATEWAY_PUBLIC_URL to display)'}`)
    if (config.clientKeys.size) console.log('  client key and connection URL: npm run connection -- <client-id>')
    console.log(`  cwd:   ${config.cwd}`)
    console.log(`  tools: ${config.allowedTools.join(', ') || '(none)'}`)
  })
  if (managedInstance) server.once('close', () => sessions.flush())
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    startGateway(loadGatewayConfig())
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
