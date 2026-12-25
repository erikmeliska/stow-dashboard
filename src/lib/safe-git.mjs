import simpleGit from 'simple-git'

/**
 * Scanned folders may come from anywhere (an unpacked archive, a copied disk),
 * and a repo's own .git/config can name programs that read-only git commands
 * run: the fsmonitor hook on `status`, gpg on `log`. The scan and refresh reach
 * new folders without anyone opening them, so those settings are overridden.
 * Not covered: `filter.<name>.clean`, which git can't switch off as a whole and
 * git-lfs needs.
 */
const SAFE_CONFIG = ['core.fsmonitor=false', 'safe.bareRepository=explicit', 'log.showSignature=false']

/** Goes in front of the subcommand: `git ...SAFE_GIT_ARGS status`. */
export const SAFE_GIT_ARGS = SAFE_CONFIG.flatMap(c => ['-c', c])

export const safeGit = (baseDir) => simpleGit({ baseDir, config: SAFE_CONFIG })
