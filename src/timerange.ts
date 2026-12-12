// Grafana-style time ranges: "now-5m" to "now", or absolute local times.
// Shared with the browser.

export interface RawRange {
  from: string
  to: string
}

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000
}

export const QUICK_RANGES: readonly { label: string; from: string }[] = [
  { label: 'Last 1 minute', from: 'now-1m' },
  { label: 'Last 5 minutes', from: 'now-5m' },
  { label: 'Last 15 minutes', from: 'now-15m' },
  { label: 'Last 30 minutes', from: 'now-30m' },
  { label: 'Last 1 hour', from: 'now-1h' },
  { label: 'Last 3 hours', from: 'now-3h' },
  { label: 'Last 6 hours', from: 'now-6h' },
  { label: 'Last 12 hours', from: 'now-12h' },
  { label: 'Last 24 hours', from: 'now-24h' },
  { label: 'Last 2 days', from: 'now-2d' },
  { label: 'Last 7 days', from: 'now-7d' }
]

const pad = (n: number) => String(n).padStart(2, '0')

/** Local time as "YYYY-MM-DD HH:mm:ss". */
export function formatAbs(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * Parses "now", "now-5m", "now-2h", "now-1d", "now/d" (start of today),
 * "now-1d/d", or a local "YYYY-MM-DD HH:mm[:ss]". Returns NaN when invalid.
 */
export function parseTime(expr: string, now: number): number {
  const s = expr.trim()
  const rel = /^now(?:([+-])(\d+)([smhdw]))?(?:\/([dh]))?$/.exec(s)
  if (rel) {
    let t = now
    if (rel[1]) t += (rel[1] === '-' ? -1 : 1) * Number(rel[2]) * UNIT_MS[rel[3]!]!
    if (rel[4]) {
      const d = new Date(t)
      if (rel[4] === 'd') d.setHours(0, 0, 0, 0)
      else d.setMinutes(0, 0, 0)
      t = d.getTime()
    }
    return t
  }
  const abs = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s)
  if (abs) {
    const [, y, mo, d, h, mi, se] = abs
    const t = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se ?? 0)).getTime()
    return Number.isFinite(t) ? t : NaN
  }
  return NaN
}

export function isRelative(expr: string): boolean {
  return expr.trim().startsWith('now')
}

/** A range that ends at "now" follows the clock: the chart streams live data. */
export function isLive(r: RawRange): boolean {
  return r.to.trim() === 'now'
}

export function resolveRange(r: RawRange, now: number): { from: number; to: number } | undefined {
  const from = parseTime(r.from, now)
  const to = parseTime(r.to, now)
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(from < to)) return undefined
  return { from, to }
}

export function describeRange(r: RawRange): string {
  const q = QUICK_RANGES.find((x) => x.from === r.from.trim())
  if (q && isLive(r)) return q.label
  return `${r.from} to ${r.to}`
}

/** Moves the range by half its length; never past now. */
export function shift(r: RawRange, dir: -1 | 1, now: number): RawRange {
  const res = resolveRange(r, now)
  if (!res) return r
  const span = res.to - res.from
  let to = res.to + (dir * span) / 2
  if (to >= now) return { from: formatAbs(now - span), to: 'now' }
  return { from: formatAbs(to - span), to: formatAbs(to) }
}

export function absolute(from: number, to: number): RawRange {
  return { from: formatAbs(from), to: formatAbs(to) }
}
