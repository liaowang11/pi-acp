import test from 'node:test'
import assert from 'node:assert/strict'
import { toPromptUsage } from '../../src/acp/usage.js'

test('toPromptUsage: maps cumulative token breakdown', () => {
  const usage = toPromptUsage({
    tokens: { input: 35000, output: 12000, cacheRead: 5000, cacheWrite: 1000, total: 53000 }
  })
  assert.deepEqual(usage, {
    totalTokens: 53000,
    inputTokens: 35000,
    outputTokens: 12000,
    cachedReadTokens: 5000,
    cachedWriteTokens: 1000
  })
})

test('toPromptUsage: defaults missing fields to 0', () => {
  assert.deepEqual(toPromptUsage({ tokens: {} }), {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0
  })
})

test('toPromptUsage: returns undefined when tokens missing', () => {
  assert.equal(toPromptUsage({}), undefined)
})
