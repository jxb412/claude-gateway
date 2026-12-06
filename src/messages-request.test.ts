import assert from 'node:assert/strict'
import test from 'node:test'
import { answeredKey, historyKey, parseMessagesRequest } from './messages-request.ts'

const user = (content: unknown) => ({ role: 'user', content })
const assistant = (content: unknown) => ({ role: 'assistant', content })
const text = (value: string) => ({ type: 'text', text: value })

test('a completed turn can be continued with either SDK representation of text', () => {
  const first = parseMessagesRequest({ system: 'style', messages: [user('question')] })
  assert.equal(historyKey(first, 'owner'), null)
  const saved = answeredKey(first, 'owner', 'line 1\nline 2')
  assert.match(saved, /^v2:[0-9a-f]{64}$/)
  for (const reply of ['line 1\nline 2', [text('line 1\nline 2')]]) {
    const messages = [user([text('question')]), assistant(reply), user('next')]
    const second = parseMessagesRequest({ system: [text('style')], messages })
    assert.equal(historyKey(second, 'owner'), saved)
    const third = parseMessagesRequest({
      system: 'style', messages: [...messages, assistant('again'), user('last')]
    })
    assert.equal(historyKey(third, 'owner'), answeredKey(second, 'owner', 'again'))
  }
})

test('the owner, exact text, system prompt and reply each affect the key', () => {
  const key = (owner: string, prompt: string, system: string, reply: string) =>
    answeredKey(parseMessagesRequest({ system, messages: [user(prompt)] }), owner, reply)
  const saved = key('a', 'one two', 'style', 'yes')
  assert.notEqual(saved, key('b', 'one two', 'style', 'yes'))
  assert.notEqual(saved, key('a', 'onetwo', 'style', 'yes'))
  assert.notEqual(saved, key('a', 'one two', 'style ', 'yes'))
  assert.notEqual(saved, key('a', 'one two', 'style', 'ye s'))
})

test('all current and historical attachment contents and block ordering affect continuation', () => {
  const image = { type: 'image', source: { type: 'base64', data: 'one' } }
  const reserialized = { source: { data: 'one', type: 'base64' }, type: 'image' }
  const otherImage = { ...image, source: { ...image.source, data: 'two' } }
  const document = { type: 'document', source: { type: 'text', data: 'other' } }
  const prompt = text('read this')
  const saved = answeredKey(parseMessagesRequest({
    messages: [user([image, prompt, document])]
  }), 'same', 'ok')
  const continued = (content: unknown[]) => historyKey(parseMessagesRequest({
    messages: [user(content), assistant('ok'), user('what did it say?')]
  }), 'same')
  assert.equal(saved, continued([reserialized, prompt, document]))
  assert.notEqual(saved, continued([otherImage, prompt, document]))
  assert.notEqual(saved, continued([image, prompt, { ...document, title: 'other' }]))
  assert.notEqual(saved, continued([prompt, image, document]))
  assert.notEqual(saved, continued([prompt]))
})

test('deeply nested JSON document metadata does not exhaust the call stack', () => {
  let metadata: unknown = 'value'
  for (let i = 0; i < 12_000; i++) metadata = { inner: metadata }
  const turn = user([{ type: 'document', metadata }])
  const first = parseMessagesRequest({ messages: [turn] })
  const next = parseMessagesRequest({ messages: [turn, assistant('ok'), user('next')] })
  assert.equal(answeredKey(first, 'owner', 'ok'), historyKey(next, 'owner'))
})
