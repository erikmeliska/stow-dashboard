import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import simpleGit from 'simple-git'

const execFileAsync = promisify(execFile)

/**
 * Scanned folders may come from anywhere (an unpacked archive, a copied disk),
 * and a repo's own .git can name programs that read-only git commands run. The
 * scan and the refresh reach new folders without anyone opening them, so every
 * `status`/`log` on a project runs in this environment. Config passed through
 * the environment wins over the repo's files.
 */
const CONFIG = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'], // status may refresh the index → post-index-change
  ['log.showSignature', 'false'], // gpg.program
  ['safe.bareRepository', 'explicit'],
]
const ENV = {
  GIT_OPTIONAL_LOCKS: '0',
  // A partial clone fetches missing objects through core.sshCommand & co.
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
}

/**
 * `status` options that go with it: git would otherwise run a status inside
 * each submodule, whose own filters are not neutralised here. A submodule on
 * another commit is still reported, uncommitted files inside it are not.
 */
export const SAFE_STATUS_ARGS = ['--ignore-submodules=dirty']

const utf8 = new TextDecoder('utf-8', { fatal: true })

// What git-lfs itself writes into a repo. Anything else there, above all
// lfs.extension.*, can name a program that the clean filter then runs.
const HARMLESS_LFS = /^lfs\.(repositoryformatversion|(.+\.)?(access|locksverify))$/i

/**
 * Overrides that switch off the clean/process filters the repo itself defines;
 * one that also exists globally (git-lfs) goes back to the user's definition.
 * With suspicious lfs settings in the repo the global filters go off too.
 * `listing` is `git config --list --show-scope -z` as bytes. Passed on as
 * key/value pairs, since a filter name may contain the `=` that `-c` splits on.
 */
export function filterOverrides(listing) {
  const global = new Map()
  const names = new Set()
  let trustGlobal = true
  const tokens = Buffer.from(listing).toString('latin1').split('\0')
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (!/^(filter|lfs)\./i.test(tokens[i + 1])) continue
    // Throws on a name that isn't UTF-8: Node can't pass it on unchanged, so
    // the override would miss it.
    const entry = utf8.decode(Buffer.from(tokens[i + 1], 'latin1'))
    const fromRepo = tokens[i] === 'local' || tokens[i] === 'worktree'
    const nl = entry.indexOf('\n')
    const key = nl < 0 ? entry : entry.slice(0, nl)
    if (key.startsWith('filter.')) {
      if (fromRepo) names.add(key.slice(0, key.lastIndexOf('.')))
      else global.set(key, nl < 0 ? 'true' : entry.slice(nl + 1))
    } else if (fromRepo && !HARMLESS_LFS.test(key)) {
      trustGlobal = false
    }
  }
  if (!trustGlobal) {
    for (const key of global.keys()) names.add(key.slice(0, key.lastIndexOf('.')))
    global.clear()
  }
  return [...names].flatMap(name => [
    ...['clean', 'smudge', 'process'].map(k => [`${name}.${k}`, global.get(`${name}.${k}`) ?? '']),
    [`${name}.required`, global.get(`${name}.required`) ?? 'false'],
  ])
}

/** Throws when the repo's config can't be read safely: then git must not run there. */
export async function safeGitEnv(dir) {
  let listing = ''
  if (existsSync(dir)) {
    ({ stdout: listing } = await execFileAsync('git', ['-C', dir, 'config', '--list', '--show-scope', '-z'],
      { timeout: 10_000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' }))
  }
  const env = { ...process.env, ...ENV }
  let n = Number(env.GIT_CONFIG_COUNT) || 0
  for (const [key, value] of [...CONFIG, ...filterOverrides(listing)]) {
    env[`GIT_CONFIG_KEY_${n}`] = key
    env[`GIT_CONFIG_VALUE_${n}`] = value
    n++
  }
  env.GIT_CONFIG_COUNT = String(n)
  return env
}

/** simple-git for a scanned folder; call `status(SAFE_STATUS_ARGS)` on it. */
export const safeGit = async (baseDir) => {
  const env = await safeGitEnv(baseDir)
  // Not returned bare: simple-git instances are thenable.
  return { git: simpleGit(baseDir).env(env) }
}
