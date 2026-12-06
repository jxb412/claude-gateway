import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { pathOutside } from './workspace-boundary.ts'

const base = mkdtempSync(join(tmpdir(), 'boundary-'))
after(() => rmSync(base, { recursive: true, force: true }))
const cwd = join(base, 'work')
mkdirSync(join(cwd, 'sub'), { recursive: true })
writeFileSync(join(cwd, 'sub', 'in.txt'), 'in')
writeFileSync(join(base, 'secret.txt'), 'out')
symlinkSync(join(base, 'secret.txt'), join(cwd, 'link.txt'))
symlinkSync(base, join(cwd, 'up'))

test('tool calls that stay inside the working directory pass', () => {
  for (const [tool, input] of [
    ['Read', { file_path: 'sub/in.txt' }],
    ['Read', { file_path: join(cwd, 'sub', 'in.txt') }],
    ['Write', { file_path: 'sub/new/deep/file.txt' }],
    ['Glob', { pattern: '**/*.txt' }],
    ['Glob', { pattern: join(cwd, 'sub') + '/*.txt', path: cwd }],
    ['Grep', { pattern: '../etc/passwd|^/root', path: 'sub', glob: '*.{ts,txt}' }],
    ['Bash', { command: 'ls' }]
  ] as const) {
    assert.equal(pathOutside(cwd, tool, input), null, `${tool} ${JSON.stringify(input)}`)
  }
})

test('every way out of the working directory is refused', () => {
  for (const [tool, input] of [
    ['Read', { file_path: '/etc/hosts' }],
    ['Read', { file_path: '../secret.txt' }],
    ['Read', { file_path: 'sub/../../secret.txt' }],
    ['Read', { file_path: '~/.ssh/id_rsa' }],
    ['Read', { file_path: 'link.txt' }],
    ['Read', { file_path: 'up/secret.txt' }],
    ['Write', { file_path: 'up/new.txt' }],
    ['Edit', { file_path: join(base, 'secret.txt') }],
    ['NotebookEdit', { notebook_path: '/tmp/a.ipynb' }],
    ['Glob', { pattern: '*', path: base }],
    ['Glob', { pattern: '/etc/*' }],
    ['Glob', { pattern: '../*.txt' }],
    ['Glob', { pattern: '~/**' }],
    ['Grep', { pattern: 'x', path: '/etc' }],
    ['Grep', { pattern: 'x', glob: '../**' }]
  ] as const) {
    assert.notEqual(pathOutside(cwd, tool, input), null, `${tool} ${JSON.stringify(input)}`)
  }
})

test('unresolvable roots, existing entries and glob directories are refused', () => {
  const missing = join(base, 'missing')
  symlinkSync(missing, join(cwd, 'broken'))
  assert.notEqual(pathOutside(missing, 'Read', { file_path: 'a.txt' }), null)
  assert.notEqual(pathOutside(cwd, 'Read', { file_path: 'broken' }), null)
  assert.notEqual(pathOutside(cwd, 'Write', { file_path: 'sub/in.txt/child' }), null)
  assert.notEqual(pathOutside(cwd, 'Glob', { pattern: 'up/*.txt' }), null)
  assert.equal(pathOutside(cwd, 'Grep', { path: 'sub', glob: 'in*.txt' }), null)
})
