import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { clientKeyDigest, clientOwner, configuredClientKeys, loadClientKeys, workspaceForClient } from './client-access.ts'

const admin = 'a'.repeat(32)
const key = 'b'.repeat(32)
const secondKey = 'c'.repeat(32)

function tempDirectory(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'gateway-clients-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function request(headers: IncomingHttpHeaders): IncomingMessage {
  return { headers } as IncomingMessage
}

test('client keys use the same header precedence as the administrator key', (t) => {
  const file = join(tempDirectory(t), 'clients.json')
  writeFileSync(file, JSON.stringify({ amy: key, bob: secondKey }))
  const keys = loadClientKeys(file, admin)
  assert.deepEqual(keys, new Map([[clientKeyDigest(key), 'amy'], [clientKeyDigest(secondKey), 'bob']]))
  assert.equal(clientOwner(request({ authorization: 'bearer ' + key }), keys), 'amy')
  assert.equal(clientOwner(request({ authorization: 'Bearer ' + key, 'x-api-key': secondKey }), keys), 'bob')
  assert.equal(clientOwner(request({ authorization: 'Bearer ' + key, 'x-api-key': 'invalid' }), keys), undefined)
  assert.equal(clientOwner(request({ 'x-api-key': admin }), keys), undefined)
  assert.equal(clientOwner(request({}), keys), undefined)
  writeFileSync(file, JSON.stringify({ amy: secondKey }))
  const rotated = loadClientKeys(file, admin)
  assert.equal(clientOwner(request({ 'x-api-key': key }), rotated), undefined)
  assert.equal(clientOwner(request({ 'x-api-key': secondKey }), rotated), 'amy')
})

test('registry rejects malformed credentials and collisions without disclosing the key', (t) => {
  const file = join(tempDirectory(t), 'clients.json')
  assert.equal(loadClientKeys(undefined, admin).size, 0)
  for (const invalid of [
    {}, [], null, { amy: key, bob: key }, { amy: admin }, { '../amy': key },
    { '': key }, { ['a'.repeat(65)]: key }, { amy: 'short' }, { amy: key + '\n' },
    { amy: '密'.repeat(32) }, { amy: 1234 }
  ]) {
    writeFileSync(file, JSON.stringify(invalid))
    assert.throws(() => loadClientKeys(file, admin))
  }
  writeFileSync(file, key)
  assert.throws(() => loadClientKeys(file, admin), { message: 'the client keys file contains invalid JSON' })
})

test('registry is required by default for both roles and personal mode is explicit', (t) => {
  const root = tempDirectory(t)
  const previousCwd = process.cwd()
  process.chdir(root)
  try {
    for (const prefix of ['GATEWAY', 'ROUTER'] as const) {
      const file = join(root, 'clients.json')
      assert.throws(() => configuredClientKeys({}, prefix, admin), /missing client keys file/)
      assert.deepEqual(configuredClientKeys({ [prefix + '_SINGLE_USER']: 'true' }, prefix, admin), new Map())
      writeFileSync(file, JSON.stringify({ amy: key }))
      assert.equal(configuredClientKeys({}, prefix, admin).get(clientKeyDigest(key)), 'amy')
      assert.throws(() => configuredClientKeys({
        [prefix + '_SINGLE_USER']: 'true',
        [prefix + '_CLIENT_KEYS_FILE']: file
      }, prefix, admin), /cannot be combined/)
      rmSync(file)
    }
  } finally {
    process.chdir(previousCwd)
  }
})

test('an owner keeps a private directory separate from other identities and namespaces', (t) => {
  const root = tempDirectory(t)
  const amy = workspaceForClient(root, 'client:amy')
  assert.equal(dirname(amy), realpathSync(root))
  assert.match(basename(amy), /^[a-f0-9]{64}$/)
  assert.equal(workspaceForClient(root, 'client:amy'), amy)
  assert.notEqual(workspaceForClient(root, 'router:amy'), amy)
  assert.notEqual(workspaceForClient(root, 'client:bob'), amy)
  if (process.getuid) {
    assert.equal(lstatSync(amy).mode & 0o777, 0o700)
    chmodSync(amy, 0o755)
    assert.throws(() => workspaceForClient(root, 'client:amy'), /private/)
  }
})

test('workspace selection refuses links and files at the configured root or owner directory', (t) => {
  const base = tempDirectory(t)
  const root = join(base, 'root')
  const linkedRoot = join(base, 'link')
  mkdirSync(root)
  symlinkSync(root, linkedRoot, 'junction')
  assert.throws(() => workspaceForClient(linkedRoot, 'client:amy'))
  const destination = join(root, clientKeyDigest('client:amy'))
  symlinkSync(base, destination, 'junction')
  assert.throws(() => workspaceForClient(root, 'client:amy'))
  writeFileSync(join(root, clientKeyDigest('client:bob')), '')
  assert.throws(() => workspaceForClient(root, 'client:bob'))
})
