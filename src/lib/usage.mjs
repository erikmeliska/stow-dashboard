// Incremental AI-usage extraction from Claude Code / Codex CLI transcripts / Antigravity DBs.
// Transcripts are append-only JSONL; parsers work on batches of COMPLETE
// lines and keep continuation state (prevTs, cumulative codex totals) so a
// later tail-parse of the same file continues where the last one stopped.
// Antigravity sessions are SQLite DBs containing token counts and metadata.
import { open, readFile, writeFile, rename, readdir, stat } from 'node:fs/promises'
import { Buffer } from 'node:buffer'
import path from 'node:path'
import { createHash } from 'node:crypto'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { costForClaude, costForCodex, costForGemini } from './usage-pricing.mjs'
import { claudeInput, codexInput, geminiInput } from './usage-tokens.mjs'
import { dataDir } from './state-dir.mjs'
import { Semaphore } from './semaphore.mjs'
import { loadPathMoves, resolveMovedPath, PATH_MOVES_FILE } from './path-moves.mjs'

const ACTIVE_GAP_S = 300

export function newFileState(tool) {
  return {
    tool,
    cwd: null,
    models: {},
    messages: '', // KEY_LEN-char keys of the assistant messages counted here
    lastMessage: null, // {key, model, tokens} — its next line may carry more tokens
    codex: null,
    codexModel: null,
    codexByModel: {},
    gemini: null,
    geminiModel: null,
    geminiByModel: {},
    firstTs: null,
    lastTs: null,
    prevTs: null,
    activeSeconds: 0,
    sessions: 1,
  }
}

const ZERO_CODEX = Object.freeze({ input: 0, cachedInput: 0, output: 0 })

function tickActive(state, ts) {
  if (!ts) return
  const t = Date.parse(ts)
  if (!Number.isFinite(t)) return
  if (state.firstTs === null) state.firstTs = ts
  if (state.prevTs !== null) {
    const gap = (t - state.prevTs) / 1000
    if (gap > 0 && gap < ACTIVE_GAP_S) state.activeSeconds += gap
  }
  state.prevTs = t
  state.lastTs = ts
}

const KEY_LEN = 8 // base64 chars = 48 bits

// Same identity ccusage uses. null = no id, nothing to recognise a repeat by.
function messageKey(d) {
  const id = d.message?.id
  if (!id) return null
  return createHash('sha1').update(`${id}|${d.requestId || ''}`).digest('base64').slice(0, KEY_LEN)
}

/** Keys of the messages already counted in a file state. */
export function messageKeys(state) {
  const all = state?.messages || ''
  const out = []
  for (let i = 0; i < all.length; i += KEY_LEN) out.push(all.slice(i, i + KEY_LEN))
  return out
}

/**
 * Claude Code writes one line per content block, each repeating the message's
 * usage, and copies history into resumed transcripts — so a message counts
 * once. `seen` holds keys counted anywhere (shared across files by the caller;
 * default: this state's own). Lines of one message follow each other and
 * `output_tokens` can grow between them, so a repeat of the last message adds
 * only the increase.
 */
export function parseClaudeLines(lines, state, seen = new Set(messageKeys(state))) {
  for (const line of lines) {
    let d
    try { d = JSON.parse(line) } catch { continue }
    if (!state.cwd && typeof d.cwd === 'string') state.cwd = d.cwd
    tickActive(state, d.timestamp)
    if (d.type !== 'assistant') continue
    const msg = d.message || {}
    const u = msg.usage || {}
    const cc = u.cache_creation || {}
    const w1 = cc.ephemeral_1h_input_tokens || 0
    const w5 = cc.ephemeral_5m_input_tokens || 0
    const tokens = {
      input: u.input_tokens || 0,
      output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0,
      cacheWrite5m: w1 || w5 ? w5 : u.cache_creation_input_tokens || 0,
      cacheWrite1h: w1,
    }
    const key = messageKey(d)
    const last = key !== null && state.lastMessage?.key === key ? state.lastMessage : null
    if (key !== null && !last) {
      if (seen.has(key)) continue
      seen.add(key)
      state.messages = (state.messages || '') + key
      state.lastMessage = { key, model: msg.model || 'unknown', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } }
    }
    const counted = key === null ? null : state.lastMessage
    const model = counted ? counted.model : msg.model || 'unknown'
    const m = state.models[model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }
    for (const k of Object.keys(tokens)) {
      const add = counted ? Math.max(0, tokens[k] - counted.tokens[k]) : tokens[k]
      m[k] += add
      if (counted) counted.tokens[k] += add
    }
  }
  return state
}

