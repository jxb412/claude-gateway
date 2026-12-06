import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { clientKeyDigest, validClientId } from './client-access.ts'
import { loadGatewayConfig } from './gateway-config.ts'

function main(): void {
  const [action, ...ids] = process.argv.slice(2)
  const file = resolve(process.env.GATEWAY_CLIENT_KEYS_FILE?.trim() || 'clients.json')
  if (action === 'init') {
    if (!ids.length || ids.some((id) => !validClientId(id)) || new Set(ids).size !== ids.length) {
      throw new Error('Usage: npm run init:clients -- <unique-client-id> [...]. Use 1–64 letters, digits, dots, underscores or hyphens, starting with a letter or digit.')
    }
    const clients = Object.fromEntries(ids.map((id) => [id, randomBytes(32).toString('hex')]))
    writeFileSync(file, JSON.stringify(clients, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log(`Created ${ids.length} client keys in ${file}. View one with npm run connection -- <client-id>.`)
    return
  }
  if (action !== 'show' || ids.length !== 1 || !validClientId(ids[0])) {
    throw new Error('Usage: npm run connection -- <client-id>')
  }
  const config = loadGatewayConfig()
  if (!config.clientKeys.size) throw new Error('Single-user mode uses GATEWAY_API_KEY from the local configuration.')
  const [id] = ids
  let key: unknown
  try {
    key = JSON.parse(readFileSync(file, 'utf8'))?.[id]
  } catch {
    throw new Error('Cannot read the configured client keys file')
  }
  if (typeof key !== 'string' || config.clientKeys.get(clientKeyDigest(key)) !== id) {
    throw new Error('No matching client key in the configured registry')
  }
  console.log(`Client: ${id}`)
  console.log(`Public base URL: ${config.publicUrl ?? '(set GATEWAY_PUBLIC_URL in .env)'}`)
  if (config.publicUrl) console.log(`Messages endpoint: ${config.publicUrl}/v1/messages`)
  console.log(`API key: ${key}`)
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Cannot read client configuration')
  process.exitCode = 1
}
