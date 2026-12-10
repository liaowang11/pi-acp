import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync, existsSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { join, resolve, isAbsolute, relative } from 'node:path'

import { getPiAcpSessionIndexPath } from './paths.js'
import { loadSessionIndex, saveSessionIndex } from './session-index.js'
import type { SessionIndex, SessionIndexEntry } from './session-index.js'
import { promptToSessionTitle } from './translate/prompt.js'
import { expandHome, getAgentDir } from './pi-settings.js'

export type PiSessionListItem = {
  sessionId: string
  cwd: string
  title: string | null
  updatedAt: string | null
  sessionFile: string
}

const DEFAULT_TAIL_BYTES = 256 * 1024
const DEFAULT_HEAD_BYTES = 64 * 1024
// First user messages are usually a few hundred bytes, but skill injections can make
// them a single multi-hundred-KB line. Cap the fallback read instead of pulling whole
// sessions into memory.
const FALLBACK_MAX_BYTES = 512 * 1024
const FALLBACK_MAX_LINES = 2000

function readSessionDirFromSettings(agentDir: string): string | null {
  const settingsPath = join(agentDir, 'settings.json')
  try {
    if (!existsSync(settingsPath)) return null
    const raw = readFileSync(settingsPath, 'utf8')
    const data = JSON.parse(raw) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null

    const sessionDir = (data as Record<string, unknown>).sessionDir
    if (typeof sessionDir !== 'string' || !sessionDir.trim()) return null

    const dir = expandHome(sessionDir)
    return isAbsolute(dir) ? dir : resolve(agentDir, dir)
  } catch {
    return null
  }
}

export function getPiSessionsDir(): string {
  const agentDir = getAgentDir()
  return readSessionDirFromSettings(agentDir) ?? join(agentDir, 'sessions')
}

function walkJsonlFiles(dir: string, out: string[]) {
  let entries: import('node:fs').Dirent[]
  try {
    // Force string names.
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }) as unknown as import('node:fs').Dirent[]
  } catch {
    return
  }

  for (const e of entries) {
    const name = typeof (e as any).name === 'string' ? (e as any).name : String((e as any).name)
    const p = join(dir, name)
    if (e.isDirectory()) walkJsonlFiles(p, out)
    else if (e.isFile() && name.endsWith('.jsonl')) out.push(p)
  }
}

// readSync may return fewer bytes than requested; fill the buffer so that a short read
// cannot silently truncate a header line or a tail window.
function readFully(fd: number, buf: Buffer, position: number): number {
  let total = 0
  while (total < buf.length) {
    const n = readSync(fd, buf, total, buf.length - total, position + total)
    if (n <= 0) break
    total += n
  }
  return total
}

function readHead(path: string, maxBytes: number): { text: string; truncated: boolean } | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(maxBytes)
    const n = readFully(fd, buf, 0)
    if (n <= 0) return null
    return { text: buf.subarray(0, n).toString('utf-8'), truncated: n === maxBytes }
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function readFirstLine(path: string): string | null {
  // Avoid reading the whole file.
  const head = readHead(path, DEFAULT_HEAD_BYTES)
  if (head === null) return null
  const idx = head.text.indexOf('\n')
  return (idx === -1 ? head.text : head.text.slice(0, idx)).trim()
}

function readTail(path: string, size: number, tailBytes = DEFAULT_TAIL_BYTES): string {
  const start = Math.max(0, size - tailBytes)
  const len = size - start

  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(len)
    const n = readFully(fd, buf, start)
    return buf.subarray(0, n).toString('utf-8')
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function parseSessionHeader(firstLine: string): { sessionId: string; cwd: string } | null {
  try {
    const obj = JSON.parse(firstLine) as any
    if (obj?.type !== 'session') return null
    const sessionId = typeof obj?.id === 'string' ? obj.id : null
    const cwd = typeof obj?.cwd === 'string' ? obj.cwd : null
    if (!sessionId || !cwd) return null
    return { sessionId, cwd }
  } catch {
    return null
  }
}

function pickTitleFromTail(tail: string): string | null {
  // Try to find the *latest* session_info entry (stores the user-provided name).
  // We scan backwards line-by-line.
  const lines = tail.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      if (obj?.type === 'session_info' && typeof obj?.name === 'string') {
        return obj.name.trim()
      }
    } catch {
      // ignore
    }
  }
  return null
}

