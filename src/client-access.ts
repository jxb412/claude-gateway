import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { join, resolve } from 'node:path'
import { presentedKey } from './anthropic-http.ts'

export function validClientId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)
}

export function clientKeyDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** The JSON file maps stable client IDs to credentials. Only digests are needed after startup. */
export function loadClientKeys(file: string | undefined, adminKey: string): Map<string, string> {
  const keys = new Map<string, string>()
  if (file === undefined) {
    return keys
  }
  const text = readFileSync(file, 'utf8')
  let entries: unknown
  try {
    entries = JSON.parse(text)
  } catch {
    // JSON parser messages can include an excerpt from the credentials file.
    throw new Error('the client keys file contains invalid JSON')
  }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Object.keys(entries).length) {
    throw new Error('the client keys file must contain a non-empty object mapping client IDs to keys')
  }
  const adminDigest = clientKeyDigest(adminKey)
  for (const [id, value] of Object.entries(entries)) {
    if (!validClientId(id)) {
      throw new Error('invalid client ID in the client keys file')
    }
    if (typeof value !== 'string' || value.length < 24 || /[^\x21-\x7e]/.test(value)) {
      throw new Error(`client ${id} needs a key with at least 24 visible ASCII characters`)
    }
    const digest = clientKeyDigest(value)
    if (digest === adminDigest || keys.has(digest)) {
      throw new Error('client and administrator keys must all be distinct')
    }
    keys.set(digest, id)
  }
  return keys
}

export function configuredClientKeys(
  env: NodeJS.ProcessEnv,
  prefix: 'GATEWAY' | 'ROUTER',
  adminKey: string
): Map<string, string> {
  const fileValue = env[`${prefix}_CLIENT_KEYS_FILE`]?.trim()
  const singleUser = env[`${prefix}_SINGLE_USER`]?.trim().toLowerCase() === 'true'
  if (fileValue && singleUser) {
    throw new Error(`${prefix}_SINGLE_USER cannot be combined with ${prefix}_CLIENT_KEYS_FILE`)
  }
  if (!fileValue && singleUser) {
    return new Map()
  }
  const file = fileValue || resolve('clients.json')
  try {
    return loadClientKeys(file, adminKey)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`missing client keys file ${file}; configure ${prefix}_CLIENT_KEYS_FILE or set ${prefix}_SINGLE_USER=true for personal use`)
    }
    throw error
  }
}

export function clientOwner(req: IncomingMessage, keys: ReadonlyMap<string, string>): string | undefined {
  const key = presentedKey(req)
  return key === undefined ? undefined : keys.get(clientKeyDigest(key))
}

/** The configured root is managed by the gateway operator. Each owner gets a separate child. */
export function workspaceForClient(root: string, owner: string): string {
  const base = resolve(root)
  if (!lstatSync(base).isDirectory()) {
    throw new Error('the client workspace root must be a directory and cannot be a symbolic link')
  }
  const directory = join(realpathSync(base), clientKeyDigest(owner))
  try {
    mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
  }
  const stat = lstatSync(directory)
  if (!stat.isDirectory()) {
    throw new Error('the client workspace must be a directory and cannot be a symbolic link')
  }
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
    throw new Error('the client workspace must be private to the gateway account')
  }
  return directory
}
