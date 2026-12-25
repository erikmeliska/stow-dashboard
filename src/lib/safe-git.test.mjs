import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { safeGit } from './safe-git.mjs'
import { gitTreeSignature, readGitStatus } from './git-status.mjs'

test("a scanned repo's fsmonitor hook never runs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'safe-git-'))
  try {
    const marker = path.join(dir, 'ran')
    const hook = path.join(dir, 'hook.sh')
    const repo = path.join(dir, 'repo')
    await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    execFileSync('git', ['init', '-q', repo])
    await writeFile(path.join(repo, 'a.txt'), 'a')
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', hook])

    assert.equal((await safeGit(repo).status()).files.length, 1)
    assert.ok(await readGitStatus(repo))
    await gitTreeSignature(repo)
    assert.equal(existsSync(marker), false)

    // The setup does fire without the override.
    execFileSync('git', ['-C', repo, 'status'], { stdio: 'ignore' })
    assert.equal(existsSync(marker), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