function scanSessionInfoNameFromFile(path: string): string | null {
  // Fallback when the session_info entry is older than our tail window.
  // Scan the whole file line-by-line and remember the last session_info.name.
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(256 * 1024)
    let leftover = ''
    let offset = 0
    let lastName: string | null = null

    while (true) {
      const n = readSync(fd, buf, 0, buf.length, offset)
      if (n <= 0) break
      offset += n

      const chunk = leftover + buf.subarray(0, n).toString('utf8')
      const lines = chunk.split(/\r?\n/)
      leftover = lines.pop() ?? ''

      for (const line0 of lines) {
        const line = line0.trim()
        if (!line) continue
        try {
          const obj = JSON.parse(line) as any
          if (obj?.type === 'session_info' && typeof obj?.name === 'string') {
            lastName = obj.name.trim()
          }
        } catch {
          // ignore
        }
      }
    }

    // Best-effort: parse leftover if it was a full line without trailing newline.
    const tailLine = leftover.trim()
    if (tailLine) {
      try {
        const obj = JSON.parse(tailLine) as any
        if (obj?.type === 'session_info' && typeof obj?.name === 'string') {
          lastName = obj.name.trim()
        }
      } catch {
        // ignore
      }
    }

    return lastName
  } catch {
    return null
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function pickUpdatedAtFromTail(tail: string): string | null {
  // pi's `/resume` effectively orders sessions by last *message* activity.
  // We scan backwards and pick the timestamp of the most recent entry with type === "message".
  const lines = tail.split(/\r?\n/)

  // 1) Prefer the most recent message entry.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      if (obj?.type !== 'message') continue
      const ts = typeof obj?.timestamp === 'string' ? obj.timestamp : null
      if (!ts) continue
      const d = new Date(ts)
      if (Number.isFinite(d.getTime())) return d.toISOString()
    } catch {
      // ignore
    }
  }

  // 2) Fallback: any valid timestamp (covers sessions that somehow have no messages).
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      const ts = typeof obj?.timestamp === 'string' ? obj.timestamp : null
      if (!ts) continue
      const d = new Date(ts)
      if (Number.isFinite(d.getTime())) return d.toISOString()
    } catch {
      // ignore
    }
  }

  return null
}

function pickFirstUserMessageTitle(text: string): string | null {
  const lines = text.split(/\r?\n/)
  const limit = Math.min(lines.length, FALLBACK_MAX_LINES)

  for (let i = 0; i < limit; i++) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      if (obj?.type === 'message' && obj?.message?.role === 'user') {
        const content = obj?.message?.content
        if (typeof content === 'string') {
          const title = promptToSessionTitle([{ type: 'text', text: content }])
          if (title) return title
        }
        if (Array.isArray(content)) {
          const title = promptToSessionTitle(
            content.filter(
              (block: unknown): block is { type: 'text'; text: string } =>
                typeof block === 'object' &&
                block !== null &&
                'type' in block &&
                block.type === 'text' &&
                'text' in block &&
                typeof block.text === 'string'
            )
          )
          if (title) return title
        }
      }
    } catch {
      // ignore
    }
  }

  return null
}

function pickFallbackTitleFromHead(path: string): string | null {
  // Fallback to the first user message inside a bounded head window.
  const head = readHead(path, DEFAULT_HEAD_BYTES)
  if (head === null) return null

  const title = pickFirstUserMessageTitle(head.text)
  if (title || !head.truncated) return title

  // Retry once with a bigger window: the first user message may be one huge line that
  // reaches past the head window (the largest seen in practice is ~300KB).
  const wider = readHead(path, FALLBACK_MAX_BYTES)
  return wider ? pickFirstUserMessageTitle(wider.text) : null
}

/**
 * The session's display title: the latest session_info name (an empty name counts as a
 * cleared name), else the first user message.
 *
 * `tail` and `size` let a caller that already read the tail window and stat'ed the file
 * reuse them.
 */
export function readPiSessionTitle(path: string, tail?: string, size?: number): string | null {
  try {
    const fileSize = size ?? statSync(path).size
    let name = pickTitleFromTail(tail ?? readTail(path, fileSize))
    // If the session was named early and grew large, the name may fall outside of the tail
    // window. When the tail window already covered the whole file, a full scan cannot find
    // anything new.
    if (name === null && fileSize > DEFAULT_TAIL_BYTES) name = scanSessionInfoNameFromFile(path)
    return name || pickFallbackTitleFromHead(path)
  } catch {
    return null
  }
}

type CachedSessionListItem = {
  ino: number
  mtimeMs: number
  ctimeMs: number
  size: number
  item: PiSessionListItem | null
}

let listCache = new Map<string, CachedSessionListItem>()

function isUnchanged(cached: CachedSessionListItem, st: Stats): boolean {
  return (
    cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size
  )
}

