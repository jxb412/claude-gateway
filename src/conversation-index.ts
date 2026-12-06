import { readFileSync } from 'node:fs'
import { writeFileAtomic } from './atomic-file.ts'

/**
 * What this process knows about a conversation (see `conversationKey`): on a node, the agent
 * session that produced it; on the router, the node that holds that session. Least recently used
 * conversations are dropped first, and the index survives a restart when given a file.
 */
export class ConversationIndex {
  private readonly entries = new Map<string, string>()
  private readonly limit: number
  private readonly file: string | null
  private saveTimer: NodeJS.Timeout | null = null

  constructor(options: { file?: string; limit?: number } = {}) {
    this.limit = options.limit ?? 5000
    this.file = options.file ?? null
    if (this.file) {
      try {
        const saved: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
        if (Array.isArray(saved)) {
          for (const entry of saved) {
            if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
              this.entries.set(entry[0], entry[1])
            }
          }
        }
      } catch {
        // No file yet, or an unreadable one: conversations fall back to replaying their history.
      }
    }
  }

  get size(): number {
    return this.entries.size
  }

  get(key: string): string | undefined {
    const value = this.entries.get(key)
    if (value !== undefined) {
      this.entries.delete(key)
      this.entries.set(key, value)
    }
    return value
  }

  set(key: string, value: string): void {
    this.entries.delete(key)
    this.entries.set(key, value)
    while (this.entries.size > this.limit) {
      this.entries.delete(this.entries.keys().next().value!)
    }
    this.scheduleSave()
  }

  delete(key: string): void {
    if (this.entries.delete(key)) {
      this.scheduleSave()
    }
  }

  /** Writes pending changes now; call before the process exits. */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (!this.file) {
      return
    }
    try {
      writeFileAtomic(this.file, JSON.stringify([...this.entries]))
    } catch (error) {
      console.error(`could not save ${this.file}: ${error instanceof Error ? error.message : error}`)
    }
  }

  private scheduleSave(): void {
    if (this.file && !this.saveTimer) {
      this.saveTimer = setTimeout(() => this.flush(), 200)
      this.saveTimer.unref()
    }
  }
}

/** Saves the index on the signals a supervisor or a terminal stops the process with. */
export function flushOnExit(index: ConversationIndex): void {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      index.flush()
      process.exit(0)
    })
  }
}
