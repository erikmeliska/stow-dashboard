import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { DatabaseSync } from 'node:sqlite'
import { newFileState, parseClaudeLines, parseCodexLines, parseGeminiDb, decodeProto, extractWorkspaceFromBlob, splitCompleteLines, updateUsage, aggregateUsage, codexBuckets } from './usage.mjs'

const CL = (over = {}) => JSON.stringify({
  type: 'assistant', timestamp: over.ts ?? '2026-07-10T10:00:00Z', cwd: over.cwd,
  message: { model: over.model ?? 'claude-fable-5', usage: {
    input_tokens: over.in ?? 10, output_tokens: over.out ?? 20,
    cache_read_input_tokens: over.cr ?? 0,
    cache_creation_input_tokens: over.ccLegacy ?? 0,
    cache_creation: over.cc ?? { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  } },
})

test('parseClaudeLines sums per model, reads cwd, tracks active time', () => {
  const s = newFileState('claude')
  parseClaudeLines([
    JSON.stringify({ type: 'user', timestamp: '2026-07-10T10:00:00Z', cwd: '/p/a' }),
    CL({ ts: '2026-07-10T10:01:00Z', in: 100, out: 200, cc: { ephemeral_1h_input_tokens: 500, ephemeral_5m_input_tokens: 0 } }),
    CL({ ts: '2026-07-10T10:02:00Z', model: 'claude-opus-4-8', in: 1, out: 2, cr: 300 }),
    CL({ ts: '2026-07-10T10:20:00Z', in: 5, out: 5 }), // 18-min gap → not active time
  ], s)
  assert.equal(s.cwd, '/p/a')
  assert.equal(s.models['claude-fable-5'].input, 105)
  assert.equal(s.models['claude-fable-5'].output, 205)
  assert.equal(s.models['claude-fable-5'].cacheWrite1h, 500)
  assert.equal(s.models['claude-opus-4-8'].cacheRead, 300)
  assert.equal(s.activeSeconds, 120) // 10:00→10:01→10:02
  assert.equal(s.lastTs, '2026-07-10T10:20:00Z')
})

test('parseClaudeLines legacy cache_creation fallback counts as 5m write', () => {
  const s = newFileState('claude')
  parseClaudeLines([CL({ ccLegacy: 700, cc: {} })], s)
  assert.equal(s.models['claude-fable-5'].cacheWrite5m, 700)
})

test('parseClaudeLines survives garbage lines and continues active time across calls', () => {
  const s = newFileState('claude')
  parseClaudeLines(['not json', CL({ ts: '2026-07-10T10:00:00Z' })], s)
  parseClaudeLines([CL({ ts: '2026-07-10T10:01:00Z' })], s) // tail-parse continuation
  assert.equal(s.activeSeconds, 60)
})

test('parseCodexLines: cumulative token_count REPLACES, session_meta cwd', () => {
  const meta = JSON.stringify({ type: 'session_meta', timestamp: '2026-07-10T10:00:00Z', payload: { cwd: '/p/b' } })
  const tc = (inp, cached, out, ts) => JSON.stringify({ timestamp: ts, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: inp, cached_input_tokens: cached, output_tokens: out } } } })
  const s = newFileState('codex')
  parseCodexLines([meta, tc(100, 10, 5, '2026-07-10T10:01:00Z'), tc(300, 200, 40, '2026-07-10T10:02:00Z')], s)
  assert.equal(s.cwd, '/p/b')
  assert.deepEqual(s.codex, { input: 300, cachedInput: 200, output: 40 })
  assert.equal(s.activeSeconds, 120)
})

// Codex per-model attribution helpers. `turn_context` is a TOP-LEVEL type and
// its payload carries no `type` field — a parser mirroring the `token_count`
// branch (`pay.type === ...`) would match zero lines.
const ctx = (model, ts) => JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { cwd: '/p/b', model, approval_policy: 'on-request', summary: 'auto' } })
const tcl = (inp, cached, out, ts) => JSON.stringify({ timestamp: ts, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: inp, cached_input_tokens: cached, output_tokens: out } } } })

test('parseCodexLines: turn_context switches model, deltas split across models', () => {
  const s = newFileState('codex')
  parseCodexLines([
    ctx('gpt-5.1-codex-max', '2026-07-10T10:00:00Z'),
    tcl(100, 10, 5, '2026-07-10T10:01:00Z'),
    tcl(300, 200, 40, '2026-07-10T10:02:00Z'),
    ctx('gpt-5.3-codex', '2026-07-10T10:03:00Z'),
    tcl(500, 250, 90, '2026-07-10T10:04:00Z'),
  ], s)
  assert.deepEqual(s.codex, { input: 500, cachedInput: 250, output: 90 })
  assert.deepEqual(s.codexByModel, {
    'gpt-5.1-codex-max': { input: 300, cachedInput: 200, output: 40 },
    'gpt-5.3-codex': { input: 200, cachedInput: 50, output: 50 },
  })
  assert.equal(s.codexModel, 'gpt-5.3-codex')
})

