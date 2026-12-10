import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function createSession(
  conn: FakeAgentSideConnection,
  proc: FakePiRpcProcess,
  options: { autoTitle?: boolean } = { autoTitle: true }
): PiAcpSession {
  return new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    autoTitle: options.autoTitle
  })
}

async function settlePrompt(proc: FakePiRpcProcess, prompt: Promise<string>): Promise<string> {
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })
  return prompt
}

// The prompt-derived title is only a provisional client title. It is never persisted with
// setSessionName, so a pi extension that titles unnamed sessions (e.g. pi-auto-session-titles)
// still sees an unnamed session and its title replaces the provisional one.
test('PiAcpSession: publishes a provisional title when the first prompt starts, without persisting it', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  const assignedNames: string[] = []
  proc.getState = async () => ({})
  proc.setSessionName = async (name: string) => {
    assignedNames.push(name)
  }
  const session = createSession(conn, proc)

  session.setStartupInfo('Welcome to pi')
  session.sendStartupInfoIfPending()
  const prompt = session.prompt('hello', [], 'Fix thread titles')
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(assignedNames, [])
  const titleUpdates = conn.updates.filter(update => (update.update as any).title !== undefined)
  assert.equal(titleUpdates.length, 1)
  assert.equal((titleUpdates[0]!.update as any).title, 'Fix thread titles')
  assert.equal(typeof (titleUpdates[0]!.update as any).updatedAt, 'string')

  assert.equal(await settlePrompt(proc, prompt), 'end_turn')
  await settlePrompt(proc, session.prompt('second prompt', [], 'Second title'))
  assert.deepEqual(assignedNames, [])
  const allTitles = conn.updates.flatMap(({ update }) => ('title' in update ? [update.title] : []))
  assert.deepEqual(allTitles, ['Fix thread titles'])
})

for (const stopReason of ['stop', 'length']) {
  test(`PiAcpSession: ${stopReason} completion does not wait for the initial title`, async () => {
    const conn = new FakeAgentSideConnection()
    let release!: () => void
    const blocked = new Promise<void>(resolve => {
      release = resolve
    })
    const proc = Object.assign(new FakePiRpcProcess(), {
      async setSessionName() {
        await blocked
      }
    })
    const session = createSession(conn, proc)
    let completed = false
    const prompt = session.prompt('hello', [], 'Initial title').finally(() => {
      completed = true
    })
    proc.emit({ type: 'message_end', message: { role: 'assistant', stopReason } })
    proc.emit({ type: 'agent_settled' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(completed, true)
    assert.equal(await prompt, stopReason === 'length' ? 'max_tokens' : 'end_turn')
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(conn.updates.some(({ update }) => 'title' in update && update.title === 'Initial title'))
  })
}

test('PiAcpSession: preserves an existing session name', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  let setNameCalls = 0
  proc.getState = async () => ({ sessionName: 'Manual title' })
  proc.setSessionName = async () => {
    setNameCalls += 1
  }
  const session = createSession(conn, proc)

  const reason = await settlePrompt(proc, session.prompt('hello', [], 'Automatic title'))

  assert.equal(reason, 'end_turn')
  assert.equal(setNameCalls, 0)
  const titleUpdates = conn.updates.filter(update => (update.update as any).title !== undefined)
  assert.equal((titleUpdates.at(-1)!.update as any).title, 'Manual title')
})

test('PiAcpSession: does not overwrite a manual name assigned during the first prompt', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  const assignedNames: string[] = []
  proc.getState = async () => ({})
  proc.setSessionName = async (name: string) => {
    assignedNames.push(name)
  }
  const session = createSession(conn, proc)

  const prompt = session.prompt('hello', [], 'Automatic title')
  await session.setSessionName('Manual title')
  const reason = await settlePrompt(proc, prompt)

  assert.equal(reason, 'end_turn')
  assert.deepEqual(assignedNames, ['Manual title'])
  const titleUpdates = conn.updates.filter(update => (update.update as any).title !== undefined)
  assert.equal((titleUpdates.at(-1)!.update as any).title, 'Manual title')
})

test('PiAcpSession: auto-title failures do not fail the prompt', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  proc.getState = async () => {
    throw new Error('get_state failed')
  }
  const session = createSession(conn, proc)

  const reason = await settlePrompt(proc, session.prompt('hello', [], 'Automatic title'))

  assert.equal(reason, 'end_turn')
  const titleUpdates = conn.updates.filter(update => (update.update as any).title !== undefined)
  assert.equal(titleUpdates.length, 0)
})

test("PiAcpSession: an extension's title replaces the provisional prompt title", async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  const assignedNames: string[] = []
  proc.getState = async () => ({})
  proc.setSessionName = async (name: string) => {
    assignedNames.push(name)
  }
  const session = createSession(conn, proc)

  const prompt = session.prompt('hello', [], 'Automatic title')
  await new Promise(resolve => setImmediate(resolve))
  proc.emit({ type: 'session_info_changed', name: 'Generated title' })
  assert.equal(await settlePrompt(proc, prompt), 'end_turn')

  assert.deepEqual(assignedNames, [])
  const titles = conn.updates.flatMap(({ update }) => ('title' in update ? [update.title] : []))
  assert.deepEqual(titles, ['Automatic title', 'Generated title'])
})

test('PiAcpSession: forwards Pi session name changes to ACP', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  createSession(conn, proc, { autoTitle: false })

  proc.emit({ type: 'session_info_changed', name: 'Extension title' })
  await new Promise(resolve => setTimeout(resolve, 0))

  const titleUpdate = conn.updates.find(update => (update.update as any).title !== undefined)
  assert.equal((titleUpdate!.update as any).title, 'Extension title')
})

test('PiAcpSession: ignores duplicate and malformed names but forwards a cleared name', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  createSession(conn, proc, { autoTitle: false })

  proc.emit({ type: 'session_info_changed', name: 'Manual title' })
  proc.emit({ type: 'session_info_changed', name: 'Manual title' })
  proc.emit({ type: 'session_info_changed', name: 123 })
  proc.emit({ type: 'session_info_changed', name: { text: 'invalid' } })
  proc.emit({ type: 'session_info_changed', name: 'Manual title' })
  proc.emit({ type: 'session_info_changed' })
  proc.emit({ type: 'session_info_changed' })
  await new Promise(resolve => setImmediate(resolve))

  const titles = conn.updates.flatMap(({ update }) => ('title' in update ? [update.title] : []))
  assert.deepEqual(titles, ['Manual title', null])
})
