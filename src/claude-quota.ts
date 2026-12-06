import { query } from '@anthropic-ai/claude-agent-sdk'
import { agentEnvironment } from './agent-environment.ts'

const FRESH_FOR_MS = 60_000
const GIVE_UP_AFTER_MS = 20_000
const WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'] as const

export type QuotaWindow = {
  /** `five_hour`, `seven_day`, ... or `model:<name>` for a weekly window of one model. */
  key: string
  /** Percentage of the window used, 0-100. */
  utilization: number | null
  resets_at: string | null
}

/** How much of this machine's Claude plan is used up, as the router and its dashboard read it. */
export type ClaudeQuota = {
  /** False when no plan limits apply (API key, Bedrock, Vertex) or they could not be read. */
  available: boolean
  subscription_type: string | null
  windows: QuotaWindow[]
  checked_at: number
  error?: string
}

type Window = { utilization?: number | null; resets_at?: string | null } | null | undefined

function windowOf(key: string, value: Window): QuotaWindow[] {
  return value ? [{ key, utilization: value.utilization ?? null, resets_at: value.resets_at ?? null }] : []
}

async function read(cwd: string): Promise<ClaudeQuota> {
  const abort = new AbortController()
  const timeout = setTimeout(() => abort.abort(), GIVE_UP_AFTER_MS)
  // No prompt is ever sent: the session only answers the usage question, so it spends nothing.
  async function* silent(): AsyncGenerator<never> {
    await new Promise((resolve) => abort.signal.addEventListener('abort', resolve, { once: true }))
  }
  const session = query({
    prompt: silent(),
    options: {
      abortController: abort,
      cwd,
      env: agentEnvironment(),
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      settings: { disableClaudeAiConnectors: true },
      persistSession: false
    }
  })
  try {
    // Experimental in the SDK and pinned by version; a failure here only blanks the quota.
    const usage = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
      skipBehaviors: true
    })
    const limits = usage.rate_limits
    // The usage answer only names the plan family ("max"); the account names the plan itself.
    // Nothing else of the account is read: its email and organization stay on this machine.
    const plan = await session.accountInfo().then(
      (account) => account.subscriptionType,
      () => undefined
    )
    return {
      available: usage.rate_limits_available && limits !== null,
      subscription_type: plan ?? usage.subscription_type,
      windows: limits
        ? [
            ...WINDOWS.flatMap((key) => windowOf(key, limits[key])),
            ...(limits.model_scoped ?? []).flatMap((scoped) =>
              windowOf(`model:${scoped.display_name}`, scoped)
            )
          ]
        : [],
      checked_at: Date.now()
    }
  } finally {
    clearTimeout(timeout)
    abort.abort()
    session.close()
  }
}

/** Reads the quota at most once a minute, however many callers ask. */
export function quotaReader(cwd: string): () => Promise<ClaudeQuota> {
  let latest: ClaudeQuota | null = null
  let pending: Promise<ClaudeQuota> | null = null
  return () => {
    if (latest && Date.now() - latest.checked_at < FRESH_FOR_MS) {
      return Promise.resolve(latest)
    }
    pending ??= read(cwd)
      .catch(
        (error: unknown): ClaudeQuota => ({
          available: false,
          subscription_type: null,
          windows: [],
          checked_at: Date.now(),
          error: error instanceof Error ? error.message : String(error)
        })
      )
      .then((quota) => {
        latest = quota
        pending = null
        return quota
      })
    return pending
  }
}