test('parseCodexLines: duplicate token_count contributes 0 (delta, not last_token_usage)', () => {
  const s = newFileState('codex')
  parseCodexLines([
    ctx('gpt-5.1-codex-max', '2026-07-10T10:00:00Z'),
    tcl(100, 10, 5, '2026-07-10T10:01:00Z'),
    tcl(100, 10, 5, '2026-07-10T10:02:00Z'), // duplicate: same cumulative total
    tcl(100, 10, 5, '2026-07-10T10:03:00Z'), // and another
  ], s)
  assert.deepEqual(s.codexByModel, { 'gpt-5.1-codex-max': { input: 100, cachedInput: 10, output: 5 } })
  assert.deepEqual(s.codex, { input: 100, cachedInput: 10, output: 5 })
})

test('parseCodexLines: split parse equals single parse (tail-parse identity)', () => {
  const lines = [
    ctx('gpt-5.1-codex-max', '2026-07-10T10:00:00Z'),
    tcl(100, 10, 5, '2026-07-10T10:01:00Z'),
    tcl(300, 200, 40, '2026-07-10T10:02:00Z'),
    ctx('gpt-5.3-codex', '2026-07-10T10:03:00Z'),
    tcl(500, 250, 90, '2026-07-10T10:04:00Z'),
  ]
  const whole = parseCodexLines(lines, newFileState('codex'))
  const split = newFileState('codex')
  parseCodexLines(lines.slice(0, 2), split)
  parseCodexLines(lines.slice(2), split)
  assert.deepEqual(split, whole)
})

test('parseCodexLines: token_count before any turn_context lands in "unknown"', () => {
  const s = newFileState('codex')
  parseCodexLines([
    tcl(100, 10, 5, '2026-07-10T10:01:00Z'),
    ctx('gpt-5.1-codex-max', '2026-07-10T10:02:00Z'),
    tcl(180, 30, 25, '2026-07-10T10:03:00Z'),
  ], s)
  assert.deepEqual(s.codexByModel, {
    unknown: { input: 100, cachedInput: 10, output: 5 },
    'gpt-5.1-codex-max': { input: 80, cachedInput: 20, output: 20 },
  })
})

test('parseCodexLines: decreasing cumulative (counter reset) keeps buckets conserved', () => {
  // Reviewer repro: a cumulative that goes DOWN (e.g. a mid-rollout context
  // reset/compaction) must not be absorbed by Math.max(0, delta) while
  // `state.codex` drops to the lower value — that leaves stale, too-high
  // totals stuck in the buckets. sum(byCodexModel[*]) must equal the final
  // `state.codex` unconditionally, in both directions.
  const s = newFileState('codex')
  parseCodexLines([
    ctx('gpt-5.4', '2026-07-10T10:00:00Z'),
    tcl(1000, 400, 100, '2026-07-10T10:01:00Z'),
    tcl(200, 50, 20, '2026-07-10T10:02:00Z'),
  ], s)
  assert.deepEqual(s.codex, { input: 200, cachedInput: 50, output: 20 })
  const sum = k => Object.values(s.codexByModel).reduce((n, b) => n + b[k], 0)
  assert.equal(sum('input'), s.codex.input)
  assert.equal(sum('cachedInput'), s.codex.cachedInput)
  assert.equal(sum('output'), s.codex.output)
  // The stale higher figures from before the reset must not linger.
  assert.deepEqual(s.codexByModel, { 'gpt-5.4': { input: 200, cachedInput: 50, output: 20 } })
})

test('splitCompleteLines returns only complete lines and correct byte count', () => {
  const buf = Buffer.from('ahoj\nsvet čau\npartial', 'utf8')
  const { lines, consumedBytes } = splitCompleteLines(buf)
  assert.deepEqual(lines, ['ahoj', 'svet čau'])
  assert.equal(consumedBytes, Buffer.byteLength('ahoj\nsvet čau\n', 'utf8'))
})

import { mkdtemp, writeFile, appendFile, mkdir, readFile, rm } from 'fs/promises'
import os from 'os'
import path from 'path'

const codexEntry = state => ({ tool: 'codex', state: { ...newFileState('codex'), cwd: '/p/a', ...state } })

