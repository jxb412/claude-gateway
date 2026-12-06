import { query, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { agentEnvironment } from './agent-environment.ts'
import type { GatewayConfig } from './gateway-config.ts'
import { workspaceBoundary } from './workspace-boundary.ts'

export type AgentRunInput = {
  prompt: string
  /** Image and document blocks sent along with the prompt. */
  attachments: Record<string, unknown>[]
  system: string | null
  model: string | null
  resume?: string
  signal: AbortSignal
}

export type AgentUsage = {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
}

export type AgentRunResult = {
  text: string
  sessionId: string | null
  model: string | null
  usage: AgentUsage
  /** Tools the main agent called, in order; kept out of the answer, reported for the log. */
  toolsUsed: string[]
}

export class AgentRunError extends Error {}

function agentOptions(config: GatewayConfig, input: AgentRunInput): Options {
  const abortController = new AbortController()
  if (input.signal.aborted) {
    abortController.abort()
  } else {
    input.signal.addEventListener('abort', () => abortController.abort(), { once: true })
  }
  const model = config.forcedModel ?? input.model
  return {
    abortController,
    cwd: config.cwd,
    env: agentEnvironment(),
    hooks: { PreToolUse: [{ hooks: [workspaceBoundary(config.cwd)] }] },
    // `tools` removes everything else from the model's context; `allowedTools` pre-approves the
    // rest; `dontAsk` denies whatever is not pre-approved, since nobody is here to answer a prompt.
    tools: config.allowedTools,
    allowedTools: config.allowedTools,
    permissionMode: 'dontAsk',
    settingSources: config.settingSources,
    // Connectors of the signed-in account and configured MCP servers would add tools outside the whitelist.
    strictMcpConfig: true,
    mcpServers: {},
    settings: { disableClaudeAiConnectors: true },
    maxTurns: config.maxTurns,
    includePartialMessages: true,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      ...(input.system ? { append: input.system } : {})
    },
    ...(model ? { model } : {}),
    // Keep the saved parent turn intact when two conversations branch from it.
    ...(input.resume ? { resume: input.resume, forkSession: config.clientKeys.size > 0 } : {})
  }
}

function numberField(source: unknown, key: string): number {
  const value = (source as Record<string, unknown> | null | undefined)?.[key]
  return typeof value === 'number' ? value : 0
}

/** Text alone goes as a plain prompt; attachments need the message form to carry their blocks. */
function agentPrompt(input: AgentRunInput): string | AsyncIterable<SDKUserMessage> {
  if (input.attachments.length === 0) {
    return input.prompt
  }
  // Blocks are passed on as upstream sent them; the API is what validates their shape.
  const content = [
    ...input.attachments,
    ...(input.prompt.trim() ? [{ type: 'text', text: input.prompt }] : [])
  ] as unknown as SDKUserMessage['message']['content']
  return (async function* (): AsyncGenerator<SDKUserMessage> {
    yield {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null
    }
  })()
}

/**
 * Runs one agent turn and reports the main agent's answer text as it streams. The agent may call
 * tools over several model turns; their text is joined into one answer and the tool calls stay
 * here, because an upstream that saw them would try to execute them itself.
 */
export async function runAgent(
  config: GatewayConfig,
  input: AgentRunInput,
  onText: (text: string) => void
): Promise<AgentRunResult> {
  let text = ''
  let sessionId: string | null = null
  let model: string | null = null
  let openTextBlock: number | null = null
  let completed = false
  const toolsUsed: string[] = []
  let usage: AgentUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0
  }
  const emit = (chunk: string): void => {
    if (chunk !== '') {
      text += chunk
      onText(chunk)
    }
  }

  for await (const message of query({ prompt: agentPrompt(input), options: agentOptions(config, input) })) {
    if (message.type === 'system' && message.subtype === 'init') {
      sessionId = message.session_id
      model = message.model
    } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
      const { trigger, pre_tokens } = message.compact_metadata
      console.log(`session ${message.session_id} compacted (${trigger}, ${pre_tokens} tokens before)`)
    } else if (message.type === 'stream_event' && message.parent_tool_use_id === null) {
      const event = message.event
      if (event.type === 'content_block_start') {
        openTextBlock = event.content_block.type === 'text' ? event.index : null
        if (event.content_block.type === 'tool_use') {
          toolsUsed.push(event.content_block.name)
        }
        if (openTextBlock !== null && text !== '') {
          emit('\n\n')
        }
      } else if (event.type === 'content_block_delta') {
        if (event.index === openTextBlock && event.delta.type === 'text_delta') {
          emit(event.delta.text)
        }
      } else if (event.type === 'content_block_stop' && event.index === openTextBlock) {
        openTextBlock = null
      }
    } else if (message.type === 'result') {
      sessionId = message.session_id
      usage = {
        input_tokens: numberField(message.usage, 'input_tokens'),
        output_tokens: numberField(message.usage, 'output_tokens'),
        cache_creation_input_tokens: numberField(message.usage, 'cache_creation_input_tokens'),
        cache_read_input_tokens: numberField(message.usage, 'cache_read_input_tokens')
      }
      if (message.subtype !== 'success') {
        const errors = 'errors' in message && Array.isArray(message.errors) ? message.errors : []
        throw new AgentRunError(
          [`agent stopped: ${message.subtype}`, ...errors.map(String)].join(': ')
        )
      }
      if (message.is_error) {
        throw new AgentRunError(message.result || 'agent reported an error')
      }
      if (text === '') {
        emit(message.result)
      }
      completed = true
      // With message-form input the stream would otherwise stay open for a next message.
      break
    }
  }

  if (!completed) {
    throw new AgentRunError(input.signal.aborted ? 'request aborted' : 'agent ended without a result')
  }
  return { text, sessionId, model, usage, toolsUsed }
}
