import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { clientKeyDigest } from './client-access.ts'
import { openMacProfile } from './mac-profile.ts'

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'gateway-mac-profile-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('client credentials persist across startup and duplicate enrollment without exposing operator credentials', (t) => {
  const directory = temporaryDirectory(t)
  const file = join(directory, 'clients.json')
  const upstream = randomUUID()
  const original = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = upstream
  t.after(() => {
    if (original === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = original
  })
  const first = openMacProfile(directory)
  const primary = first.clientKey(first.primary)
  const alice = first.clientKey('alice', true)
  assert.match(primary, /^[0-9a-f]{64}$/)
  assert.match(alice, /^[0-9a-f]{64}$/)
  assert.notEqual(primary, alice)
  assert.equal(first.config.clientKeys.get(clientKeyDigest(alice)), 'alice')
  const registry = readFileSync(file, 'utf8')
  assert.equal(first.clientKey('alice', true), alice)
  const reopened = openMacProfile(directory)
  assert.equal(reopened.clientKey('alice'), alice)
  assert.equal(reopened.clientKey(reopened.primary), primary)
  assert.equal(readFileSync(file, 'utf8'), registry)
  assert.deepEqual(JSON.parse(registry), { [first.primary]: primary, alice })
  for (const secret of [upstream, first.config.apiKey, reopened.config.apiKey]) {
    assert.ok(!registry.includes(secret))
  }
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
})

test('invalid client IDs and read-only lookups of unknown clients leave the registry untouched', (t) => {
  const directory = temporaryDirectory(t)
  const profile = openMacProfile(directory)
  const file = join(directory, 'clients.json')
  const original = readFileSync(file, 'utf8')
  for (const invalid of ['', '../alice', '.alice', 'alice bob', 'A'.repeat(65), 'alice/bob']) {
    assert.throws(() => profile.clientKey(invalid, true))
  }
  assert.throws(() => profile.clientKey('unknown'))
  assert.equal(readFileSync(file, 'utf8'), original)
})

test('two first-launch processes agree on the automatically generated client', async (t) => {
  const directory = temporaryDirectory(t)
  const src = new URL('./mac-profile.ts', import.meta.url).href
  // Return only a digest to the harness; the child process's output contains no usable key.
  const script = [
    'import { createHash } from "node:crypto"',
    'const { openMacProfile } = await import(process.argv[1])',
    'const profile = openMacProfile(process.argv[2])',
    'console.log(createHash("sha256").update(profile.clientKey(profile.primary)).digest("hex"))'
  ].join('\n')
  const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, src, directory],
    { env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 10_000 })
  const [first, second] = await Promise.all([run(), run()])
  assert.match(first.stdout.trim(), /^[\da-f]{64}$/)
  assert.equal(first.stdout, second.stdout)
  assert.equal(readdirSync(directory).filter(name => name.startsWith('clients.json.')).length, 0)
})
