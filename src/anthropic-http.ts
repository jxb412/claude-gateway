import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  InvalidRequestError,
  parseMessagesRequest,
  type MessagesRequest
} from './messages-request.ts'

const MAX_BODY_BYTES = 10 * 1024 * 1024

export type ErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'not_found_error'
  | 'request_too_large'
  | 'rate_limit_error'
  | 'api_error'
  | 'overloaded_error'

/** A failure answered in the Messages API's error shape, so Anthropic clients read it natively. */
export class HttpError extends Error {
  readonly status: number
  readonly errorType: ErrorType

  constructor(status: number, errorType: ErrorType, message: string) {
    super(message)
    this.status = status
    this.errorType = errorType
  }
}

export function errorBody(type: ErrorType, message: string): string {
  return JSON.stringify({ type: 'error', error: { type, message } })
}

export function sendJson(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(body)
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

export function presentedKey(req: IncomingMessage): string | undefined {
  const header = req.headers['x-api-key']
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
  return (Array.isArray(header) ? header[0] : header) ?? bearer
}

export function presentsKey(req: IncomingMessage, key: string): boolean {
  const presented = presentedKey(req)
  // Digests are equal length, so the comparison leaks neither the key nor its length.
  return presented !== undefined && timingSafeEqual(digest(presented), digest(key))
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) {
      throw new HttpError(413, 'request_too_large', 'request body is too large')
    }
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_request_error', 'request body is not valid JSON')
  }
}

export async function readJsonObject(
  req: IncomingMessage,
  limit = 64 * 1024
): Promise<Record<string, unknown>> {
  const json = parseJson(await readBody(req, limit))
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new HttpError(400, 'invalid_request_error', 'request body must be a JSON object')
  }
  return json as Record<string, unknown>
}

/** The request as parsed, and its bytes for a caller that passes it on unchanged. */
export async function readMessagesRequest(
  req: IncomingMessage
): Promise<{ request: MessagesRequest; body: Buffer }> {
  const body = await readBody(req, MAX_BODY_BYTES)
  const json = parseJson(body)
  try {
    return { request: parseMessagesRequest(json), body }
  } catch (error) {
    if (error instanceof InvalidRequestError) {
      throw new HttpError(400, 'invalid_request_error', error.message)
    }
    throw error
  }
}

/** Answers a request whose handler threw; a response already under way can only be ended. */
export function answerFailure(res: ServerResponse, error: unknown, fallbackStatus = 500): void {
  if (res.headersSent) {
    res.end()
    return
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, errorBody(error.errorType, error.message))
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  console.error(`request failed: ${message}`)
  sendJson(res, fallbackStatus, errorBody('api_error', message))
}
