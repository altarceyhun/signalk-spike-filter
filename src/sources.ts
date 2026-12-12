// Remembers which sources send which numeric paths, as seen by the input
// handler. That is before Signal K's source priorities, so it also lists the
// sources the priority rules hide from the data tree.

const MAX_PATHS = 5000

export class SourceTracker {
  private seen = new Map<string, Map<string, number>>()

  observe(delta: any, selfContext: string | undefined, t: number): void {
    if (!delta || !Array.isArray(delta.updates)) return
    const ctx = delta.context
    if (ctx && ctx !== selfContext && ctx !== 'vessels.self') return
    for (const u of delta.updates) {
      if (!u || !Array.isArray(u.values)) continue
      const src: string = u.$source ?? ''
      if (!src) continue
      for (const pv of u.values) {
        const path = pv?.path
        const v = pv?.value
        if (typeof path !== 'string') continue
        if (typeof v === 'number') this.note(path, src, t)
        else if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [k, x] of Object.entries(v)) if (typeof x === 'number') this.note(`${path}.${k}`, src, t)
        }
      }
    }
  }

  private note(path: string, src: string, t: number) {
    let m = this.seen.get(path)
    if (!m) {
      if (this.seen.size >= MAX_PATHS) return
      m = new Map()
      this.seen.set(path, m)
    }
    m.set(src, t)
  }

  /** path → sources heard from within maxAgeMs. */
  list(now: number, maxAgeMs = 10 * 60_000): Record<string, string[]> {
    const out: Record<string, string[]> = {}
    for (const [path, m] of this.seen) {
      const srcs = [...m].filter(([, t]) => now - t <= maxAgeMs).map(([s]) => s)
      if (srcs.length) out[path] = srcs.sort()
    }
    return out
  }
}
