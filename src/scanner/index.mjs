import fs from 'fs/promises'
import { existsSync } from 'fs'
import path from 'path'
import crypto from 'crypto'
import { setTimeout } from 'node:timers'
import { execFile } from 'child_process'
import { safeGit, SAFE_STATUS_ARGS } from '../lib/safe-git.mjs'
import dotenv from 'dotenv'
import ignore from 'ignore'
import { isMetaDocPath } from '../lib/distill.mjs'
import { Semaphore } from '../lib/semaphore.mjs'
import { resolveLocations, LOCATION_CONCURRENCY } from '../lib/checkout-location.mjs'
import { ensureStowFile } from '../lib/stow-project-file.mjs'
import { stowRoots, assignIdentities, carryForwardMoved } from '../lib/checkout-merge.mjs'
import { stowHomeOf } from '../lib/registry/identity.mjs'
import { withLedgerLock, writeFileAtomic } from '../lib/ledger-lock.mjs'
import { gitTreeSignature } from '../lib/git-status.mjs'

/**
 * Where scc lives. The desktop app launched from the Dock gets macOS's minimal
 * GUI PATH (no Homebrew), so a bare `scc` fails with ENOENT there and every
 * project ends up with `scc: null` (no Lines / Value columns), while the same
 * scan from a terminal works. Resolution: SCC_BIN env → first existing
 * well-known path → bare name on PATH.
 */
export function resolveSccBin(env = process.env, exists = existsSync) {
    if (env.SCC_BIN) return env.SCC_BIN
    return ['/opt/homebrew/bin/scc', '/usr/local/bin/scc'].find(p => exists(p)) || 'scc'
}

export const DEFAULT_IGNORE_PATTERNS = [
    '.git', '.stow', 'node_modules', 'venv', '.venv',
    '__pycache__', '.pytest_cache', 'build', 'dist',
    'python3.7', 'python3.8', 'python3.9', 'python3.10',
    'python3.11', 'python3.12', '.next', 'vendor'
]

// Strong indicators: manifest/doc files that define a real project
export const STRONG_PROJECT_INDICATORS = new Set([
    'package.json',
    'requirements.txt',
    'pyproject.toml',
    'composer.json',
    'build.gradle',
    'pom.xml',
    'README.md'
])

// Weak indicators: present in projects but also in group/parent directories
export const WEAK_PROJECT_INDICATORS = new Set([
    '.git'
])

const CONCURRENCY = 8

// Bounds concurrent fs.readdir/fs.stat calls made by the recursive tree
// walkers below (walkFileTree, getLatestMtime). Those walkers recurse with
// unbounded-concurrency `Promise.all` fan-out: every subdirectory and every
// file in flight at once, with no cap. Under plain Node this is masked by
// libuv's own threadpool (which serializes blocking fs syscalls to a handful
// of worker threads), but the shipped Deno desktop shell runs this code
// in-process under Deno's Node-compat fs layer, which does NOT throttle it
// the same way — a large tree (e.g. one with node_modules, which
// walkFileTree still walks for lib-size) can open hundreds of concurrent
// file descriptors. GUI-launched macOS apps get a soft RLIMIT_NOFILE of
// only 256 (vs. ~1e6 in a terminal), so this can blow the cap and crash a
// concurrent `git` spawn (simple-git) with EMFILE. A tiny semaphore keeps
// the *actual* fs operation count bounded regardless of tree size; queued
// (not-yet-acquired) calls just hold a resolver callback, not a file
// descriptor, so they add no FD pressure while waiting.
export const FS_CONCURRENCY = 48

export { Semaphore }

const fsLimiter = new Semaphore(FS_CONCURRENCY)
const limitedReaddir = (dir, options) => fsLimiter.run(() => fs.readdir(dir, options))
const limitedStat = (filePath) => fsLimiter.run(() => fs.stat(filePath))

// File-descriptor exhaustion (EMFILE/ENFILE) and transient EAGAIN are the
// failures the desktop shell's 256-fd cap produces under scan load. They are
// recoverable: retry with exponential backoff so a momentarily-full fd table
// does not silently drop a whole subtree from discovery.
const RETRYABLE = new Set(['EMFILE', 'ENFILE', 'EAGAIN'])

export async function withFdRetry(fn, retries = 3) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn()
        } catch (err) {
            if (!RETRYABLE.has(err?.code) || attempt >= retries) throw err
            await new Promise(r => setTimeout(r, 50 * 2 ** attempt))
        }
    }
}