export function parseCodexLines(lines, state) {
  // Migrate cached states written before per-model attribution existed. Their
  // `codex` totals stay authoritative; the missing buckets are reconstructed
  // from here on, and addSession's conservation guard covers the pre-existing
  // remainder. (`??=` in place — bumping cache.version would drop the durable
  // `missing: true` ghosts.)
  state.codexModel ??= null
  state.codexByModel ??= {}

  for (const line of lines) {
    let d
    try { d = JSON.parse(line) } catch { continue }
    const pay = (d.payload && typeof d.payload === 'object') ? d.payload : {}
    if (!state.cwd && typeof pay.cwd === 'string') state.cwd = pay.cwd
    tickActive(state, d.timestamp)
    // `turn_context` is a TOP-LEVEL type and its payload has no `type` field —
    // it records the model for the turns that follow, until the next one.
    if (d.type === 'turn_context' && typeof pay.model === 'string') state.codexModel = pay.model
    if (pay.type === 'token_count' && pay.info?.total_token_usage) {
      const tu = pay.info.total_token_usage
      const cur = {
        input: tu.input_tokens || 0,
        cachedInput: tu.cached_input_tokens || 0,
        output: tu.output_tokens || 0,
      }
      // Attribute the DELTA against the previous cumulative, not
      // `info.last_token_usage`: Codex re-emits duplicate token_count events
      // that repeat the previous turn's `last` while `total` is unchanged, so
      // summing `last` over-counts. A delta is 0 for those and exact otherwise.
      const prev = state.codex ?? ZERO_CODEX
      const key = state.codexModel ?? 'unknown'
      if (cur.input < prev.input || cur.cachedInput < prev.cachedInput || cur.output < prev.output) {
        // The cumulative went BACKWARDS (e.g. a mid-rollout context reset or
        // compaction) — `cur` is a fresh baseline, not a continuation of
        // `prev`. A one-directional `Math.max(0, cur - prev)` would clamp the
        // delta to 0 here while `state.codex` still drops to `cur`, leaving
        // the buckets stuck at the stale, too-high pre-reset totals (a silent
        // over-report, since cost is computed from the buckets). Since
        // `state.codex` REPLACES on every event, the buckets must be rebuilt
        // to match: zero every model's totals and attribute the whole new
        // cumulative to the current model. This keeps
        // sum(codexByModel[*]) === state.codex exactly at every point,
        // whether the cumulative is monotonic or not.
        for (const bucket of Object.values(state.codexByModel)) {
          bucket.input = 0; bucket.cachedInput = 0; bucket.output = 0
        }
        const b = state.codexByModel[key] ??= { input: 0, cachedInput: 0, output: 0 }
        b.input = cur.input; b.cachedInput = cur.cachedInput; b.output = cur.output
      } else {
        const b = state.codexByModel[key] ??= { input: 0, cachedInput: 0, output: 0 }
        b.input += cur.input - prev.input
        b.cachedInput += cur.cachedInput - prev.cachedInput
        b.output += cur.output - prev.output
      }
      // `state.codex` keeps its exact meaning: newest cumulative REPLACES.
      state.codex = cur
    }
  }
  return state
}

export function splitCompleteLines(buffer) {
  const lastNl = buffer.lastIndexOf(0x0a)
  if (lastNl === -1) return { lines: [], consumedBytes: 0 }
  const text = buffer.subarray(0, lastNl).toString('utf8')
  return { lines: text.split('\n').filter(Boolean), consumedBytes: lastNl + 1 }
}