test('aggregateUsage: legacy codex state without codexByModel falls into "unknown"', () => {
  // A cache written before Task 3: `codex` totals exist, `codexByModel` does not.
  // The conservation guard must attribute the whole total rather than dropping it.
  const legacy = { tool: 'codex', state: { tool: 'codex', cwd: '/p/a', models: {}, codex: { input: 900, cachedInput: 400, output: 70 }, firstTs: null, lastTs: null, prevTs: null, activeSeconds: 0, sessions: 1 } }
  const out = aggregateUsage({ files: { '/f/legacy.jsonl': legacy } }, ['/p/a'])
  const p = out.projects['/p/a']
  assert.deepEqual(p.byCodexModel.unknown, { input: 900, cachedInput: 400, output: 70, costUsd: 0 })
  assert.ok(p.unpricedModels.includes('unknown'))
  assert.equal(p.tokens.codexInput, 900)
})

test('aggregateUsage: byCodexModel sums equal the codex token totals; buckets priced per model', () => {
  const out = aggregateUsage({
    files: {
      '/f/a.jsonl': codexEntry({
        codex: { input: 500, cachedInput: 250, output: 90 },
        codexByModel: {
          'gpt-5.1-codex-max': { input: 300, cachedInput: 200, output: 40 },
          'gpt-5.3-codex': { input: 200, cachedInput: 50, output: 50 },
        },
      }),
    },
  }, ['/p/a'])
  const p = out.projects['/p/a']
  const sum = k => Object.values(p.byCodexModel).reduce((n, b) => n + b[k], 0)
  assert.equal(sum('input'), p.tokens.codexInput)
  assert.equal(sum('cachedInput'), p.tokens.codexCachedInput)
  assert.equal(sum('output'), p.tokens.codexOutput)
  // Both models are in the pricing snapshot → priced, and the per-bucket costs
  // roll up to the session's unverified cost.
  assert.ok(p.byCodexModel['gpt-5.1-codex-max'].costUsd > 0)
  assert.ok(p.byCodexModel['gpt-5.3-codex'].costUsd > 0)
  assert.equal(p.unpricedModels.length, 0)
  const bucketSum = Object.values(p.byCodexModel).reduce((n, b) => n + b.costUsd, 0)
  assert.ok(Math.abs(p.costUsd - bucketSum) < 1e-12)
  assert.ok(Math.abs(p.sessionList[0].costUsd - bucketSum) < 1e-12)
  // Dominant model by output tokens.
  assert.equal(p.sessionList[0].model, 'gpt-5.3-codex')
})

test('aggregateUsage: uncovered codex remainder is conserved into "unknown"', () => {
  const out = aggregateUsage({
    files: {
      '/f/a.jsonl': codexEntry({
        codex: { input: 500, cachedInput: 250, output: 90 },
        codexByModel: { 'gpt-5.1-codex-max': { input: 300, cachedInput: 200, output: 40 } },
      }),
    },
  }, ['/p/a'])
  const p = out.projects['/p/a']
  assert.deepEqual(p.byCodexModel.unknown, { input: 200, cachedInput: 50, output: 50, costUsd: 0 })
  const sum = k => Object.values(p.byCodexModel).reduce((n, b) => n + b[k], 0)
  assert.equal(sum('input'), p.tokens.codexInput)
  assert.equal(sum('output'), p.tokens.codexOutput)
})

test('aggregateUsage: the conservation guard does not mutate persisted ledger state', () => {
  const entry = codexEntry({
    codex: { input: 500, cachedInput: 250, output: 90 },
    codexByModel: { 'gpt-5.1-codex-max': { input: 300, cachedInput: 200, output: 40 } },
  })
  const before = JSON.stringify(entry.state)
  aggregateUsage({ files: { '/f/a.jsonl': entry } }, ['/p/a'])
  assert.equal(JSON.stringify(entry.state), before)
})

async function makeStores() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'stow-usage-'))
  const claudeDir = path.join(base, 'claude-projects')
  const codexDir = path.join(base, 'codex-sessions')
  await mkdir(path.join(claudeDir, '-p-a'), { recursive: true })
  await mkdir(path.join(codexDir, '2026', '07', '10'), { recursive: true })
  return {
    base, claudeDir, codexDir,
    cacheFile: path.join(base, 'usage-cache.json'),
    outFile: path.join(base, 'usage.json'),
    claudeSession: path.join(claudeDir, '-p-a', 's1.jsonl'),
    codexSession: path.join(codexDir, '2026', '07', '10', 'rollout-1.jsonl'),
  }
}
const claudeLine = (ts, out, cwd) => JSON.stringify({ type: 'assistant', timestamp: ts, cwd, message: { model: 'claude-fable-5', usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0, cache_creation: {} } } }) + '\n'