// Bounded + fd-retrying readdir for the discovery walk (discoverProjects /
// classifySubDirs). Only the readdir I/O is wrapped — the recursive fan-out
// happens outside the semaphore, so no slot is ever held across recursion
// (which would risk deadlock).
const discoverReaddir = (dir) =>
    fsLimiter.run(() => withFdRetry(() => fs.readdir(dir, { withFileTypes: true })))

async function dirSize(directory) {
    let entries
    try {
        entries = await limitedReaddir(directory, { withFileTypes: true })
    } catch {
        return 0
    }
    const sizes = await Promise.all(entries.map(entry => {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) return dirSize(fullPath)
        if (!entry.isFile() || entry.name === '.project_meta.json') return 0
        return limitedStat(fullPath).then(st => st.size).catch(() => 0)
    }))
    return sizes.reduce((a, b) => a + b, 0)
}

export class ProjectScanner {
    constructor(options = {}) {
        this.scanRoots = options.scanRoots || []
        this.ignorePatterns = options.ignorePatterns || DEFAULT_IGNORE_PATTERNS
        this.syncFile = options.syncFile || null
        this.forceUpdate = options.forceUpdate || false
        this.onProgress = options.onProgress || (() => {})
        this.existingProjectsCache = new Map()
        this.exec = options.exec // undefined → each module's execFile default
        this.treeSignatures = new Map() // checkout root → Promise<signature|null>, one scan
        this.pendingLibs = new Map() // directory → { dirs, bytes } for measureLibs()
    }

    isIgnored(filePath) {
        const normalized = filePath.toLowerCase().replace(/\\/g, '/')
        const withSlashes = `/${normalized}/`

        for (const pattern of this.ignorePatterns) {
            if (withSlashes.includes(`/${pattern.toLowerCase()}/`)) {
                return true
            }
        }
        return false
    }

    // Classify a directory based on its already-read entry names
    classifyDirectory(entryNames) {
        const nameSet = new Set(entryNames)
        const hasStrong = [...STRONG_PROJECT_INDICATORS].some(i => nameSet.has(i))
        const hasWeak = [...WEAK_PROJECT_INDICATORS].some(i => nameSet.has(i))
        return { isProject: hasStrong || hasWeak, isStrong: hasStrong, hasGit: nameSet.has('.git') }
    }

    // Load .gitignore from a directory and return an ignore filter
    async loadGitignore(directory) {
        const ig = ignore()
        try {
            const content = await fs.readFile(path.join(directory, '.gitignore'), 'utf-8')
            ig.add(content)
        } catch {
            // No .gitignore
        }
        return ig
    }

    async getSccData(directory) {
        try {
            const output = await new Promise((resolve, reject) => {
                execFile(resolveSccBin(), ['--format', 'json2', '--no-gen', directory], {
                    timeout: 30000,
                    maxBuffer: 10 * 1024 * 1024
                }, (err, stdout) => {
                    if (err) return reject(err)
                    resolve(stdout)
                })
            })

            const data = JSON.parse(output)
            const languages = (data.languageSummary || [])
                .filter(l => l.Code > 0)
                .sort((a, b) => b.Code - a.Code)
                .map(l => ({
                    name: l.Name,
                    files: l.Count,
                    lines: l.Lines,
                    code: l.Code,
                    comment: l.Comment,
                    blank: l.Blank,
                    complexity: l.Complexity,
                }))

            const totalFiles = languages.reduce((s, l) => s + l.files, 0)
            const totalLines = languages.reduce((s, l) => s + l.lines, 0)
            const totalCode = languages.reduce((s, l) => s + l.code, 0)
            const totalComment = languages.reduce((s, l) => s + l.comment, 0)
            const totalBlank = languages.reduce((s, l) => s + l.blank, 0)
            const totalComplexity = languages.reduce((s, l) => s + l.complexity, 0)

            return {
                languages,
                total_files: totalFiles,
                total_lines: totalLines,
                total_code: totalCode,
                total_comment: totalComment,
                total_blank: totalBlank,
                total_complexity: totalComplexity,
                estimated_cost: Math.round(data.estimatedCost || 0),
                estimated_schedule_months: Math.round((data.estimatedScheduleMonths || 0) * 10) / 10,
                estimated_people: Math.round((data.estimatedPeople || 0) * 10) / 10,
            }
        } catch {
            return null
        }
    }

