import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'

// Loaded in the integration test's child processes only.
registerHooks({
  resolve(specifier, context, next) {
    return specifier === '@anthropic-ai/claude-agent-sdk'
      ? { url: import.meta.url, shortCircuit: true }
      : next(specifier, context)
  }
})

export function query({ prompt, options }) {
  if (options.persistSession === false) {
    return {
      async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
        return { rate_limits_available: false, rate_limits: null, subscription_type: null }
      },
      async accountInfo() { return {} },
      close() {}
    }
  }
  return (async function* () {
    const session = options.resume && !options.forkSession ? options.resume : randomUUID()
    let content = prompt
    if (typeof prompt !== 'string') {
      for await (const entry of prompt) content = entry.message.content
    }
    appendFileSync(process.env.TEST_AGENT_LOG, JSON.stringify({
      cwd: options.cwd, resume: options.resume ?? null, session, content
    }) + '\n')
    if (content === 'wait for disconnect') {
      await sleep(30_000, undefined, { signal: options.abortController.signal })
    }
    yield { type: 'result', subtype: 'success', result: 'ack', session_id: session, usage: {} }
  })()
}
