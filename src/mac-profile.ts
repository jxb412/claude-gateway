import { randomBytes, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-file.ts'
import { loadClientKeys, validClientId } from './client-access.ts'
import { loadGatewayConfig } from './gateway-config.ts'

/** One profile per macOS account, outside the signed application and all client workspaces. */
export function openMacProfile(directory: string) {
  const file = join(directory, 'clients.json')
  const workspace = join(directory, 'workspaces')
  const primary = 'client-1'
  mkdirSync(workspace, { recursive: true, mode: 0o700 })
  // Publish a fully written registry exactly once, including on simultaneous first launches.
  const pending = file + '.' + randomUUID()
  writeFileSync(pending, JSON.stringify({ [primary]: randomBytes(32).toString('hex') }) + '\n',
    { flag: 'wx', mode: 0o600 })
  try {
    linkSync(pending, file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    unlinkSync(pending)
  }
  const config = loadGatewayConfig({
    GATEWAY_API_KEY: randomBytes(32).toString('hex'),
    GATEWAY_CLIENT_KEYS_FILE: file,
    GATEWAY_CWD: workspace,
    GATEWAY_STATE_DIR: join(directory, 'state'),
    GATEWAY_ALLOWED_TOOLS: ''
  })
  function clientKey(id: string, create = false): string {
    if (!validClientId(id)) throw new Error('客户端 ID 需以字母或数字开头，最长 64 位，可含点、下划线和短横线。')
    // Only the launcher that owns the listening socket accepts provisioning commands.
    const clients: Record<string, string> = JSON.parse(readFileSync(file, 'utf8'))
    if (!Object.hasOwn(clients, id)) {
      if (!create) throw new Error('该客户端尚未建立。')
      Object.defineProperty(clients, id, { value: randomBytes(32).toString('hex'), enumerable: true })
      writeFileAtomic(file, JSON.stringify(clients, null, 2) + '\n', 0o600)
    }
    config.clientKeys = loadClientKeys(file, config.apiKey)
    return clients[id]!
  }
  return { primary, config, clientKey }
}