test('updateUsage: first run parses, second skips, append tail-parses to same totals', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, claudeLine('2026-07-10T10:00:00Z', 100, '/p/a/sub'))
    const opts = { claudeDir: w.claudeDir, codexDir: w.codexDir, cacheFile: w.cacheFile, outFile: w.outFile, projectDirs: ['/p/a', '/p/a/sub'] }
    const r1 = await updateUsage(opts)
    assert.equal(r1.filesParsed, 1)
    const r2 = await updateUsage(opts)
    assert.equal(r2.filesParsed, 0); assert.equal(r2.filesSkipped, 1)
    await appendFile(w.claudeSession, claudeLine('2026-07-10T10:01:00Z', 900, '/p/a/sub'))
    const r3 = await updateUsage(opts)
    assert.equal(r3.filesParsed, 1)
    const out = JSON.parse(await readFile(w.outFile, 'utf8'))
    const proj = out.projects['/p/a/sub']            // deepest match wins
    assert.equal(proj.tokens.output, 1000)
    assert.equal(proj.sessions, 1)
    assert.ok(proj.costUsd > 0)
    assert.equal(out.projects['/p/a'], undefined)
    assert.equal(proj.sessionList.length, 1)
    assert.equal(proj.sessionList[0].tool, 'claude')
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: deleted transcript stays as missing ghost; rebuild preserves it', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, claudeLine('2026-07-10T10:00:00Z', 500, '/p/a'))
    const opts = { claudeDir: w.claudeDir, codexDir: w.codexDir, cacheFile: w.cacheFile, outFile: w.outFile, projectDirs: ['/p/a'] }
    await updateUsage(opts)
    await rm(w.claudeSession)
    const r = await updateUsage(opts)
    assert.equal(r.filesMissing, 1)
    let out = JSON.parse(await readFile(w.outFile, 'utf8'))
    assert.equal(out.projects['/p/a'].tokens.output, 500)   // survived deletion
    await updateUsage({ ...opts, rebuild: true })
    out = JSON.parse(await readFile(w.outFile, 'utf8'))
    assert.equal(out.projects['/p/a'].tokens.output, 500)   // ghost preserved by rebuild
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: shrunk file is re-parsed from zero (no double counting)', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, claudeLine('2026-07-10T10:00:00Z', 100, '/p/a') + claudeLine('2026-07-10T10:01:00Z', 100, '/p/a'))
    const opts = { claudeDir: w.claudeDir, codexDir: w.codexDir, cacheFile: w.cacheFile, outFile: w.outFile, projectDirs: ['/p/a'] }
    await updateUsage(opts)
    await writeFile(w.claudeSession, claudeLine('2026-07-10T10:00:00Z', 30, '/p/a')) // rewritten smaller
    await updateUsage(opts)
    const out = JSON.parse(await readFile(w.outFile, 'utf8'))
    assert.equal(out.projects['/p/a'].tokens.output, 30)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: codex rollout maps via session_meta cwd; unmatched bucket works', async () => {
  const w = await makeStores()
  try {
    const meta = JSON.stringify({ type: 'session_meta', timestamp: '2026-07-10T10:00:00Z', payload: { cwd: '/elsewhere' } }) + '\n'
    const tc = JSON.stringify({ timestamp: '2026-07-10T10:01:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1e6, cached_input_tokens: 0, output_tokens: 1000 } } } }) + '\n'
    await writeFile(w.codexSession, meta + tc)
    await updateUsage({ claudeDir: w.claudeDir, codexDir: w.codexDir, cacheFile: w.cacheFile, outFile: w.outFile, projectDirs: ['/p/a'] })
    const out = JSON.parse(await readFile(w.outFile, 'utf8'))
    assert.equal(Object.keys(out.projects).length, 0)
    assert.equal(out.unmatched.sessions, 1)
    // This fixture has no `turn_context`, so all its tokens land in the
    // "unknown" bucket (costForCodex('unknown') has no pricing entry) and the
    // session is correctly unpriced rather than mispriced, per the
    // "unpriced, never $0" rule Claude already had.
    assert.equal(out.unmatched.costUsd, 0)
    assert.ok(out.unmatched.unpricedModels.length > 0)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: corrupt cache file → full re-parse, no throw', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, claudeLine('2026-07-10T10:00:00Z', 100, '/p/a'))
    await writeFile(w.cacheFile, '{corrupt')
    const r = await updateUsage({ claudeDir: w.claudeDir, codexDir: w.codexDir, cacheFile: w.cacheFile, outFile: w.outFile, projectDirs: ['/p/a'] })
    assert.equal(r.filesParsed, 1)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: Codex-only session yields unpricedModels containing "unknown", not null', async () => {
  const w = await makeStores()
  try {
    // Create a Codex session with no model id (Task 3 hasn't run yet)
    const meta = JSON.stringify({ type: 'session_meta', timestamp: '2026-07-10T10:00:00Z', payload: { cwd: '/p/a' } }) + '\n'
    const tc = JSON.stringify({ timestamp: '2026-07-10T10:01:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50 } } } }) + '\n'
    await writeFile(w.codexSession, meta + tc)

    const opts = { claudeDir: w.claudeDir, codexDir: w.codexDir, cacheFile: w.cacheFile, outFile: w.outFile, projectDirs: ['/p/a'] }
    await updateUsage(opts)

    const out = JSON.parse(await readFile(w.outFile, 'utf8'))
    const proj = out.projects['/p/a']

    // Verify unpricedModels contains the string 'unknown', not null/undefined
    assert.ok(Array.isArray(proj.unpricedModels), 'unpricedModels should be an array')
    assert.ok(proj.unpricedModels.includes('unknown'), 'unpricedModels should include "unknown"')
    assert.ok(!proj.unpricedModels.includes(null), 'unpricedModels should not include null')
    assert.ok(!proj.unpricedModels.includes(undefined), 'unpricedModels should not include undefined')
    // Verify no undefined values in the array
    for (const model of proj.unpricedModels) {
      assert.notEqual(model, null, `unpricedModels should not contain null value, got: ${model}`)
      assert.notEqual(model, undefined, `unpricedModels should not contain undefined value, got: ${model}`)
    }
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

function encVarint(v) {
  const bytes = []
  let n = BigInt(v)
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n))
    n >>= 7n
  }
  bytes.push(Number(n))
  return Buffer.from(bytes)
}

function encField(num, wireType, val) {
  const tag = encVarint((num << 3) | wireType)
  if (wireType === 0) return Buffer.concat([tag, encVarint(val)])
  if (wireType === 2) {
    const buf = Buffer.isBuffer(val) ? val : Buffer.from(val)
    return Buffer.concat([tag, encVarint(buf.length), buf])
  }
  throw new Error('unsupported wireType')
}

test('decodeProto and extractWorkspaceFromBlob decode varints and workspace URI', () => {
  const blob = encField(7, 2, 'file:///p/test-project')
  const decoded = decodeProto(blob)
  assert.equal(Buffer.from(decoded[7]).toString('utf8'), 'file:///p/test-project')
  assert.equal(extractWorkspaceFromBlob(blob), '/p/test-project')

  const blob1 = encField(1, 2, '.;file:///p/sub/repo.git')
  assert.equal(extractWorkspaceFromBlob(blob1), '/p/sub/repo.git')

  assert.equal(extractWorkspaceFromBlob(null), null)
  assert.equal(extractWorkspaceFromBlob(Buffer.from([])), null)
})

test('parseGeminiDb: extracts workspace, timestamps, tokens per model', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)')
  db.exec('CREATE TABLE steps (idx INT, metadata BLOB)')
  db.exec('CREATE TABLE gen_metadata (idx INT, data BLOB)')

  const blob = encField(7, 2, 'file:///p/gemini-app')
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', blob)

  const tsMsg1 = encField(1, 0, 1788700000)
  const tsMsg2 = encField(1, 0, 1788700060)
  db.prepare('INSERT INTO steps VALUES (?, ?)').run(0, encField(1, 2, tsMsg1))
  db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encField(1, 2, tsMsg2))

  const f4a = Buffer.concat([
    encField(2, 0, 1000),
    encField(5, 0, 300),
    encField(3, 0, 100),
    encField(9, 0, 40),
  ])
  const f1a = Buffer.concat([
    encField(19, 2, 'gemini-3.8-flash'),
    encField(4, 2, f4a),
  ])
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, encField(1, 2, f1a))

  const s = newFileState('gemini')
  parseGeminiDb(db, s)

  assert.equal(s.cwd, '/p/gemini-app')
  assert.equal(s.gemini.input, 1000)
  assert.equal(s.gemini.cachedInput, 300)
  assert.equal(s.gemini.output, 100)
  assert.equal(s.gemini.thinking, 40)
  assert.equal(s.activeSeconds, 60)
  assert.deepEqual(s.geminiByModel['gemini-3.8-flash'], {
    input: 1000,
    cachedInput: 300,
    output: 100,
    thinking: 40,
  })
})

