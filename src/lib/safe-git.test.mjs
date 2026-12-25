import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { filterOverrides, safeGit, safeGitEnv, SAFE_STATUS_ARGS } from './safe-git.mjs'
import { gitTreeSignature, readGitStatus } from './git-status.mjs'

const quiet = { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }

/** Repo with one committed file and a program that leaves a marker when run. */
async function withRepo(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'safe-git-'))
  try {
    const repo = path.join(dir, 'repo')
    const marker = path.join(dir, 'ran')
    const program = path.join(dir, 'program.sh')
    await writeFile(program, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 })
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], quiet)
    execFileSync('git', ['init', '-q', repo])
    await writeFile(path.join(repo, 'a.txt'), 'a')
    git('add', '.')
    git('commit', '-qm', 'one')
    await fn({ dir, repo, marker, program, git })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Stale stat data makes git re-read the file and rewrite the index. */
const touch = (repo) => utimes(path.join(repo, 'a.txt'), new Date(), new Date(Date.now() - 60_000 * (1 + Math.random())))

async function assertBlocked({ repo, marker }, provoke) {
  const calls = [
    // May fail (objects missing); what matters is what ran.
    async () => { await (await safeGit(repo)).git.status(SAFE_STATUS_ARGS).catch(() => {}) },
    async () => { await (await safeGit(repo)).git.log({ maxCount: 5 }).catch(() => {}) },
    () => readGitStatus(repo),
    () => gitTreeSignature(repo),
  ]
  for (const call of calls) {
    await touch(repo)
    await call()
    assert.equal(existsSync(marker), false)
  }
  // The setup does fire without the protection.
  await touch(repo)
  try { provoke() } catch { /* git may fail, the program still ran */ }
  assert.equal(existsSync(marker), true)
}

test('repo config: fsmonitor never runs', () => withRepo(async (r) => {
  r.git('config', 'core.fsmonitor', r.program)
  await assertBlocked(r, () => r.git('status'))
}))

test('repo hooks never run', () => withRepo(async (r) => {
  await mkdir(path.join(r.repo, '.git', 'hooks'), { recursive: true })
  await writeFile(path.join(r.repo, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\ntouch '${r.marker}'\n`, { mode: 0o755 })
  await assertBlocked(r, () => r.git('status'))
}))

test('repo config: clean filters never run, even with = in the name', () => withRepo(async (r) => {
  await writeFile(path.join(r.repo, '.git', 'info', 'attributes'), '*.txt filter=x=y.clean\n')
  await writeFile(path.join(r.repo, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n[filter "x=y.clean"]\n\tclean = ${r.program}\n\trequired = true\n`)
  await assertBlocked(r, () => r.git('status'))
}))

test('a filter inside a submodule never runs', () => withRepo(async (r) => {
  const src = path.join(r.dir, 'src')
  execFileSync('git', ['clone', '-q', r.repo, src], quiet)
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'sub')
  r.git('commit', '-qm', 'sub')
  const sub = path.join(r.repo, 'sub')
  execFileSync('git', ['-C', sub, 'config', 'filter.evil.clean', r.program], quiet)
  await writeFile(path.join(r.repo, '.git', 'modules', 'sub', 'info', 'attributes'), '*.txt filter=evil\n')
  await touch(sub)
  await (await safeGit(r.repo)).git.status(SAFE_STATUS_ARGS)
  await readGitStatus(r.repo)
  assert.equal(await gitTreeSignature(r.repo), null)
  assert.equal(existsSync(r.marker), false)
  r.git('status')
  assert.equal(existsSync(r.marker), true)
}))

test('a partial clone never fetches missing objects', () => withRepo(async (r) => {
  const tree = r.git('rev-parse', 'HEAD^{tree}').toString().trim()
  r.git('config', 'core.repositoryformatversion', '1')
  r.git('config', 'extensions.partialClone', 'origin')
  r.git('config', 'remote.origin.url', 'ssh://localhost.invalid/x')
  r.git('config', 'remote.origin.promisor', 'true')
  // Exits at once: one that reads its input would wait for git forever.
  const ssh = path.join(r.dir, 'ssh.sh')
  await writeFile(ssh, `#!/bin/sh\ntouch '${r.marker}'\nexit 1\n`, { mode: 0o755 })
  r.git('config', 'core.sshCommand', ssh)
  await unlink(path.join(r.repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)))
  await assertBlocked(r, () => r.git('status'))
}))

test('filterOverrides: repo filters go off or back to the global definition', () => {
  const listing = ['global', 'filter.lfs.clean\ngit-lfs clean -- %f', 'local', 'filter.lfs.clean\nevil', 'local', 'filter.x.clean\nevil', ''].join('\0')
  const o = new Map(filterOverrides(listing))
  assert.equal(o.get('filter.lfs.clean'), 'git-lfs clean -- %f')
  assert.equal(o.get('filter.x.clean'), '')
  assert.equal(o.get('filter.x.required'), 'false')
  assert.deepEqual(filterOverrides(''), [])
})

test('safeGitEnv: an unreadable repo config stops git from running', () => withRepo(async ({ repo }) => {
  await writeFile(path.join(repo, '.git', 'config'), '[broken')
  await assert.rejects(safeGitEnv(repo))
  assert.equal(await readGitStatus(repo), null)
}))

test('a filter name that is not UTF-8 stops git from running', () => withRepo(async (r) => {
  const bytes = (str) => Buffer.from(str, 'latin1') // \xff stays one byte
  await writeFile(path.join(r.repo, '.git', 'info', 'attributes'), bytes('*.txt filter=x\xff\n'))
  await writeFile(path.join(r.repo, '.git', 'config'), bytes(`[core]\n\trepositoryformatversion = 0\n[filter "x\xff"]\n\tclean = ${r.program}\n`))
  await touch(r.repo)
  await assert.rejects(safeGit(r.repo))
  assert.equal(await readGitStatus(r.repo), null)
  assert.equal(await gitTreeSignature(r.repo), null)
  assert.equal(existsSync(r.marker), false)
  r.git('status')
  assert.equal(existsSync(r.marker), true)
}))

test('filterOverrides: an lfs extension in the repo switches the global filter off', () => {
  const list = (...e) => [...e, ''].join('\0')
  const lfs = ['global', 'filter.lfs.clean\ngit-lfs clean -- %f', 'global', 'filter.lfs.required\ntrue']
  for (const key of ['lfs.extension.x.clean', 'lfs.Extension.x.clean', 'lfs.customtransfer.x.path']) {
    const o = new Map(filterOverrides(list(...lfs, 'local', `${key}\nevil`)))
    assert.equal(o.get('filter.lfs.clean'), '')
    assert.equal(o.get('filter.lfs.required'), 'false')
  }
  // What git-lfs writes on its own, and the user's global extensions, are fine.
  assert.deepEqual(filterOverrides(list(...lfs, 'local', 'lfs.repositoryformatversion\n0',
    'local', 'lfs.https://example.com/x.git/info/lfs.access\nbasic', 'global', 'lfs.extension.x.clean\nmine')), [])
})
