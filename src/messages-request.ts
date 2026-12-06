import { createHash } from 'node:crypto'

export type ConversationTurn = { role: 'user' | 'assistant'; text: string }
type ParsedTurn = ConversationTurn & { contentDigest: string }

export type MessagesRequest = {
  model: string | null
  system: string | null
  stream: boolean
  /** Every turn before the last user message. */
  history: ParsedTurn[]
  /** The last user message: what the agent is asked now. */
  prompt: string
  /** Image and document blocks of the last user message, passed to the agent as sent. */
  attachments: Record<string, unknown>[]
  promptDigest: string
  systemDigest: string | null
}

export class InvalidRequestError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const ATTACHMENT_TYPES: readonly string[] = ['image', 'document']

function* sortedFields(record: Record<string, unknown>): Generator<unknown> {
  for (const key of Object.keys(record).sort()) {
    yield key
    yield record[key]
  }
}

/** Hash JSON values in a stable order, including attachments. Iterate to support deeply nested documents. */
function contentDigest(content: unknown): string {
  // SDKs may send a text turn as a string or a single text block.
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  const stack: Iterator<unknown>[] = [[blocks].values()]
  const hash = createHash('sha256')
  while (stack.length > 0) {
    const next = stack[stack.length - 1].next()
    if (next.done) {
      stack.pop()
      hash.update('end\0')
    } else if (Array.isArray(next.value)) {
      hash.update('array\0')
      stack.push(next.value.values())
    } else if (isRecord(next.value)) {
      hash.update('object\0')
      stack.push(sortedFields(next.value))
    } else {
      // JSON escapes embedded NUL and unpaired surrogates, keeping the delimiter unambiguous.
      hash.update(JSON.stringify(next.value)).update('\0')
    }
  }
  return hash.digest('hex')
}

/**
 * Text of a Messages `content` value. With `attachments`, image and document blocks are collected
 * there and any other block is refused, so nothing the agent is asked about is silently lost.
 */
function contentText(
  content: unknown,
  where: string,
  attachments: Record<string, unknown>[] | null
): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    throw new InvalidRequestError(`${where}: content must be a string or an array of blocks`)
  }
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block) || typeof block.type !== 'string') {
      throw new InvalidRequestError(`${where}: every content block needs a type`)
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (attachments && ATTACHMENT_TYPES.includes(block.type)) {
      attachments.push(block)
    } else if (attachments) {
      throw new InvalidRequestError(
        `${where}: "${block.type}" content is not supported by this gateway`
      )
    }
  }
  return parts.join('\n')
}

export function parseMessagesRequest(body: unknown): MessagesRequest {
  if (!isRecord(body)) {
    throw new InvalidRequestError('request body must be a JSON object')
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InvalidRequestError('messages: at least one message is required')
  }
  const messages: unknown[] = body.messages
  const attachments: Record<string, unknown>[] = []
  const turns: ParsedTurn[] = messages.map((message, index) => {
    const where = `messages.${index}`
    if (!isRecord(message) || (message.role !== 'user' && message.role !== 'assistant')) {
      throw new InvalidRequestError(`${where}: role must be "user" or "assistant"`)
    }
    const last = index === messages.length - 1
    return {
      role: message.role,
      text: contentText(message.content, where, last ? attachments : null),
      contentDigest: contentDigest(message.content)
    }
  })
  const final = turns.at(-1)!
  if (final.role !== 'user') {
    throw new InvalidRequestError('messages: the last message must be a user message')
  }
  if (final.text.trim() === '' && attachments.length === 0) {
    throw new InvalidRequestError('messages: the last user message is empty')
  }
  const system =
    body.system === undefined || body.system === null
      ? null
      : contentText(body.system, 'system', null).trim() || null
  return {
    model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null,
    system,
    stream: body.stream === true,
    history: turns.slice(0, -1),
    prompt: final.text,
    attachments,
    promptDigest: final.contentDigest,
    systemDigest: body.system == null ? null : contentDigest(body.system)
  }
}

function conversationHash(request: MessagesRequest, owner: string) {
  const hash = createHash('sha256').update(JSON.stringify([owner, request.systemDigest]))
  for (const turn of request.history) {
    hash.update(turn.role).update(turn.contentDigest)
  }
  return hash
}

/** Versioned keys leave old, unscoped session and routing entries unreachable. */
export function historyKey(request: MessagesRequest, owner: string): string | null {
  return request.history.length ? 'v2:' + conversationHash(request, owner).digest('hex') : null
}

export function answeredKey(request: MessagesRequest, owner: string, text: string): string {
  const hash = conversationHash(request, owner)
  hash.update('user').update(request.promptDigest)
  hash.update('assistant').update(contentDigest(text))
  return 'v2:' + hash.digest('hex')
}

/** One prompt carrying the earlier turns, for a conversation this gateway holds no session for. */
export function promptWithHistory(history: readonly ConversationTurn[], prompt: string): string {
  if (history.length === 0) {
    return prompt
  }
  const turns = history
    .map((turn) => `<turn role="${turn.role}">\n${turn.text}\n</turn>`)
    .join('\n')
  return [
    'Earlier turns of this conversation, for context:',
    `<conversation_history>\n${turns}\n</conversation_history>`,
    'The latest user message, which you should respond to now:',
    prompt
  ].join('\n\n')
}