test('aggregateUsage: byGeminiModel sums equal gemini token totals and are priced', () => {
  const entry = {
    tool: 'gemini',
    state: {
      tool: 'gemini',
      cwd: '/p/a',
      gemini: { input: 1e6, cachedInput: 2e6, output: 100e3, thinking: 40e3 },
      geminiByModel: {
        'gemini-3.8-flash': { input: 1e6, cachedInput: 2e6, output: 100e3, thinking: 40e3 },
      },
      firstTs: '2026-07-10T10:00:00Z',
      lastTs: '2026-07-10T10:10:00Z',
      activeSeconds: 600,
      sessions: 1,
    },
  }
  const agg = aggregateUsage({ files: { '/f/gem.db': entry } }, ['/p/a'])
  const proj = agg.projects['/p/a']
  assert.ok(proj)
  assert.equal(proj.sessions, 1)
  assert.equal(proj.tokens.geminiInput, 1e6)
  assert.equal(proj.tokens.geminiCachedInput, 2e6)
  assert.equal(proj.tokens.geminiOutput, 100e3)
  assert.equal(proj.tokens.geminiThinking, 40e3)
  assert.ok(Math.abs(proj.byGeminiModel['gemini-3.8-flash'].costUsd - 1.275) < 1e-6)
  assert.ok(Math.abs(proj.costUsd - 1.275) < 1e-6)
  assert.equal(proj.sessionList.length, 1)
  assert.equal(proj.sessionList[0].tool, 'gemini')
  assert.equal(proj.sessionList[0].model, 'gemini-3.8-flash')
  assert.ok(Math.abs(proj.sessionList[0].costUsd - 1.275) < 1e-6)
})