/** `undefined` when the header could not be read; `complete: false` when the tail or title could not. */
function readSessionListItem(
  file: string,
  st: Stats,
  previous: PiSessionListItem | null | undefined
): { item: PiSessionListItem | null; complete: boolean } | undefined {
  let header: { sessionId: string; cwd: string } | null
  try {
    const first = readFirstLine(file)
    header = first ? parseSessionHeader(first) : null
  } catch {
    return undefined
  }
  if (!header) return { item: null, complete: true }

  const item: PiSessionListItem = {
    sessionId: header.sessionId,
    cwd: header.cwd,
    title: null,
    updatedAt: st.mtime.toISOString(),
    sessionFile: file
  }
  try {
    const tail = readTail(file, st.size)
    item.updatedAt = pickUpdatedAtFromTail(tail) ?? item.updatedAt
    item.title = readPiSessionTitle(file, tail, st.size)
    return { item, complete: true }
  } catch {
    // Still list the session, and read it again next time.
    return { item: { ...item, title: previous?.title ?? null }, complete: false }
  }
}

export type ListPiSessionsOptions = {
  /**
   * Session index cache file. Defaults to the per-agent-dir index; pass null to always
   * read every session file.
   */
  indexFile?: string | null
}

export function listPiSessions(options: ListPiSessionsOptions = {}): PiSessionListItem[] {
  const sessionsDir = getPiSessionsDir()
  const files: string[] = []
  walkJsonlFiles(sessionsDir, files)

  const indexFile = options.indexFile === undefined ? getPiAcpSessionIndexPath() : options.indexFile
  const cached: SessionIndex = indexFile ? loadSessionIndex(indexFile, sessionsDir) : new Map()
  const nextIndex: SessionIndex = new Map()

  const nextCache = new Map<string, CachedSessionListItem>()
  const items: PiSessionListItem[] = []
  let indexChanged = false

  for (const file of files) {
    let st: Stats
    try {
      st = statSync(file)
    } catch {
      // File disappeared between the walk and now.
      continue
    }

    const key = relative(sessionsDir, file)
    const cachedEntry = cached.get(key)
    if (cachedEntry && cachedEntry.size === st.size && cachedEntry.mtimeMs === st.mtimeMs) {
      nextIndex.set(key, cachedEntry)
      const item: PiSessionListItem = {
        sessionId: cachedEntry.sessionId,
        cwd: cachedEntry.cwd,
        title: cachedEntry.title,
        updatedAt: cachedEntry.updatedAt,
        sessionFile: file
      }
      nextCache.set(file, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, item })
      items.push(item)
      continue
    }

    const hit = listCache.get(file)
    if (hit && isUnchanged(hit, st)) {
      nextCache.set(file, hit)
      if (hit.item) items.push(hit.item)
      continue
    }

    const previous =
      hit?.item ??
      (cachedEntry
        ? ({
            sessionId: cachedEntry.sessionId,
            cwd: cachedEntry.cwd,
            title: cachedEntry.title,
            updatedAt: cachedEntry.updatedAt,
            sessionFile: file
          } satisfies PiSessionListItem)
        : undefined)

    const read = readSessionListItem(file, st, previous)
    if (!read) continue

    if (read.complete && read.item) {
      const entry: SessionIndexEntry = {
        size: st.size,
        mtimeMs: st.mtimeMs,
        sessionId: read.item.sessionId,
        cwd: read.item.cwd,
        title: read.item.title,
        updatedAt: read.item.updatedAt
      }
      nextIndex.set(key, entry)
      indexChanged = true
      nextCache.set(file, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, item: read.item })
    } else if (hit) {
      // Keep the stale entry for its title; its key no longer matches, so the next call retries.
      nextCache.set(file, hit)
    }

    if (read.item) items.push(read.item)
  }
  listCache = nextCache

  // A different entry count means files were added or removed.
  if (nextIndex.size !== cached.size) indexChanged = true
  if (indexFile && indexChanged) saveSessionIndex(indexFile, sessionsDir, nextIndex)

  // Sort most recent first.
  items.sort((a, b) => {
    const aa = a.updatedAt ?? ''
    const bb = b.updatedAt ?? ''
    return bb.localeCompare(aa)
  })

  return items
}

export function findPiSession(sessionId: string): PiSessionListItem | null {
  const all = listPiSessions()
  return all.find(s => s.sessionId === sessionId) ?? null
}

export function findPiSessionFile(sessionId: string): string | null {
  return findPiSession(sessionId)?.sessionFile ?? null
}
