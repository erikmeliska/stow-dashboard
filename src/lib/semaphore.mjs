// Bounded concurrency: at most `max` run() callbacks in flight, FIFO queue.
export class Semaphore {
    constructor(max) {
        this.max = max
        this.active = 0
        this.queue = []
        // Index of the oldest waiter. `Array.shift()` is O(n), and a tree walk
        // can queue hundreds of thousands of stats.
        this.head = 0
    }

    async run(fn) {
        if (this.active >= this.max) {
            await new Promise(resolve => this.queue.push(resolve))
        }
        this.active++
        try {
            return await fn()
        } finally {
            this.active--
            if (this.head < this.queue.length) {
                const next = this.queue[this.head]
                this.queue[this.head++] = undefined
                if (this.head === this.queue.length) {
                    this.queue = []
                    this.head = 0
                }
                next()
            }
        }
    }
}