    async getGitInfo(repoPath) {
        try {
            const { git } = await safeGit(repoPath)

            const isRepo = await git.checkIsRepo()
            if (!isRepo) {
                return { git_detected: false }
            }

            // Run independent git commands in parallel
            const [configResults, log, remotes, status] = await Promise.all([
                Promise.all([
                    git.getConfig('user.name').then(r => r.value || 'Unknown').catch(() => 'Unknown'),
                    git.getConfig('user.email').then(r => r.value || 'Unknown').catch(() => 'Unknown')
                ]),
                git.log({ maxCount: 1000 }),
                git.getRemotes(true),
                git.status(SAFE_STATUS_ARGS).catch(() => null)
            ])

            const [currentUser, currentEmail] = configResults
            const allCommits = log.all || []
            const totalCommits = allCommits.length

            const userCommits = allCommits.filter(c =>
                c.author_name === currentUser || c.author_email === currentEmail
            ).length

            const firstCommit = allCommits[allCommits.length - 1]
            const lastCommit = allCommits[0]

            const userCommitsList = allCommits.filter(c =>
                c.author_name === currentUser || c.author_email === currentEmail
            )
            const lastUserCommit = userCommitsList[0]

            const remoteUrls = remotes.map(r => r.refs?.fetch || r.refs?.push || '').filter(Boolean)

            return {
                project_created: firstCommit?.date || null,
                // HEAD at scan time — the refresh cycle compares against this to
                // decide whether a repo needs the full commit walk again.
                head_sha: lastCommit?.hash || null,
                current_user: currentUser,
                current_email: currentEmail,
                total_commits: totalCommits,
                user_commits: userCommits,
                last_total_commit_date: lastCommit?.date || null,
                last_user_commit_date: lastUserCommit?.date || null,
                remotes: remoteUrls,
                current_branch: status?.current || 'unknown',
                ahead: status?.ahead || 0,
                behind: status?.behind || 0,
                has_remote_tracking: status?.tracking !== null,
                uncommitted_changes: status?.files?.length || 0,
                is_clean: status?.isClean() ?? true,
                git_detected: true
            }
        } catch (error) {
            return {
                git_error: error.message,
                git_detected: false
            }
        }
    }

    async loadExistingCache() {
        if (!this.syncFile) return

        try {
            const content = await fs.readFile(this.syncFile, 'utf-8')
            const lines = content.trim().split('\n').filter(l => l.trim())

            for (const line of lines) {
                try {
                    const project = JSON.parse(line)
                    if (project.directory) {
                        this.existingProjectsCache.set(project.directory, project)
                    }
                } catch {
                    // Skip invalid lines
                }
            }

            this.onProgress({ type: 'cache_loaded', count: this.existingProjectsCache.size })
        } catch {
            this.onProgress({ type: 'cache_empty' })
        }
    }

    // Single combined file tree walk: timestamps + sizes + file types.
    // `libs: false` doesn't descend into ignored directories (node_modules, .git,
    // build output — most of the files on disk) but returns them as `libDirs`.
    async walkFileTree(directory, { libs = true } = {}) {
        const libDirs = []
        let latestContentMtime = 0
        let latestAtime = 0
        let latestMtime = 0
        let latestCodeMtime = 0
        let contentSizeBytes = 0
        let libsSizeBytes = 0
        const fileTypes = {}

        const scanDir = async (dir, isLibPath = false) => {
            let entries
            try {
                entries = await limitedReaddir(dir, { withFileTypes: true })
            } catch {
                return
            }

            const promises = []

            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name)
                if (entry.name === '.project_meta.json') continue

                const isIgnoredPath = this.isIgnored(fullPath)

                if (entry.isDirectory()) {
                    if (!isIgnoredPath) {
                        promises.push(scanDir(fullPath, isLibPath))
                    } else if (!libs) {
                        libDirs.push(fullPath)
                    } else {
                        // Still walk ignored dirs for lib size calculation
                        promises.push(scanDir(fullPath, true))
                    }
                } else if (entry.isFile()) {
                    promises.push(
                        limitedStat(fullPath).then(stat => {
                            latestAtime = Math.max(latestAtime, stat.atimeMs)
                            latestMtime = Math.max(latestMtime, stat.mtimeMs)

                            if (isLibPath || isIgnoredPath) {
                                libsSizeBytes += stat.size
                            } else {
                                contentSizeBytes += stat.size
                                latestContentMtime = Math.max(latestContentMtime, stat.mtimeMs)
                                const ext = path.extname(entry.name) || 'no_extension'
                                fileTypes[ext] = (fileTypes[ext] || 0) + 1
                                // Code-activity date: content files only, meta-docs excluded
                                const relPath = path.relative(directory, fullPath)
                                if (!isMetaDocPath(relPath)) {
                                    latestCodeMtime = Math.max(latestCodeMtime, stat.mtimeMs)
                                }
                            }
                        }).catch(() => {})
                    )
                }
            }

