import type { Usage } from '@agentclientprotocol/sdk'
import type { PiSessionStats } from '../pi-rpc/process.js'

export function toPromptUsage(stats: PiSessionStats): Usage | undefined {
  const t = stats.tokens
  if (!t) return undefined
  return {
    totalTokens: t.total ?? 0,
    inputTokens: t.input ?? 0,
    outputTokens: t.output ?? 0,
    cachedReadTokens: t.cacheRead ?? 0,
    cachedWriteTokens: t.cacheWrite ?? 0
  }
}
