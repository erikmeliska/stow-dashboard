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

/**
 * Overrides that switch off every clean/process filter, the user's global ones
 * included: git-lfs reads the repo's config with a parser of its own, where
 * lfs.extension.* names programs, so it can't be let loose on an untrusted repo
 * either. The price: an LFS file whose timestamp changed shows as modified.
 * `listing` is `git config --list -z` as bytes. Passed on as key/value pairs,
 * since a filter name may contain the `=` that `-c` splits on.
 */
export function filterOverrides(listing) {
  const names = new Set()
  for (const raw of Buffer.from(listing).toString('latin1').split('\0')) {
    if (!raw.startsWith('filter.')) continue
    // Throws on a name that isn't UTF-8: Node can't pass it on unchanged, so
    // the override would miss it.
    const key = utf8.decode(Buffer.from(raw.split('\n', 1)[0], 'latin1'))
    names.add(key.slice(0, key.lastIndexOf('.')))
  }
  return [...names].flatMap(name => [
    [`${name}.clean`, ''], [`${name}.smudge`, ''], [`${name}.process`, ''], [`${name}.required`, 'false'],
  ])
}

/** Throws when the repo's config can't be read safely: then git must not run there. */
export async function safeGitEnv(dir) {
  let listing = ''
  if (existsSync(dir)) {
    ({ stdout: listing } = await execFileAsync('git', ['-C', dir, 'config', '--list', '-z'],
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
