// Fixed-size ring buffer, newest last.

export class Ring<T> {
  private items: T[] = []
  constructor(private readonly size: number) {}

  push(item: T) {
    this.items.push(item)
    if (this.items.length > this.size) this.items.splice(0, this.items.length - this.size)
  }

  all(): T[] {
    return this.items.slice()
  }

  clear() {
    this.items = []
  }

  get length() {
    return this.items.length
  }
}

export interface RejectionEntry {
  t: number
  ruleId: string
  path: string
  source: string
  /** SI */
  value: number
  reason: string
  /** what happened: dropped / nulled / held / monitored */
  action: 'dropped' | 'nulled' | 'held' | 'monitored'
}