test('updateUsage: discovers and parses gemini conversation database', async () => {
  const w = await makeStores()
  const geminiDir = path.join(w.base, 'gemini-convos')
  await mkdir(geminiDir, { recursive: true })
  const dbPath = path.join(geminiDir, 'conv-1.db')

  try {
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)')
    db.exec('CREATE TABLE steps (idx INT, metadata BLOB)')
    db.exec('CREATE TABLE gen_metadata (idx INT, data BLOB)')

    const blob = encField(7, 2, 'file:///p/a')
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', blob)

    const tsMsg = encField(1, 0, 1788700000)
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(0, encField(1, 2, tsMsg))

    const f4 = Buffer.concat([
      encField(2, 0, 5000),
      encField(5, 0, 1000),
      encField(3, 0, 200),
      encField(9, 0, 50),
    ])
    const f1 = Buffer.concat([
      encField(19, 2, 'gemini-3.8-flash'),
      encField(4, 2, f4),
    ])
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, encField(1, 2, f1))
    db.close()

    const opts = {
      claudeDir: w.claudeDir,
      codexDir: w.codexDir,
      geminiDir,
      cacheFile: w.cacheFile,
      outFile: w.outFile,
      projectDirs: ['/p/a'],
    }
    const r1 = await updateUsage(opts)
    assert.equal(r1.filesParsed, 1)

    const r2 = await updateUsage(opts)
    assert.equal(r2.filesParsed, 0)
    assert.equal(r2.filesSkipped, 1)

    const out = JSON.parse(await readFile(w.outFile, 'utf8'))
    const proj = out.projects['/p/a']
    assert.ok(proj)
    assert.equal(proj.tokens.geminiInput, 5000)
    assert.equal(proj.tokens.geminiCachedInput, 1000)
    assert.equal(proj.tokens.geminiOutput, 200)
    assert.equal(proj.sessionList[0].tool, 'gemini')
  } finally {
    await rm(w.base, { recursive: true, force: true })
  }
})

test('codexBuckets copies per-model buckets and puts the uncovered remainder in unknown', () => {
  const st = { codex: { input: 100, cachedInput: 40, output: 10 }, codexByModel: { 'gpt-5.5': { input: 60, cachedInput: 40, output: 10 } } }
  const b = codexBuckets(st)
  assert.deepEqual(b['gpt-5.5'], { input: 60, cachedInput: 40, output: 10 })
  assert.deepEqual(b.unknown, { input: 40, cachedInput: 0, output: 0 })
  b['gpt-5.5'].input = 0
  assert.equal(st.codexByModel['gpt-5.5'].input, 60, 'state must not be mutated')
  assert.deepEqual(codexBuckets({ codex: { input: 5, cachedInput: 0, output: 1 } }), { unknown: { input: 5, cachedInput: 0, output: 1 } })
  assert.deepEqual(codexBuckets({ codex: null }), {})
})


test('aggregateUsage: sessionList tokensIn = uncached + cache read + cache write for every provider (#1)', () => {
  const claude = { tool: 'claude', state: { ...newFileState('claude'), cwd: '/p/a', lastTs: '2026-07-10T10:03:00Z',
    models: { 'claude-opus-4-8': { input: 10, output: 5, cacheRead: 1000, cacheWrite5m: 100, cacheWrite1h: 50 } } } }
  const codex = codexEntry({ lastTs: '2026-07-10T10:02:00Z', codex: { input: 500, cachedInput: 400, output: 7 },
    codexByModel: { 'gpt-5.3-codex': { input: 500, cachedInput: 400, output: 7 } } })
  const gemini = { tool: 'gemini', state: { ...newFileState('gemini'), cwd: '/p/a', lastTs: '2026-07-10T10:01:00Z',
    gemini: { input: 30, cachedInput: 300, output: 3, thinking: 0 },
    geminiByModel: { 'gemini-3.8-flash': { input: 30, cachedInput: 300, output: 3, thinking: 0 } } } }
  const p = aggregateUsage({ files: { '/f/c.jsonl': claude, '/f/x.jsonl': codex, '/f/g.db': gemini } }, ['/p/a']).projects['/p/a']
  const byTool = Object.fromEntries(p.sessionList.map(s => [s.tool, s]))
  assert.equal(byTool.claude.tokensIn, 10 + 1000 + 150) // cache read/write included, not just the uncached 10
  assert.equal(byTool.codex.tokensIn, 500)              // cached already inside input — not 900
  assert.equal(byTool.gemini.tokensIn, 330)
  assert.deepEqual([byTool.claude.tokensOut, byTool.codex.tokensOut, byTool.gemini.tokensOut], [5, 7, 3])
  // Ledger format unchanged: raw per-provider fields are still stored as-is.
  assert.equal(p.tokens.input, 10)
  assert.equal(p.tokens.codexInput, 500)
  assert.equal(p.tokens.codexCachedInput, 400)
})

