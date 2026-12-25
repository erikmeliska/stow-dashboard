import { NextResponse } from 'next/server'
import { safeGit, SAFE_STATUS_ARGS } from '@/lib/safe-git.mjs'
import { readTasks } from '@/lib/tasks.mjs'

export async function GET(request) {
    const { searchParams } = new URL(request.url)
    const directory = searchParams.get('directory')

    if (!directory) {
        return NextResponse.json({ error: 'Directory is required' }, { status: 400 })
    }

    try {
        let tasks = []
        try { tasks = await readTasks(directory) } catch { tasks = [] }

        const { git } = await safeGit(directory)
        const isRepo = await git.checkIsRepo()

        if (!isRepo) {
            return NextResponse.json({
                isGitRepo: false,
                tasks
            })
        }

        const [status, log] = await Promise.all([
            git.status(SAFE_STATUS_ARGS),
            git.log({ maxCount: 1 }).catch(() => null)
        ])

        const lastCommit = log?.latest

        return NextResponse.json({
            isGitRepo: true,
            tasks,
            uncommittedChanges: status.files.length,
            isClean: status.isClean(),
            staged: status.staged.length,
            modified: status.modified.length,
            untracked: status.not_added.length,
            ahead: status.ahead || 0,
            behind: status.behind || 0,
            tracking: status.tracking || null,
            lastCommitMessage: lastCommit?.message || null,
            lastCommitAuthor: lastCommit?.author_name || null,
            lastCommitDate: lastCommit?.date || null
        })
    } catch (error) {
        return NextResponse.json({
            error: 'Failed to get project details',
            details: error.message
        }, { status: 500 })
    }
}