            await Promise.all(promises)
        }

        await scanDir(directory)
        return { latestAtime, latestMtime, latestContentMtime, latestCodeMtime, contentSizeBytes, libsSizeBytes, fileTypes, libDirs }
    }

    // Lightweight: only get latest mtime for cache check (skips ignored dirs entirely)
    async getLatestMtime(directory) {
        let latestMtime = 0

        const scanDir = async (dir) => {
            let entries
            try {
                entries = await limitedReaddir(dir, { withFileTypes: true })
            } catch {
                return
            }

            const promises = []

            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name)
                if (this.isIgnored(fullPath) || entry.name === '.project_meta.json') continue

                if (entry.isDirectory()) {
                    promises.push(scanDir(fullPath))
                } else if (entry.isFile()) {
                    promises.push(
                        limitedStat(fullPath).then(stat => {
                            latestMtime = Math.max(latestMtime, stat.mtimeMs)
                        }).catch(() => {})
                    )
                }
            }

            await Promise.all(promises)
        }

        await scanDir(directory)
        return latestMtime
    }

    async extractProjectMetadata(directory, treeData = null) {
        const { latestAtime, latestContentMtime, latestCodeMtime, contentSizeBytes, libsSizeBytes: looseLibBytes, fileTypes, libDirs } =
            treeData || await this.walkFileTree(directory, { libs: false })
        // Library sizes are measured after the scan (measureLibs); until then
        // the row keeps the last known number.
        this.pendingLibs.set(directory, { dirs: libDirs, bytes: looseLibBytes })
        const libsSizeBytes = this.existingProjectsCache.get(directory)?.libs_size_bytes ?? looseLibBytes

        // Get creation time + read project files in parallel
        const [dirStat, packageData, reqContent, readmeContent] = await Promise.all([
            fs.stat(directory).catch(() => null),
            fs.readFile(path.join(directory, 'package.json'), 'utf-8')
                .then(c => JSON.parse(c)).catch(() => null),
            fs.readFile(path.join(directory, 'requirements.txt'), 'utf-8').catch(() => null),
            fs.readFile(path.join(directory, 'README.md'), 'utf-8').catch(() => null)
        ])

        const createdTime = dirStat?.birthtime || dirStat?.ctime || null

        let projectName = null
        let description = null
        let stack = []

        if (packageData) {
            projectName = packageData.name
            description = packageData.description
            if (packageData.dependencies) {
                stack.push(...Object.keys(packageData.dependencies))
            }
        }

        if (reqContent) {
            stack.push(...reqContent.split('\n').filter(l => l.trim() && !l.startsWith('#')))
        }

        if (readmeContent && (!projectName || !description)) {
            if (!projectName) {
                const firstLine = readmeContent.split('\n')[0]
                projectName = firstLine.replace(/^#\s*/, '').trim()
            }
            if (!description) {
                const match = readmeContent.match(/\n\n(.*?)(\n\n|$)/s)
                if (match) {
                    description = match[1].trim()
                }
            }
        }

        // Detect credentials
        const credentials = []
        try {
            const entries = await fs.readdir(directory)
            const envFiles = entries.filter(f => f.startsWith('.env'))

            await Promise.all(envFiles.map(async (envFile) => {
                try {
                    const envContent = await fs.readFile(path.join(directory, envFile), 'utf-8')
                    const parsed = dotenv.parse(envContent)
                    for (const key of Object.keys(parsed)) {
                        if (/token|secret|password|key|credentials/i.test(key)) {
                            credentials.push(key)
                        }
                    }
                } catch {
                    // Ignore env file errors
                }
            }))
        } catch {
            // Ignore
        }

        // Run git info and scc in parallel
        const [gitInfo, scc] = await Promise.all([
            this.getGitInfo(directory),
            this.getSccData(directory)
        ])

        const id = crypto.createHash('sha256').update(directory).digest('base64url').slice(0, 8)

        return {
            id,
            directory,
            created: createdTime ? createdTime.toISOString() : null,
            last_accessed: new Date(latestAtime || dirStat?.atimeMs || 0).toISOString(),
            last_modified: new Date(latestContentMtime).toISOString(),
            // What this record was extracted from. Not `last_modified`: the quick
            // refresh moves that one without re-extracting anything.
            scanned_mtime: Math.floor(latestContentMtime),
            last_code_modified: latestCodeMtime ? new Date(latestCodeMtime).toISOString() : null,
            project_name: projectName || path.basename(directory),
            description,
            stack: [...new Set(stack)],
            file_types: fileTypes,
            content_size_bytes: contentSizeBytes,
            libs_size_bytes: libsSizeBytes,
            total_size_bytes: contentSizeBytes + libsSizeBytes,
            credentials,
            git_info: gitInfo,
            scc
        }
    }

    async shouldUpdateMetadata(directory) {
        if (this.forceUpdate) return { needsUpdate: true, cached: null }

        const cached = this.existingProjectsCache.get(directory)
        if (!cached || !cached.last_modified) {
            return { needsUpdate: true, cached: null }
        }

        // Self-heal records scanned while scc was unreachable (see resolveSccBin):
        // unchanged files would otherwise keep `scc: null` forever. Only when scc
        // is actually found, so a machine without scc doesn't rescan everything.
        if (cached.scc === null && resolveSccBin() !== 'scc') {
            return { needsUpdate: true, cached: null }
        }

        const signature = await this.treeSignature(cached)
        if (signature && signature === cached.scan_signature) {
            return { needsUpdate: false, cached: this.withId(cached) }
        }

        // Whole milliseconds: `last_modified` is an ISO string, so comparing it
        // with a raw mtimeMs (fractional under Node) marks everything as changed.
        // One more for Deno, which reports the same mtime up to 1 ms lower.
        const latestMtime = Math.floor(await this.getLatestMtime(directory))
        const cachedMtime = cached.scanned_mtime ?? new Date(cached.last_modified).getTime()

        if (latestMtime <= cachedMtime + 1) {
            cached.last_modified = new Date(latestMtime).toISOString()
            cached.scanned_mtime = latestMtime
            if (signature) cached.scan_signature = signature
            else delete cached.scan_signature
            return { needsUpdate: false, cached: this.withId(cached) }
        }

        return { needsUpdate: true, cached: null }
    }

    withId(record) {
        record.id ||= crypto.createHash('sha256').update(record.directory).digest('base64url').slice(0, 8)
        return record
    }

    // Content fingerprint of a row's checkout, one git call per checkout and
    // scan, plus the row's own .env files (ignored by git, but the source of
    // `credentials`). null for a row outside git or not resolved yet.
    async treeSignature(row) {
        const { root, git } = row.checkout || {}
        if (!git) return null
        if (!this.treeSignatures.has(root)) {
            this.treeSignatures.set(root, gitTreeSignature(root, this.exec ? { exec: this.exec } : {}))
        }
        const tree = await this.treeSignatures.get(root)
        if (!tree) return null
        let env = ''
        try {
            for (const name of (await limitedReaddir(row.directory)).filter(f => f.startsWith('.env')).sort()) {
                const st = await limitedStat(path.join(row.directory, name))
                env += `|${name}:${st.size}:${Math.floor(st.mtimeMs / 1000)}`
            }
        } catch {
            return null
        }
        return tree + env
    }

    async scanProjects() {
        const startTime = Date.now()

        await this.loadExistingCache()

        // Phase 1: Discover all project directories (fast - just readdir, no heavy I/O)
        const projectDirs = await this.discoverAll()

        this.onProgress({ type: 'discovery_complete', count: projectDirs.length })

        // Phase 2: Extract metadata with concurrency limit
        const limiter = new Semaphore(CONCURRENCY)
        const scannedProjects = (await Promise.all(
            projectDirs.map(dir => limiter.run(() => this.processProject(dir)))
        )).filter(Boolean)

        await this.assignProjects(scannedProjects)

        const totalTime = ((Date.now() - startTime) / 1000).toFixed(1)
        this.onProgress({ type: 'complete', totalTime, count: scannedProjects.length })

        return scannedProjects
    }

    // Every project directory under the scan roots, each once: overlapping roots
    // (one nested in another) discover the same project twice.
    async discoverAll() {
        const projectDirs = []
        for (const root of this.scanRoots) {
            try {
                await fs.access(root)
            } catch {
                continue
            }
            await this.discoverProjects(root, projectDirs, null)
        }
        return [...new Set(projectDirs)]
    }

    async processProject(directory) {
        const startTime = Date.now()

        try {
            const { needsUpdate, cached } = await this.shouldUpdateMetadata(directory)

            let projectMeta
            if (needsUpdate) {
                // Before extraction: a file changed meanwhile must look changed next time.
                const prior = this.existingProjectsCache.get(directory)
                const signature = prior ? await this.treeSignature(prior) : null
                projectMeta = await this.extractProjectMetadata(directory)
                if (signature) projectMeta.scan_signature = signature
                // Carry AI-analysis keys forward: extractProjectMetadata rebuilds a
                // fixed record literal, so any AI keys added later would be wiped on
                // rescan. Re-attach them from the cached record (shouldUpdateMetadata
                // returns cached:null on the update path, so look it up directly).
                if (prior?.ai_analysis) projectMeta.ai_analysis = prior.ai_analysis
                if (prior?.ai_derived) projectMeta.ai_derived = prior.ai_derived
                const processingTime = ((Date.now() - startTime) / 1000).toFixed(1)
                this.onProgress({ type: 'updated', directory, processingTime })

                this.deleteLegacyMetaFile(directory) // fire and forget
            } else {
                projectMeta = cached
                const processingTime = ((Date.now() - startTime) / 1000).toFixed(1)
                this.onProgress({ type: 'existing', directory, processingTime })
            }

            return projectMeta
        } catch (error) {
            this.onProgress({ type: 'error', directory, error: error.message })
            // A transient failure (EMFILE, git hiccup) must not delete the project
            // from the dataset — fall back to the last known record.
            return this.existingProjectsCache.get(directory) ?? null
        }
    }

    // Virtual projects (#9): checkout root + identity + project_id on every
    // row — cached ones too, so an existing ledger is backfilled on the first
    // scan after upgrade. Only rows without `checkout` cost git spawns (a
    // re-extracted row is a fresh object, so it is re-resolved). Checkouts
    // with no remote get a `.stow/project.json` id (a linked worktree uses its
    // main work tree's); AI data follows a move. `recheckExclude` re-asserts
    // `.stow/` in info/exclude for dirty no-remote repos (full scan only —
    // it's a git spawn each). `exists` lets a row still listed but gone from
    // disk donate its AI data (the quick refresh never drops rows).
    async assignProjects(rows, {
        priorRows = [...this.existingProjectsCache.values()],
        recheckExclude = true,
        exists = existsSync,
    } = {}) {
        await resolveLocations(rows, { exec: this.exec })

        const ids = new Map()
        let created = 0
        const limiter = new Semaphore(LOCATION_CONCURRENCY)
        const homes = [...stowRoots(rows)]
        // A row still listed but gone from disk (quick refresh): never write
        // there (that would recreate the folder) — keep the id it last had.
        for (const [home] of homes) {
            if (exists(home)) continue
            const stored = rows.find(r => stowHomeOf(r) === home && r.identity?.kind === 'stow')
            ids.set(home, stored ? stored.identity.key.slice('stow:'.length) : null)
        }
        await Promise.all(homes.filter(([home]) => !ids.has(home)).map(([home, { git, dirty }]) => limiter.run(async () => {
            const res = await ensureStowFile(home, {
                git, recheckExclude: recheckExclude && dirty, ...(this.exec && { exec: this.exec }),
            })
            if (res.error) this.onProgress({ type: 'stow_file_error', directory: home, error: res.error })
            if (res.created) created++
            ids.set(home, res.id)
        })))
        assignIdentities(rows, ids)

        const moved = carryForwardMoved(rows, priorRows, { exists })
        for (const m of moved) this.onProgress({ type: 'moved', ...m })
        const projects = new Set(rows.map(r => r.project_id)).size
        this.onProgress({ type: 'projects_assigned', projects, stow_created: created, moved: moved.length })
        return { projects, stowCreated: created, moved }
    }

    // Check if a directory name should be skipped during discovery
    isSkippedForDiscovery(name) {
        // Skip hidden directories (. prefix) - they are caches, configs, build artifacts
        // .git is handled separately as an indicator, not traversed
        if (name.startsWith('.')) return true
        return false
    }

    // Max levels of non-project directories to traverse below an indexed project
    // Allows: project/orgDir/subProject (2 levels) but not project/a/b/c/dep (4 levels)
    static MAX_SUB_DEPTH = 2

    // Filter subdirectories: skip hidden dirs, globally ignored, and gitignored
    filterSubDirs(entries, directory, gitIgnore, gitRoot) {
        const subDirs = []
        for (const entry of entries) {
            if (!entry.isDirectory()) continue
            if (this.isSkippedForDiscovery(entry.name)) continue
            const fullPath = path.join(directory, entry.name)
            if (this.isIgnored(fullPath)) continue

            if (gitIgnore && gitRoot) {
                const relPath = path.relative(gitRoot, fullPath)
                if (gitIgnore.ignores(relPath + '/')) continue
            }

            subDirs.push(fullPath)
        }
        return subDirs
    }

    // Classify subdirectories in parallel (one readdir each)
    async classifySubDirs(subDirs) {
        return Promise.all(
            subDirs.map(async (subPath) => {
                try {
                    const subEntries = await discoverReaddir(subPath)
                    const subNames = subEntries.map(e => e.name)
                    return { path: subPath, ...this.classifyDirectory(subNames), entries: subEntries }
                } catch (err) {
                    // After fd retries: keep the non-project fallback (so the walk
                    // continues) but make the loss visible.
                    this.onProgress({ type: 'discover_error', directory: subPath, error: err.message })
                    return { path: subPath, isProject: false, isStrong: false, hasGit: false, entries: [] }
                }
            })
        )
    }

    // Fast discovery: walk the tree, respect .gitignore when inside a git repo
    // subDepth: how many non-project levels deep we are below an indexed project (0 = not inside one)
    async discoverProjects(directory, results, gitIgnore, gitRoot = null, subDepth = 0) {
        if (this.isIgnored(directory)) return

        let entries
        try {
            entries = await discoverReaddir(directory)
        } catch (err) {
            // Last resort after fd retries: surface the loss instead of dropping
            // the subtree silently (which previously shrank the dataset).
            this.onProgress({ type: 'discover_error', directory, error: err.message })
            return
        }

        const entryNames = entries.map(e => e.name)
        const { isProject, isStrong, hasGit } = this.classifyDirectory(entryNames)

        let currentGitIgnore = gitIgnore
        let currentGitRoot = gitRoot
        if (hasGit) {
            currentGitIgnore = await this.loadGitignore(directory)
            currentGitRoot = directory
        }

        const subDirs = this.filterSubDirs(entries, directory, currentGitIgnore, currentGitRoot)

        if (isProject) {
            const subClassifications = await this.classifySubDirs(subDirs)
            const hasSubProjects = subClassifications.some(s => s.isProject)

            if (hasSubProjects && !isStrong) {
                // Weak-only group dir: skip it, recurse into all children
                await Promise.all(subClassifications.map(sub =>
                    this.discoverFromClassified(sub, results, currentGitIgnore, currentGitRoot, subDepth)
                ))
                return
            }

            // Index this project
            results.push(directory)

            // Recurse into subdirectories with subDepth=1 (we're now inside a project)
            await Promise.all(subClassifications.map(sub =>
                this.discoverFromClassified(sub, results, currentGitIgnore, currentGitRoot, 1)
            ))
            return
        }

        // Not a project
        if (subDepth > 0) {
            // We're inside a project's subtree — check depth limit
            if (subDepth >= ProjectScanner.MAX_SUB_DEPTH) return
            await Promise.all(subDirs.map(subPath =>
                this.discoverProjects(subPath, results, currentGitIgnore, currentGitRoot, subDepth + 1)
            ))
        } else {
            // Top-level traversal — no depth limit
            await Promise.all(subDirs.map(subPath =>
                this.discoverProjects(subPath, results, currentGitIgnore, currentGitRoot, 0)
            ))
        }
    }

    // Continue discovery from an already-classified directory
    async discoverFromClassified(classified, results, gitIgnore, gitRoot, subDepth) {
        const { path: dirPath, isProject, isStrong, hasGit, entries } = classified
        if (!entries || entries.length === 0) {
            return this.discoverProjects(dirPath, results, gitIgnore, gitRoot, subDepth)
        }

        let currentGitIgnore = gitIgnore
        let currentGitRoot = gitRoot
        if (hasGit) {
            currentGitIgnore = await this.loadGitignore(dirPath)
            currentGitRoot = dirPath
        }

        const subDirs = this.filterSubDirs(entries, dirPath, currentGitIgnore, currentGitRoot)

        if (isProject) {
            const subClassifications = await this.classifySubDirs(subDirs)
            const hasSubProjects = subClassifications.some(s => s.isProject)

            if (hasSubProjects && !isStrong) {
                await Promise.all(subClassifications.map(sub =>
                    this.discoverFromClassified(sub, results, currentGitIgnore, currentGitRoot, subDepth)
                ))
                return
            }

            // Index this sub-project, reset depth counter
            results.push(dirPath)

            await Promise.all(subClassifications.map(sub =>
                this.discoverFromClassified(sub, results, currentGitIgnore, currentGitRoot, 1)
            ))
            return
        }

        // Not a project — respect depth limit when inside a project subtree
        if (subDepth > 0) {
            if (subDepth >= ProjectScanner.MAX_SUB_DEPTH) return
            await Promise.all(subDirs.map(subPath =>
                this.discoverProjects(subPath, results, currentGitIgnore, currentGitRoot, subDepth + 1)
            ))
        } else {
            await Promise.all(subDirs.map(subPath =>
                this.discoverProjects(subPath, results, currentGitIgnore, currentGitRoot, 0)
            ))
        }
    }

    async deleteLegacyMetaFile(directory) {
        const legacyMetaPath = path.join(directory, '.project_meta.json')
        try {
            await fs.access(legacyMetaPath)
            await fs.unlink(legacyMetaPath)
            this.onProgress({ type: 'legacy_deleted', file: legacyMetaPath })
        } catch {
            // File doesn't exist, nothing to delete
        }
    }

    // Count non-empty JSONL records already present in the sync file (0 if absent).
    async countExistingSyncRecords() {
        if (!this.syncFile) return 0
        try {
            const content = await fs.readFile(this.syncFile, 'utf-8')
            return content.trim().split('\n').filter(l => l.trim()).length
        } catch {
            return 0
        }
    }

    async syncMetadata(projects, { allowShrink = false } = {}) {
        if (!this.syncFile) return

        // Shrink guard: a scan that silently dropped subtrees (e.g. EMFILE under
        // the desktop shell's 256-fd limit) would otherwise rewrite the JSONL
        // with only the survivors, permanently deleting projects. Refuse a
        // suspiciously large shrink unless explicitly overridden. The floor
        // (>20 existing records) keeps the guard out of the way of tiny/new files.
        const existingCount = await this.countExistingSyncRecords()
        if (!allowShrink && existingCount > 20 && projects.length < existingCount * 0.7) {
            this.onProgress({ type: 'sync_refused', existing: existingCount, incoming: projects.length })
            throw new Error(`sync refused: incoming ${projects.length} < 70% of existing ${existingCount} projects — pass allowShrink to override`)
        }

        const parentDir = path.dirname(this.syncFile)
        await fs.mkdir(parentDir, { recursive: true })

        const lines = projects.map(p => JSON.stringify(p))
        // Atomic and under the ledger lock (#11): a reorg/relocation rewrite in
        // this process must not interleave, and a reader never sees half a file.
        await withLedgerLock(() => writeFileAtomic(this.syncFile, lines.join('\n') + '\n'))

        this.onProgress({ type: 'synced', file: this.syncFile })
    }

    /**
     * Second pass after the scan is saved: size of the ignored directories of
     * every re-extracted project, patched into the ledger. Each directory is
     * walked once, also when nested projects share it.
     */
    async measureLibs() {
        const pending = this.pendingLibs
        this.pendingLibs = new Map()
        if (!this.syncFile || !pending.size) return 0

        const sizes = new Map()
        const limiter = new Semaphore(CONCURRENCY)
        const sizeOf = (dir) => {
            if (!sizes.has(dir)) sizes.set(dir, limiter.run(() => dirSize(dir)))
            return sizes.get(dir)
        }
        const totals = new Map()
        await Promise.all([...pending].map(async ([directory, { dirs, bytes }]) => {
            const parts = await Promise.all(dirs.map(sizeOf))
            totals.set(directory, parts.reduce((a, b) => a + b, bytes))
        }))

        await withLedgerLock(async () => {
            const rows = (await fs.readFile(this.syncFile, 'utf-8')).split('\n').filter(l => l.trim()).map(l => JSON.parse(l))
            for (const row of rows) {
                if (!totals.has(row.directory)) continue
                row.libs_size_bytes = totals.get(row.directory)
                row.total_size_bytes = (row.content_size_bytes || 0) + row.libs_size_bytes
            }
            await writeFileAtomic(this.syncFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
        })
        this.onProgress({ type: 'libs_measured', count: totals.size })
        return totals.size
    }

    async cleanupMetadataFiles() {
        const LEGACY_META_FILENAME = '.project_meta.json'
        let deletedCount = 0

        const cleanup = async (directory) => {
            if (this.isIgnored(directory)) return

            const metaFilePath = path.join(directory, LEGACY_META_FILENAME)
            try {
                await fs.access(metaFilePath)
                await fs.unlink(metaFilePath)
                deletedCount++
                this.onProgress({ type: 'deleted', file: metaFilePath })
            } catch {
                // File doesn't exist
            }

            try {
                const entries = await fs.readdir(directory, { withFileTypes: true })
                for (const entry of entries) {
                    if (entry.isDirectory()) {
                        await cleanup(path.join(directory, entry.name))
                    }
                }
            } catch {
                // Ignore read errors
            }
        }

        for (const root of this.scanRoots) {
            try {
                await fs.access(root)
                await cleanup(root)
            } catch {
                // Skip non-existent roots
            }
        }

        return deletedCount
    }
}

/**
 * Standalone function to get the latest file modification time for a directory.
 * Skips ignored paths (.git, node_modules, .next, etc.)
 */
export async function getLatestMtime(directory) {
    const scanner = new ProjectScanner({ scanRoots: [] })
    const latestMtime = await scanner.getLatestMtime(directory)
    return new Date(latestMtime).toISOString()
}

export default ProjectScanner
