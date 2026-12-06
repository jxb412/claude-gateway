import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { writeFileAtomic } from './atomic-file.ts'
import { clientKeyDigest, configuredClientKeys } from './client-access.ts'
import { positiveInt } from './gateway-config.ts'

export const MIN_KEY_LENGTH = 24

export type RouterNode = { name: string; url: URL; apiKey: string }

/** What the dashboard changed. Saved apart from the environment and laid over it at start. */
export type RouterOverrides = {
  apiKey?: string
  healthIntervalMs?: number
  busyWaitMs?: number
  skipExhausted?: boolean
}

export type RouterConfig = {
  apiKey: string
  clientKeys: ReadonlyMap<string, string>
  host: string
  port: number
  nodes: RouterNode[]
  nodesFile: string
  stateDir: string
  healthIntervalMs: number
  /** How long a follow-up waits for its own busy node before the router gives up on it. */
  busyWaitMs: number
  /** Whether a node that has used up its Claude plan quota is left out until the quota resets. */
  skipExhausted: boolean
  overrides: RouterOverrides
  overridesFile: string
}

export function parseNode(entry: unknown, where: string, clientKeys: ReadonlyMap<string, string>): RouterNode {
  const { name, url, apiKey } = (entry ?? {}) as Record<string, unknown>
  if (typeof name !== 'string' || typeof url !== 'string' || typeof apiKey !== 'string') {
    throw new Error(`${where} needs string "name", "url" and "apiKey"`)
  }
  if (name.length === 0 || name.length > 64 || name.trim() !== name) {
    throw new Error(`${where}: "name" must be 1 to 64 characters with no surrounding spaces`)
  }
  if (apiKey.length === 0) {
    throw new Error(`${where}: "apiKey" is empty`)
  }
  if (clientKeys.has(clientKeyDigest(apiKey))) {
    throw new Error(`${where}: node administration keys must differ from every client key`)
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${where}: "url" is not a URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${where}: "url" must start with http:// or https://`)
  }
  return { name, url: parsed, apiKey }
}

function loadNodes(file: string, clientKeys: ReadonlyMap<string, string>): RouterNode[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read node list ${file}: ${error instanceof Error ? error.message : error}`)
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${file} must be a non-empty JSON array of nodes`)
  }
  const names = new Set<string>()
  return parsed.map((entry, index) => {
    const node = parseNode(entry, `${file}: node ${index}`, clientKeys)
    // The name is what conversations are pinned to, so it has to stay unique and stable.
    if (names.has(node.name)) {
      throw new Error(`${file}: node name "${node.name}" is used twice`)
    }
    names.add(node.name)
    return node
  })
}

// Both files hold keys, so they are written readable by the owner only.
export function saveNodes(file: string, nodes: readonly RouterNode[]): void {
  const entries = nodes.map(({ name, url, apiKey }) => ({ name, url: url.href, apiKey }))
  writeFileAtomic(file, `${JSON.stringify(entries, null, 2)}\n`, 0o600)
}

export function saveOverrides(file: string, overrides: RouterOverrides): void {
  writeFileAtomic(file, `${JSON.stringify(overrides, null, 2)}\n`, 0o600)
}

function loadOverrides(file: string): RouterOverrides {
  let saved: Record<string, unknown>
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
  const overrides: RouterOverrides = {}
  if (typeof saved?.apiKey === 'string' && saved.apiKey.length >= MIN_KEY_LENGTH) {
    overrides.apiKey = saved.apiKey
  }
  if (typeof saved?.skipExhausted === 'boolean') {
    overrides.skipExhausted = saved.skipExhausted
  }
  for (const field of ['healthIntervalMs', 'busyWaitMs'] as const) {
    const value = saved?.[field]
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
      overrides[field] = value
    }
  }
  return overrides
}

export function loadRouterConfig(env: NodeJS.ProcessEnv = process.env): RouterConfig {
  const stateDir = resolve(env.ROUTER_STATE_DIR?.trim() || '.router-state')
  const overridesFile = join(stateDir, 'settings.json')
  const overrides = loadOverrides(overridesFile)
  const apiKey = overrides.apiKey ?? env.ROUTER_API_KEY?.trim() ?? ''
  if (apiKey.length < MIN_KEY_LENGTH) {
    throw new Error(`ROUTER_API_KEY is required and must be at least ${MIN_KEY_LENGTH} characters`)
  }
  const nodesFile = resolve(env.ROUTER_NODES_FILE?.trim() || 'nodes.json')
  const clientKeys = configuredClientKeys(env, 'ROUTER', apiKey)
  return {
    apiKey,
    clientKeys,
    host: env.ROUTER_HOST?.trim() || '127.0.0.1',
    port: positiveInt('ROUTER_PORT', env.ROUTER_PORT, 8080),
    nodes: loadNodes(nodesFile, clientKeys),
    nodesFile,
    stateDir,
    healthIntervalMs:
      overrides.healthIntervalMs ??
      positiveInt('ROUTER_HEALTH_INTERVAL_MS', env.ROUTER_HEALTH_INTERVAL_MS, 5000),
    busyWaitMs:
      overrides.busyWaitMs ?? positiveInt('ROUTER_BUSY_WAIT_MS', env.ROUTER_BUSY_WAIT_MS, 60_000),
    skipExhausted:
      overrides.skipExhausted ?? !/^(0|false|off|no)$/i.test(env.ROUTER_SKIP_EXHAUSTED?.trim() ?? ''),
    overrides,
    overridesFile
  }
}
