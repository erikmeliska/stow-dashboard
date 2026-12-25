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

/**
 * Overrides for the clean/process filters the repo itself defines: back to the
 * user's own global definition (git-lfs), else off. Passed as key/value pairs,
 * since a filter name may contain the `=` that `-c` splits on.
 */
export function filterOverrides(listing) {
  const global = new Map()
  const local = new Set()
  const tokens = String(listing).split('\0')
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [scope, entry] = [tokens[i], tokens[i + 1]]
    const nl = entry.indexOf('\n')
    const key = nl < 0 ? entry : entry.slice(0, nl)
    if (scope === 'local' || scope === 'worktree') local.add(key.slice(0, key.lastIndexOf('.')))
    else global.set(key, nl < 0 ? 'true' : entry.slice(nl + 1))
  }
  return [...local].flatMap(name => [
    [`${name}.clean`, global.get(`${name}.clean`) ?? ''],
    [`${name}.smudge`, global.get(`${name}.smudge`) ?? ''],
    [`${name}.process`, global.get(`${name}.process`) ?? ''],
    [`${name}.required`, global.get(`${name}.required`) ?? 'false'],
  ])
}

/** Throws when the repo's config can't be read: then git must not run there. */
export async function safeGitEnv(dir) {
  let listing = ''
  if (existsSync(dir)) {
    try {
      ({ stdout: listing } = await execFileAsync('git',
        ['-C', dir, 'config', '--show-scope', '-z', '--get-regexp', '^filter\\.'], { timeout: 10_000 }))
    } catch (e) {
      if (e?.code !== 1) throw e // 1 = no filter defined anywhere
    }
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