export function decodeProto(buf) {
  let pos = 0
  const fields = {}
  if (!buf || !(buf instanceof Uint8Array || Buffer.isBuffer(buf))) return fields
  while (pos < buf.length) {
    let tag = 0, shift = 0
    while (pos < buf.length) {
      const b = buf[pos++]
      tag |= (b & 0x7f) << shift
      shift += 7
      if (!(b & 0x80)) break
    }
    const f = tag >> 3
    const w = tag & 0x07
    if (w === 0) {
      let v = 0n, s = 0n
      while (pos < buf.length) {
        const b = BigInt(buf[pos++])
        v |= (b & 0x7fn) << s
        s += 7n
        if (!(b & 0x80n)) break
      }
      fields[f] = Number(v)
    } else if (w === 2) {
      let len = 0, s = 0
      while (pos < buf.length) {
        const b = buf[pos++]
        len |= (b & 0x7f) << s
        s += 7
        if (!(b & 0x80)) break
      }
      if (pos + len > buf.length) break
      fields[f] = buf.subarray(pos, pos + len)
      pos += len
    } else if (w === 1) {
      pos += 8
    } else if (w === 5) {
      pos += 4
    } else {
      break
    }
  }
  return fields
}

export function extractWorkspaceFromBlob(blob) {
  if (!blob) return null
  const top = decodeProto(blob)
  if (top[7]) {
    const s = Buffer.from(top[7]).toString('utf8')
    if (s.startsWith('file://')) {
      try { return decodeURIComponent(new URL(s).pathname) } catch { /* ignore invalid URL */ }
    } else if (s.startsWith('/')) {
      return s
    }
  }
  if (top[1]) {
    const s = Buffer.from(top[1]).toString('utf8')
    const m = s.match(/file:\/\/(\/[^\0\s\r\n;"']+)/)
    if (m) {
      try { return decodeURIComponent(new URL(`file://${m[1]}`).pathname) } catch { return m[1] }
    }
  }
  return null
}

export function parseGeminiDb(dbOrPath, state) {
  state.geminiModel ??= null
  state.geminiByModel ??= {}
  state.gemini ??= { input: 0, cachedInput: 0, output: 0, thinking: 0 }

  let db = null
  let shouldClose = false
  if (typeof dbOrPath === 'string') {
    try {
      db = new DatabaseSync(dbOrPath, { open: true, readOnly: true })
      shouldClose = true
    } catch {
      return state
    }
  } else if (dbOrPath && typeof dbOrPath.prepare === 'function') {
    db = dbOrPath
  } else {
    return state
  }

  try {
    try {
      const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get()
      const ws = extractWorkspaceFromBlob(row?.data)
      if (ws && !state.cwd) state.cwd = ws
    } catch {
      /* ignore db error or missing table */
    }

    try {
      const rows = db.prepare('SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC').all()
      for (const r of rows) {
        if (!r.metadata) continue
        const top = decodeProto(r.metadata)
        if (top[1]) {
          const tsMsg = decodeProto(top[1])
          const sec = tsMsg[1]
          if (sec) {
            const iso = new Date(Number(sec) * 1000).toISOString()
            tickActive(state, iso)
          }
        }
        if (top[4]) {
          const f4 = decodeProto(top[4])
          if (f4[3]) {
            const argsStr = Buffer.isBuffer(f4[3]) || f4[3] instanceof Uint8Array
              ? Buffer.from(f4[3]).toString('utf8')
              : String(f4[3])
            const pathMatches = argsStr.match(/(\/[a-zA-Z0-9_\-./]+)/g)
            if (pathMatches) {
              state.geminiPaths ??= []
              for (const p of pathMatches) {
                if (state.geminiPaths.length < 25 && !state.geminiPaths.includes(p)) {
                  state.geminiPaths.push(p)
                }
              }
            }
          }
        }
      }
    } catch {
      /* ignore db error or missing table */
    }

    try {
      const rows = db.prepare('SELECT data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC').all()
      for (const r of rows) {
        if (!r.data) continue
        const top = decodeProto(r.data)
        const f1 = top[1] ? decodeProto(top[1]) : {}
        const model = f1[19]
          ? (Buffer.isBuffer(f1[19]) || f1[19] instanceof Uint8Array ? Buffer.from(f1[19]).toString('utf8') : String(f1[19]))
          : (state.geminiModel || 'unknown')
        state.geminiModel = model

        const f4 = f1[4] ? decodeProto(f1[4]) : {}
        const input = Number(f4[2] || 0)
        const cachedInput = Number(f4[5] || 0)
        const output = Number(f4[3] || 0)
        const thinking = Number(f4[9] || 0)

        state.gemini.input += input
        state.gemini.cachedInput += cachedInput
        state.gemini.output += output
        state.gemini.thinking += thinking

        const b = state.geminiByModel[model] ??= { input: 0, cachedInput: 0, output: 0, thinking: 0 }
        b.input += input
        b.cachedInput += cachedInput
        b.output += output
        b.thinking += thinking
      }
    } catch {
      /* ignore db error or missing table */
    }
  } finally {
    if (shouldClose && db) {
      try { db.close() } catch { /* ignore close error */ }
    }
  }

  return state
}

// ── Ledger update + aggregation (fs orchestration) ──────────────────────────

const STAT_CONCURRENCY = 48
// The desktop app (Deno) and the CLI (Node) share the cache and report the same
// mtime up to 1 ms apart.
const sameMtime = (a, b) => Math.abs(a - b) < 2
const READ_CHUNK = 4 * 1024 * 1024 // 4 MiB — stream large first-parse files

// Default real-machine paths, shared by the CLI and the refresh routes (Task 3).
// The ledger lives in the resolved state dir (state-dir.mjs), so the desktop
// app, the web app, the CLI and the MCP server all price the same transcripts
// into the same usage.json. `opts` is forwarded (CLIs pass their repo root as
// `base`); callers inside the Next server pass nothing.
export function defaultUsagePaths(opts = {}) {
  const home = os.homedir()
  const dir = dataDir(opts)
  return {
    claudeDir: path.join(home, '.claude', 'projects'),
    codexDir: path.join(home, '.codex', 'sessions'),
    geminiDir: path.join(home, '.gemini', 'antigravity', 'conversations'),
    geminiCliDir: path.join(home, '.gemini', 'antigravity-cli', 'conversations'),
    cacheFile: path.join(dir, 'usage-cache.json'),
    outFile: path.join(dir, 'usage.json'),
  }
}

// List Antigravity / Gemini conversation databases: *.db in geminiDir and geminiCliDir.
async function listGeminiFiles(geminiDir, geminiCliDir) {
  const out = []
  const dirs = [geminiDir, geminiCliDir].filter(Boolean)
  for (const dir of dirs) {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.db')) continue
      out.push(path.join(dir, e.name))
    }
  }
  return out
}

// Nested agents write their own transcripts, under their session's folder:
// <cwd-slug>/<session>/subagents/**/agent-*.jsonl. Returns the session's path.
export function parentTranscript(absPath) {
  const i = absPath.lastIndexOf(`${path.sep}subagents${path.sep}`)
  return i === -1 ? null : `${absPath.slice(0, i)}.jsonl`
}

// List Claude transcripts: one level of per-cwd dirs, each holding *.jsonl,
// plus the subagent transcripts of every session.
async function listClaudeFiles(claudeDir) {
  const out = []
  let dirents
  try { dirents = await readdir(claudeDir, { withFileTypes: true }) } catch { return out }
  for (const d of dirents) {
    if (!d.isDirectory()) continue
    const sub = path.join(claudeDir, d.name)
    let files
    try { files = await readdir(sub, { withFileTypes: true }) } catch { continue }
    for (const f of files) {
      if (f.name.endsWith('.jsonl')) { out.push(path.join(sub, f.name)); continue }
      if (!f.isDirectory()) continue
      let nested
      try { nested = await readdir(path.join(sub, f.name, 'subagents'), { recursive: true, withFileTypes: true }) } catch { continue }
      for (const a of nested) if (a.isFile() && a.name.endsWith('.jsonl')) out.push(path.join(a.parentPath ?? a.path, a.name))
    }
  }
  return out
}

// List Codex rollouts: rollout-*.jsonl nested under YYYY/MM/DD.
export async function listCodexFiles(codexDir) {
  const out = []
  let entries
  try { entries = await readdir(codexDir, { recursive: true, withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (!e.isFile()) continue
    if (!e.name.startsWith('rollout-') || !e.name.endsWith('.jsonl')) continue
    out.push(path.join(e.parentPath ?? e.path, e.name))
  }
  return out
}

// Read [startOffset, size) in chunks, parse only COMPLETE lines into `state`,
// and return the new byte offset (position after the last consumed line).
async function parseFileTail(filePath, tool, startOffset, size, state, seen) {
  const parse = tool === 'claude' ? (lines, st) => parseClaudeLines(lines, st, seen) : parseCodexLines
  const fh = await open(filePath, 'r')
  let offset = startOffset
  let leftover = Buffer.alloc(0)
  try {
    while (offset < size) {
      const toRead = Math.min(READ_CHUNK, size - offset)
      const buf = Buffer.allocUnsafe(toRead)
      let pos = 0
      while (pos < toRead) {
        const { bytesRead } = await fh.read(buf, pos, toRead - pos, offset + pos)
        if (bytesRead === 0) break
        pos += bytesRead
      }
      if (pos === 0) break
      const chunk = pos < toRead ? buf.subarray(0, pos) : buf
      const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk
      const { lines, consumedBytes } = splitCompleteLines(combined)
      if (lines.length) parse(lines, state)
      leftover = combined.subarray(consumedBytes)
      offset += pos
    }
  } finally {
    await fh.close()
  }
  // Trailing incomplete line stays unconsumed until a newline arrives.
  return size - leftover.length
}

async function atomicWriteJson(file, value) {
  // Random fragment: two overlapping updateUsage runs in the same process
  // (60s auto-refresh + manual rebuild) must not collide on the temp path.
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  await writeFile(tmp, JSON.stringify(value))
  await rename(tmp, file)
}

// Incremental ledger update: stat every store file, skip unchanged, tail-parse
// grown files (re-parse shrunk/rebuilt ones from zero), keep deleted files as
// `missing` ghosts, then aggregate and atomically write cache + usage.json.
// On globalThis: Next may bundle this module into several route chunks.
const U = globalThis.__stowUsageLock ??= { exclusive: 0, runs: new Set(), chain: Promise.resolve() }

/**
 * Run `fn` while no updateUsage runs in this process (#11 relocation re-keys
 * usage-cache.json): callers queue on a promise chain, each waits for running
 * updates; updateUsage meanwhile returns `{deferred: true}` without reading or
 * writing the cache.
 */
export async function runUsageExclusive(fn) {
  U.exclusive++ // counted at once: a queued move already defers new updates
  const prev = U.chain
  let release
  U.chain = new Promise((r) => { release = r })
  try {
    await prev
    while (U.runs.size) await Promise.allSettled([...U.runs])
    return await fn()
  } finally {
    U.exclusive--
    release()
  }
}


// `moves` defaults to the path-moves.json next to `cacheFile` (both live in the
// state dir's data/); a malformed one throws rather than mis-attributing cost.
export async function updateUsage(opts) {
  if (U.exclusive) return { filesParsed: 0, filesSkipped: 0, filesMissing: 0, durationMs: 0, deferred: true }
  const run = updateUsageNow(opts)
  U.runs.add(run)
  try { return await run } finally { U.runs.delete(run) }
}

async function updateUsageNow({ claudeDir, codexDir, geminiDir, geminiCliDir, cacheFile, outFile, projectDirs, rebuild = false, moves }) {
  const start = Date.now()
  moves ??= await loadPathMoves({ file: path.join(path.dirname(cacheFile), PATH_MOVES_FILE) })

  let cache
  try {
    cache = JSON.parse(await readFile(cacheFile, 'utf8'))
    if (!cache || cache.version !== 1 || typeof cache.files !== 'object' || cache.files === null) throw new Error('bad cache')
  } catch {
    cache = { version: 1, files: {} }
  }

  const found = new Map()
  for (const f of await listClaudeFiles(claudeDir)) found.set(f, 'claude')
  for (const f of await listCodexFiles(codexDir)) found.set(f, 'codex')
  for (const f of await listGeminiFiles(geminiDir, geminiCliDir)) found.set(f, 'gemini')

  let filesParsed = 0, filesSkipped = 0, filesMissing = 0

  // Oldest first: a message copied into a resumed transcript stays with the
  // session that paid for it.
  const limiter = new Semaphore(STAT_CONCURRENCY)
  const files = (await Promise.all([...found].map(([absPath, tool]) => limiter.run(async () => {
    try {
      const { size, mtimeMs } = await stat(absPath)
      return { absPath, tool, st: { size, mtimeMs } }
    } catch { return null }
  })))).filter(Boolean).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs)

  // A Claude state without `messages` predates message dedup: while its file
  // exists it is parsed again from zero. Ghosts of that age stay overstated —
  // there is no transcript left to recount.
  const canReuse = (prev, tool) => !rebuild && prev && !prev.missing && prev.state
    && (tool !== 'claude' || typeof prev.state.messages === 'string')
  const willReset = ({ absPath, tool, st }) => {
    const prev = cache.files[absPath]
    return !canReuse(prev, tool) || st.size < (prev.offset ?? 0)
  }

  // Messages counted in any state that is kept, ghosts included.
  const reset = new Set(files.filter(willReset).map(f => f.absPath))
  const seen = new Set()
  for (const [absPath, entry] of Object.entries(cache.files)) {
    if (!reset.has(absPath)) for (const key of messageKeys(entry.state)) seen.add(key)
  }

  for (const { absPath, tool, st } of files) {
    const prev = cache.files[absPath]
    if (canReuse(prev, tool) && prev.size === st.size && sameMtime(prev.mtimeMs, st.mtimeMs)) {
      filesSkipped += 1
      continue
    }
    if (tool === 'gemini') {
      const state = newFileState('gemini')
      parseGeminiDb(absPath, state)
      cache.files[absPath] = { tool, size: st.size, mtimeMs: st.mtimeMs, offset: st.size, missing: false, state }
      filesParsed += 1
    } else {
      const reuse = !reset.has(absPath)
      const state = reuse ? prev.state : newFileState(tool)
      const offset = reuse ? (prev.offset ?? 0) : 0
      const newOffset = await parseFileTail(absPath, tool, offset, st.size, state, seen)
      cache.files[absPath] = { tool, size: st.size, mtimeMs: st.mtimeMs, offset: newOffset, missing: false, state }
      filesParsed += 1
    }
  }

  // Files in the ledger but absent on disk → keep as missing ghosts (forever).
  for (const [absPath, entry] of Object.entries(cache.files)) {
    if (found.has(absPath)) continue
    entry.missing = true
    filesMissing += 1
  }

  const agg = aggregateUsage(cache, projectDirs, moves)
  await atomicWriteJson(cacheFile, cache)
  await atomicWriteJson(outFile, agg)

  return { filesParsed, filesSkipped, filesMissing, durationMs: Date.now() - start }
}

function emptyTokens() {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0,
    codexInput: 0, codexCachedInput: 0, codexOutput: 0,
    geminiInput: 0, geminiCachedInput: 0, geminiOutput: 0, geminiThinking: 0,
  }
}

function newAccumulator() {
  return {
    sessions: 0,
    activeMinutes: 0,
    tokens: emptyTokens(),
    costUsd: 0,
    byModel: {},
    byCodexModel: {},
    byGeminiModel: {},
    unpricedModels: new Set(),
    lastActivity: null,
    sessionList: [],
  }
}

// Per-model Codex buckets for one file state, as a COPY (`st` is the persisted
// cache state). Conservation guard: per-model deltas re-sum to the cumulative
// total in practice, but a legacy state carries no buckets at all, and a
// truncated or rewritten transcript could leave a gap. Anything the buckets
// don't cover goes to `unknown`, so the per-model view always re-sums to
// `st.codex` and no tokens are silently dropped. Shared with cc/codex-ingest.mjs.
export function codexBuckets(st) {
  if (!st?.codex) return {}
  const t = { input: st.codex.input || 0, cachedInput: st.codex.cachedInput || 0, output: st.codex.output || 0 }
  const buckets = {}
  const covered = { input: 0, cachedInput: 0, output: 0 }
  for (const [id, b] of Object.entries(st.codexByModel || {})) {
    const c = { input: b.input || 0, cachedInput: b.cachedInput || 0, output: b.output || 0 }
    buckets[id] = c
    covered.input += c.input; covered.cachedInput += c.cachedInput; covered.output += c.output
  }
  const rem = {
    input: Math.max(0, t.input - covered.input),
    cachedInput: Math.max(0, t.cachedInput - covered.cachedInput),
    output: Math.max(0, t.output - covered.output),
  }
  if (rem.input || rem.cachedInput || rem.output) {
    const u = buckets.unknown ??= { input: 0, cachedInput: 0, output: 0 }
    u.input += rem.input; u.cachedInput += rem.cachedInput; u.output += rem.output
  }
  return buckets
}

// `parent` (a sessionList item) folds a nested agent into its session: tokens
// and cost only — it ran inside the session's own time.
function addSession(acc, absPath, entry, parent = null) {
  const st = entry.state
  if (!parent) {
    acc.sessions += 1
    acc.activeMinutes += (st.activeSeconds || 0) / 60
  }
  if (st.lastTs && (!acc.lastActivity || st.lastTs > acc.lastActivity)) acc.lastActivity = st.lastTs

  let fileCostUsd = 0, tokensIn = 0, tokensOut = 0
  let model // dominant model for the session (by output tokens)

  if (st.tool === 'claude') {
    let bestOut = -1
    for (const [id, m] of Object.entries(st.models || {})) {
      const t = { input: m.input || 0, output: m.output || 0, cacheRead: m.cacheRead || 0, cacheWrite5m: m.cacheWrite5m || 0, cacheWrite1h: m.cacheWrite1h || 0 }
      acc.tokens.input += t.input
      acc.tokens.output += t.output
      acc.tokens.cacheRead += t.cacheRead
      acc.tokens.cacheWrite5m += t.cacheWrite5m
      acc.tokens.cacheWrite1h += t.cacheWrite1h
      const bm = acc.byModel[id] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, costUsd: 0 }
      bm.input += t.input; bm.output += t.output; bm.cacheRead += t.cacheRead
      bm.cacheWrite5m += t.cacheWrite5m; bm.cacheWrite1h += t.cacheWrite1h
      const c = costForClaude(id, t)
      if (c === null) acc.unpricedModels.add(id)
      else { bm.costUsd += c; acc.costUsd += c; fileCostUsd += c }
      tokensIn += claudeInput(t).total; tokensOut += t.output
      if (t.output > bestOut) { bestOut = t.output; model = id }
    }
  } else if (st.codex) {
    const t = { input: st.codex.input || 0, cachedInput: st.codex.cachedInput || 0, output: st.codex.output || 0 }
    acc.tokens.codexInput += t.input
    acc.tokens.codexCachedInput += t.cachedInput
    acc.tokens.codexOutput += t.output

    const buckets = codexBuckets(st)

    let bestOut = -1
    for (const [id, b] of Object.entries(buckets)) {
      const bm = acc.byCodexModel[id] ??= { input: 0, cachedInput: 0, output: 0, costUsd: 0 }
      bm.input += b.input; bm.cachedInput += b.cachedInput; bm.output += b.output
      const c = costForCodex(b, id)
      // "unpriced, never $0": an unknown model id is reported, not guessed at.
      if (c === null) acc.unpricedModels.add(id)
      else { bm.costUsd += c; acc.costUsd += c; fileCostUsd += c }
      if (b.output > bestOut) { bestOut = b.output; model = id }
    }
    tokensIn += codexInput(t).total; tokensOut += t.output
  } else if (st.gemini) {
    const t = {
      input: st.gemini.input || 0,
      cachedInput: st.gemini.cachedInput || 0,
      output: st.gemini.output || 0,
      thinking: st.gemini.thinking || 0,
    }
    acc.tokens.geminiInput += t.input
    acc.tokens.geminiCachedInput += t.cachedInput
    acc.tokens.geminiOutput += t.output
    acc.tokens.geminiThinking += t.thinking

    let bestOut = -1
    for (const [id, b] of Object.entries(st.geminiByModel || {})) {
      const bm = acc.byGeminiModel[id] ??= { input: 0, cachedInput: 0, output: 0, thinking: 0, costUsd: 0 }
      bm.input += b.input || 0
      bm.cachedInput += b.cachedInput || 0
      bm.output += b.output || 0
      bm.thinking += b.thinking || 0
      const c = costForGemini(b, id)
      if (c === null) acc.unpricedModels.add(id)
      else { bm.costUsd += c; acc.costUsd += c; fileCostUsd += c }
      if ((b.output || 0) > bestOut) { bestOut = b.output; model = id }
    }
    tokensIn += geminiInput(t).total
    tokensOut += t.output
  }

  if (parent) {
    parent.costUsd += fileCostUsd
    parent.tokensIn += tokensIn
    parent.tokensOut += tokensOut
    return parent
  }
  const item = {
    file: path.basename(absPath),
    tool: st.tool,
    model,
    startedAt: st.firstTs,
    lastActivity: st.lastTs,
    activeMinutes: (st.activeSeconds || 0) / 60,
    costUsd: fileCostUsd,
    tokensIn,
    tokensOut,
  }
  acc.sessionList.push(item)
  return item
}

function finalizeAcc(acc) {
  acc.unpricedModels = [...acc.unpricedModels]
  acc.sessionList.sort((a, b) => (b.lastActivity || '').localeCompare(a.lastActivity || ''))
  return acc
}

// Map each session's cwd to the DEEPEST matching project directory; sessions
// without a match land in the `unmatched` bucket. Prices are applied here.
// `moves` (data/path-moves.json, #11) maps a moved project's old cwd to its
// current path first, so a rebuild can't put its cost back on the old path.
export function aggregateUsage(cache, projectDirs, moves = []) {
  const dirs = [...(projectDirs || [])].sort((a, b) => b.length - a.length)
  const projects = {}
  const unmatched = newAccumulator()

  // Sessions before their nested agents, which join the parent's project.
  const entries = Object.entries(cache.files || {})
  const placed = new Map() // transcript path → { target, item }
  const ordered = [...entries.filter(([p]) => !parentTranscript(p)), ...entries.filter(([p]) => parentTranscript(p))]
  for (const [absPath, entry] of ordered) {
    const st = entry.state
    if (!st) continue
    const hasClaude = st.models && Object.keys(st.models).length > 0
    const hasCodex = st.codex != null
    const hasGemini = st.gemini != null || Object.keys(st.geminiByModel || {}).length > 0
    if (!hasClaude && !hasCodex && !hasGemini) continue

    const parent = placed.get(parentTranscript(absPath))
    if (parent) {
      addSession(parent.target, absPath, entry, parent.item)
      continue
    }

    let target = unmatched
    const when = { at: st.firstTs }
    const cwd = resolveMovedPath(st.cwd, moves, when)
    if (typeof cwd === 'string') {
      let dir = dirs.find(d => cwd === d || cwd.startsWith(d + '/'))
      if (!dir && Array.isArray(st.geminiPaths)) {
        const gp = moves.length ? st.geminiPaths.map(p => resolveMovedPath(p, moves, when)) : st.geminiPaths
        dir = dirs.find(d => gp.some(p => p === d || p.startsWith(d + '/')))
      }
      if (dir) target = projects[dir] ??= newAccumulator()
    }
    placed.set(absPath, { target, item: addSession(target, absPath, entry) })
  }

  const totals = { sessions: 0, activeMinutes: 0, costUsd: 0, tokens: emptyTokens() }
  const roll = acc => {
    totals.sessions += acc.sessions
    totals.activeMinutes += acc.activeMinutes
    totals.costUsd += acc.costUsd
    for (const k of Object.keys(totals.tokens)) totals.tokens[k] += acc.tokens[k]
  }
  for (const dir of Object.keys(projects)) { roll(projects[dir]); finalizeAcc(projects[dir]) }
  roll(unmatched)
  finalizeAcc(unmatched)

  return { projects, unmatched, totals }
}
