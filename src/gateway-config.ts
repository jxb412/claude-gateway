import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { writeFileAtomic } from './atomic-file.ts'
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk'

export type GatewayConfig = {
  apiKey: string
  host: string
  port: number
  cwd: string
  allowedTools: string[]
  forcedModel: string | null
  maxConcurrency: number
  timeoutMs: number
  maxTurns: number
  settingSources: SettingSource[]
  /** Where the conversation index is kept across restarts. */
  stateDir: string
  /** Holds what was changed while running, which wins over the environment at the next start. */
  settingsFile: string
}

export const MAX_CONCURRENCY_CEILING = 64

function savedMaxConcurrency(file: string): number | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))?.maxConcurrency
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

export function saveMaxConcurrency(file: string, maxConcurrency: number): void {
  writeFileAtomic(file, `${JSON.stringify({ maxConcurrency }, null, 2)}\n`)
}

const SETTING_SOURCES: readonly SettingSource[] = ['user', 'project', 'local']

export function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`)
  }
  return parsed
}

export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const apiKey = env.GATEWAY_API_KEY?.trim() ?? ''
  // The gateway is reachable from the internet, so it never starts open.
  if (apiKey.length < 24) {
    throw new Error('GATEWAY_API_KEY is required and must be at least 24 characters')
  }
  const cwd = resolve(env.GATEWAY_CWD?.trim() || process.cwd())
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`GATEWAY_CWD is not a directory: ${cwd}`)
  }
  const settingSources = list(env.GATEWAY_SETTING_SOURCES)
  for (const source of settingSources) {
    if (!SETTING_SOURCES.includes(source as SettingSource)) {
      throw new Error(`GATEWAY_SETTING_SOURCES has an unknown source: ${source}`)
    }
  }
  const allowedTools =
    env.GATEWAY_ALLOWED_TOOLS === undefined
      ? ['Read', 'Glob', 'Grep']
      : list(env.GATEWAY_ALLOWED_TOOLS)
  const stateDir = resolve(env.GATEWAY_STATE_DIR?.trim() || '.gateway-state')
  const settingsFile = join(stateDir, 'settings.json')
  return {
    apiKey,
    host: env.GATEWAY_HOST?.trim() || '127.0.0.1',
    port: positiveInt('GATEWAY_PORT', env.GATEWAY_PORT, 8787),
    cwd,
    allowedTools,
    forcedModel: env.GATEWAY_MODEL?.trim() || null,
    maxConcurrency:
      savedMaxConcurrency(settingsFile) ??
      positiveInt('GATEWAY_MAX_CONCURRENCY', env.GATEWAY_MAX_CONCURRENCY, 2),
    timeoutMs: positiveInt('GATEWAY_TIMEOUT_MS', env.GATEWAY_TIMEOUT_MS, 600_000),
    maxTurns: positiveInt('GATEWAY_MAX_TURNS', env.GATEWAY_MAX_TURNS, 30),
    settingSources: settingSources as SettingSource[],
    stateDir,
    settingsFile
  }
}