const claudeAt = (cwd) => ({ tool: 'claude', state: { ...newFileState('claude'), cwd, sessions: 1, models: { 'claude-sonnet-5-5': { input: 10, output: 5, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } } } })

test('aggregateUsage maps a moved cwd to the new project dir (#11 path-moves)', () => {
  const cache = { files: { '/t/a.jsonl': claudeAt('/P/old/src') } }
  const agg = aggregateUsage(cache, ['/P/_Bizz/Acme/old'], [{ id: 'm', from: '/P/old', to: '/P/_Bizz/Acme/old', at: 'x' }])
  assert.ok(agg.projects['/P/_Bizz/Acme/old'])
  assert.equal(agg.unmatched.sessions, 0)
})

test('aggregateUsage without moves is unchanged', () => {
  const cache = { files: { '/t/a.jsonl': claudeAt('/P/x') } }
  assert.deepEqual(aggregateUsage(cache, ['/P/x']), aggregateUsage(cache, ['/P/x'], []))
})

test('updateUsage reads path-moves.json next to its cache file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'usage-moves-'))
  try {
    const claudeDir = path.join(dir, 'claude'); const slug = path.join(claudeDir, '-P-old')
    await mkdir(slug, { recursive: true })
    await writeFile(path.join(slug, 's.jsonl'), JSON.stringify({ type: 'assistant', cwd: '/P/old', timestamp: '2026-10-01T00:00:00Z', message: { id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 5 } } }) + '\n')
    await writeFile(path.join(dir, 'path-moves.json'), JSON.stringify({ version: 1, moves: [{ id: 'm', from: '/P/old', to: '/P/new', at: 'x' }] }))
    const outFile = path.join(dir, 'usage.json')
    await updateUsage({ claudeDir, codexDir: path.join(dir, 'none'), cacheFile: path.join(dir, 'usage-cache.json'), outFile, projectDirs: ['/P/new'] })
    const out = JSON.parse(await readFile(outFile, 'utf8'))
    assert.ok(out.projects['/P/new'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('runUsageExclusive: updateUsage meanwhile is a deferred no-op that writes nothing (#11)', async () => {
  const { runUsageExclusive } = await import('./usage.mjs')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'usage-excl-'))
  try {
    let release
    const gate = new Promise((r) => { release = r })
    const held = runUsageExclusive(async () => { await gate; return 'moved' })
    const r = await updateUsage({ claudeDir: dir, codexDir: dir, cacheFile: path.join(dir, 'c.json'), outFile: path.join(dir, 'u.json'), projectDirs: [] })
    assert.equal(r.deferred, true)
    await assert.rejects(readFile(path.join(dir, 'c.json')))
    release()
    assert.equal(await held, 'moved')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('aggregateUsage: a session started after the move at the old path is not aliased (#11 review I-1)', () => {
  const late = claudeAt('/P/old'); late.state.firstTs = '2026-11-01T00:00:00Z'
  const early = claudeAt('/P/old'); early.state.firstTs = '2026-09-01T00:00:00Z'
  const agg = aggregateUsage({ files: { '/t/a.jsonl': early, '/t/b.jsonl': late } }, ['/P/old', '/P/new'], [{ id: 'm', from: '/P/old', to: '/P/new', at: '2026-10-05T00:00:00Z' }])
  assert.equal(agg.projects['/P/new'].sessions, 1)
  assert.equal(agg.projects['/P/old'].sessions, 1)
})

test('runUsageExclusive callers never overlap (#11 review I-5)', async () => {
  const { runUsageExclusive } = await import('./usage.mjs')
  const log = []
  let release
  const gate = new Promise((r) => { release = r })
  const a = runUsageExclusive(async () => { log.push('a:start'); await gate; log.push('a:end') })
  const b = runUsageExclusive(async () => { log.push('b') })
  const c = runUsageExclusive(async () => { log.push('c') })
  await new Promise((r) => setTimeout(r, 10))
  release()
  await Promise.all([a, b, c])
  assert.deepEqual(log, ['a:start', 'a:end', 'b', 'c'])
})

// ── A message counts once (TRI-STOW-0003) ───────────────────────────────────
const msgLine = (id, out, over = {}) => JSON.stringify({
  type: 'assistant', timestamp: over.ts ?? '2026-07-10T10:00:00Z', cwd: '/p/a', requestId: `req-${id}`,
  message: { id, model: 'claude-fable-5', usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 7 } } },
}) + '\n'
const optsOf = (w, over = {}) => ({ claudeDir: w.claudeDir, codexDir: w.codexDir, cacheFile: w.cacheFile, outFile: w.outFile, projectDirs: ['/p/a'], ...over })
const projectOf = async (w) => JSON.parse(await readFile(w.outFile, 'utf8')).projects['/p/a']

test('parseClaudeLines: lines of one message count once, with its final output tokens', () => {
  const s = newFileState('claude')
  parseClaudeLines([msgLine('m1', 1), msgLine('m1', 50), msgLine('m1', 50), msgLine('m2', 5), msgLine('m1', 50)], s)
  assert.deepEqual(s.models['claude-fable-5'], { input: 20, output: 55, cacheRead: 200, cacheWrite5m: 14, cacheWrite1h: 0 })
})

test('parseClaudeLines: a message split across two tail-parses (state through JSON) counts once', () => {
  const s = newFileState('claude')
  parseClaudeLines([msgLine('m1', 1)], s)
  const resumed = JSON.parse(JSON.stringify(s))
  parseClaudeLines([msgLine('m1', 50), msgLine('m2', 5)], resumed)
  assert.equal(resumed.models['claude-fable-5'].output, 55)
  assert.equal(resumed.models['claude-fable-5'].input, 20)
})

test('updateUsage: history copied into a resumed transcript counts once, also after the original is deleted', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, msgLine('m1', 100))
    await updateUsage(optsOf(w))
    await rm(w.claudeSession)
    await writeFile(path.join(w.claudeDir, '-p-a', 's2.jsonl'), msgLine('m1', 100) + msgLine('m2', 5))
    await updateUsage(optsOf(w))
    assert.equal((await projectOf(w)).tokens.output, 105)
    await updateUsage(optsOf(w, { rebuild: true }))
    assert.equal((await projectOf(w)).tokens.output, 105)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: a file rewritten with the same history does not count it again', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, msgLine('m1', 100))
    await updateUsage(optsOf(w))
    await writeFile(w.claudeSession, JSON.stringify({ type: 'summary', cwd: '/p/a' }) + '\n' + msgLine('m1', 100) + msgLine('m2', 5))
    await updateUsage(optsOf(w))
    assert.equal((await projectOf(w)).tokens.output, 105)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: a cache from before message dedup is re-parsed once', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, msgLine('m1', 100) + msgLine('m1', 100))
    await updateUsage(optsOf(w))
    const cache = JSON.parse(await readFile(w.cacheFile, 'utf8'))
    const st = cache.files[w.claudeSession].state
    delete st.messages; delete st.lastMessage
    st.models['claude-fable-5'].output = 200
    await writeFile(w.cacheFile, JSON.stringify(cache))
    assert.equal((await updateUsage(optsOf(w))).filesParsed, 1)
    assert.equal((await projectOf(w)).tokens.output, 100)
    assert.equal((await updateUsage(optsOf(w))).filesParsed, 0)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: nested agents add tokens and cost to their session, not sessions', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, msgLine('m1', 100))
    const nested = path.join(w.claudeDir, '-p-a', 's1', 'subagents', 'workflows', 'wf_1')
    await mkdir(nested, { recursive: true })
    await writeFile(path.join(nested, '..', '..', 'agent-a.jsonl'), msgLine('a1', 30))
    await writeFile(path.join(nested, 'agent-b.jsonl'), msgLine('b1', 3))
    await updateUsage(optsOf(w))
    const p = await projectOf(w)
    assert.equal(p.sessions, 1)
    assert.equal(p.tokens.output, 133)
    assert.equal(p.sessionList.length, 1)
    assert.equal(p.sessionList[0].tokensOut, 133)
    assert.ok(Math.abs(p.sessionList[0].costUsd - p.costUsd) < 1e-9)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})

test('updateUsage: an mtime as the other runtime reports it is not a change', async () => {
  const w = await makeStores()
  try {
    await writeFile(w.claudeSession, msgLine('m1', 100))
    await updateUsage(optsOf(w))
    const cache = JSON.parse(await readFile(w.cacheFile, 'utf8'))
    cache.files[w.claudeSession].mtimeMs -= 1
    await writeFile(w.cacheFile, JSON.stringify(cache))
    assert.equal((await updateUsage(optsOf(w))).filesParsed, 0)
  } finally { await rm(w.base, { recursive: true, force: true }) }
})
