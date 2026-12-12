// Threshold suggestion from recorded samples. Shared with the browser.
//
// The normal behaviour of a sensor is measured as the distribution of
// per-sample rate of change and of distance from the running median. The
// suggestion sits well above the 99.9th percentile, so normal readings pass
// and single-sample spikes, which are far outside that distribution, don't.

import { diff, median, HISTORY, type Sample } from './filter.js'

export interface Suggestion {
  /** SI */
  min: number
  max: number
  maxRate: number
  maxMedianDev: number
  samples: number
  /** the percentiles the suggestion was made from, SI */
  p999Rate: number
  p999Dev: number
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[i]!
}

export interface SuggestOptions {
  /** the rule's limits, SI: values outside them are always rejected, so they are left out */
  min?: number
  max?: number
  /** a gap longer than this starts afresh, as the filter's stale reset does (ms, default 30 s) */
  staleMs?: number
}

/**
 * The values the rate and median checks would really see: inside the limits,
 * with gaps marked. Without this, a sensor's "no data" codes (a sounder out
 * of range sends 42 949 672.9 m for hours) swamp the statistics.
 */
function prepare(samples: readonly Sample[], o: SuggestOptions): { s: Sample[]; gap: boolean[] } {
  const stale = o.staleMs ?? 30_000
  const s = samples.filter((x) => (o.min === undefined || x.v >= o.min) && (o.max === undefined || x.v <= o.max))
  const gap = s.map((x, i) => i === 0 || x.t - s[i - 1]!.t > stale)
  return { s, gap }
}

export interface RangeSuggestion {
  /** values of the chart inside this range */
  samples: number
  maxRate: number
  maxMedianDev: number
  p999Rate: number
  p999Dev: number
}

/**
 * Rate and median thresholds for each check range, from the values that fall
 * inside it (the filter picks a range by the new value, so does this). A
 * range with fewer than 20 values gets no suggestion (undefined).
 * Ranges are in SI; an undefined bound is open.
 */
export function suggestRanges(
  samples: readonly Sample[],
  angle: boolean,
  ranges: readonly { from?: number; to?: number }[],
  factor = 3,
  opts: SuggestOptions = {}
): (RangeSuggestion | undefined)[] {
  const per = ranges.map(() => ({ rates: [] as number[], devs: [] as number[], vals: [] as number[] }))
  const window: number[] = []
  const { s: list, gap } = prepare(samples, opts)
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!
    if (gap[i]) window.length = 0
    const k = ranges.findIndex((r) => (r.from === undefined || s.v >= r.from) && (r.to === undefined || s.v <= r.to))
    if (k >= 0) {
      const b = per[k]!
      b.vals.push(s.v)
      if (!gap[i]) {
        const p = list[i - 1]!
        const dt = Math.max((s.t - p.t) / 1000, 0.1)
        b.rates.push(Math.abs(diff(s.v, p.v, angle)) / dt)
      }
      if (window.length > 0) b.devs.push(Math.abs(diff(s.v, median(window, angle), angle)))
    }
    window.push(s.v)
    if (window.length > HISTORY) window.shift()
  }
  return per.map((b) => {
    if (b.vals.length < 20) return undefined
    b.vals.sort((x, y) => x - y)
    b.rates.sort((x, y) => x - y)
    b.devs.sort((x, y) => x - y)
    const lo = percentile(b.vals, 0.001)
    const hi = percentile(b.vals, 0.999)
    const floor = Math.max(hi - lo, Math.abs(hi) * 0.1, 1e-6) * 0.05
    const p999Rate = b.rates.length ? percentile(b.rates, 0.999) : 0
    const p999Dev = b.devs.length ? percentile(b.devs, 0.999) : 0
    return {
      samples: b.vals.length,
      maxRate: Math.max(p999Rate * factor, floor),
      maxMedianDev: Math.max(p999Dev * factor, floor),
      p999Rate,
      p999Dev
    }
  })
}

/**
 * @param factor headroom over the 99.9th percentile (default 3)
 */
export function suggest(all: readonly Sample[], angle: boolean, factor = 3, opts: SuggestOptions = {}): Suggestion | undefined {
  const { s: samples, gap } = prepare(all, opts)
  if (samples.length < 20) return undefined
  const rates: number[] = []
  const devs: number[] = []
  const window: number[] = []
  let lo = Infinity
  let hi = -Infinity
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!
    if (gap[i]) window.length = 0
    if (!gap[i]) {
      const p = samples[i - 1]!
      const dt = Math.max((s.t - p.t) / 1000, 0.1)
      rates.push(Math.abs(diff(s.v, p.v, angle)) / dt)
    }
    if (window.length > 0) devs.push(Math.abs(diff(s.v, median(window, angle), angle)))
    window.push(s.v)
    if (window.length > HISTORY) window.shift()
  }
  // robust range: ignore the extreme 0.1 % at both ends (the spikes)
  const vs = samples.map((s) => s.v).sort((a, b) => a - b)
  lo = percentile(vs, 0.001)
  hi = percentile(vs, 0.999)
  rates.sort((a, b) => a - b)
  devs.sort((a, b) => a - b)
  const p999Rate = percentile(rates, 0.999)
  const p999Dev = percentile(devs, 0.999)
  const span = Math.max(hi - lo, Math.abs(hi) * 0.1, 1e-6)
  // floors keep a perfectly steady signal from getting a zero threshold
  const floor = span * 0.05
  return {
    // angles: ±180° for signed paths (wind angle, roll), 0–360° for headings
    // never wider than the rule's own limits: the data beyond them was left out
    min: Math.max(angle ? (vs[0]! >= 0 ? 0 : -Math.PI) : lo >= 0 ? Math.max(0, lo - span) : lo - span, opts.min ?? -Infinity),
    max: Math.min(angle ? (vs[0]! >= 0 ? 2 * Math.PI : Math.PI) : hi + span, opts.max ?? Infinity),
    maxRate: Math.max(p999Rate * factor, floor),
    maxMedianDev: Math.max(p999Dev * factor, floor),
    samples: samples.length,
    p999Rate,
    p999Dev
  }
}
