import type { AgentSideConnection } from '@agentclientprotocol/sdk'
import type { PiRpcEvent, PiSessionStats } from '../../src/pi-rpc/process.js'

type SessionUpdateMsg = Parameters<AgentSideConnection['sessionUpdate']>[0]

export class FakeAgentSideConnection {
  readonly updates: SessionUpdateMsg[] = []
  readonly permissionRequests: unknown[] = []
  sessionUpdateDelayMs = 0
  nextPermissionResponse: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } = {
    outcome: { outcome: 'selected', optionId: 'allow' }
  }

  async sessionUpdate(msg: SessionUpdateMsg): Promise<void> {
    if (this.sessionUpdateDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.sessionUpdateDelayMs))
    }
    this.updates.push(msg)
  }

  async requestPermission(
    params: unknown
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    this.permissionRequests.push(params)
    return this.nextPermissionResponse
  }
}

export class FakePiRpcProcess {
  private handlers: Array<(ev: PiRpcEvent) => void> = []

  // spies
  readonly prompts: Array<{ message: string; attachments: unknown[]; streamingBehavior?: string }> = []
  readonly extensionUiResponses: unknown[] = []
  readonly steers: Array<{ message: string; images: unknown[] }> = []
  /** When set, `steer()` rejects with this error. */
  steerError: unknown = null
  abortCount = 0
  getSessionStatsCount = 0

  sessionStats: PiSessionStats = {}
  /** When set, `getSessionStats()` rejects with this error. */
  sessionStatsError: unknown = null

  // When set, prompt() delays resolution and emits queued events before resolving.
  // This simulates real pi's stdout ordering where events arrive before the response line.
  private promptEvents: PiRpcEvent[] | null = null

  // Mirrors pi's session.isStreaming, reported by getState(). Real pi sets this true synchronously
  // before emitting the prompt ack of a prompt that starts an agent loop, so a normal-prompt test
  // sets it true to model the window after the ack but before agent_start is emitted; an extension
  // command that runs no agent loop leaves it false.
  streaming = false
  // Mirrors pi's session.isCompacting and session.pendingMessageCount, reported by getState().
  // A command (e.g. /goal) that queues a hidden follow-up turn reports the queued work here even
  // before its agent loop streams, so the adapter must keep the turn open while either is set.
  compacting = false
  pendingMessages = 0

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.handlers.push(handler)
    return () => {
      this.handlers = this.handlers.filter(h => h !== handler)
    }
  }

  emit(ev: PiRpcEvent) {
    for (const h of this.handlers) h(ev)
  }

  /**
   * Queue events to emit before the next prompt() resolves.
   * Simulates real pi's stdout ordering: events arrive on readline before the response line.
   */
  queuePromptEvents(events: PiRpcEvent[]): void {
    this.promptEvents = events
  }

  async prompt(message: string, attachments: unknown[] = [], streamingBehavior?: string): Promise<void> {
    this.prompts.push({ message, attachments, streamingBehavior })
    if (this.promptEvents) {
      const events = this.promptEvents
      this.promptEvents = null
      // Emit queued events synchronously (like readline processing lines before response)
      for (const ev of events) {
        for (const h of this.handlers) h(ev)
      }
    }
  }

  async steer(message: string, images: unknown[] = []): Promise<void> {
    if (this.steerError) throw this.steerError
    this.steers.push({ message, images })
  }

  async clearQueue(): Promise<void> {}

  async abort(): Promise<void> {
    this.abortCount += 1
  }

  async sendExtensionUiResponse(response: unknown): Promise<void> {
    this.extensionUiResponses.push(response)
  }

  async getState(): Promise<any> {
    return { isStreaming: this.streaming, isCompacting: this.compacting, pendingMessageCount: this.pendingMessages }
  }

  async getAvailableModels(): Promise<any> {
    return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    return ['medium', 'high']
  }

  async getMessages(): Promise<any> {
    return { messages: [] }
  }

  async getSessionStats(): Promise<PiSessionStats> {
    this.getSessionStatsCount += 1
    if (this.sessionStatsError) throw this.sessionStatsError
    return this.sessionStats
  }
}

export function asAgentConn(conn: FakeAgentSideConnection): AgentSideConnection {
  // We only implement the method(s) used by PiAcpSession in tests.
  return conn as unknown as AgentSideConnection
}
