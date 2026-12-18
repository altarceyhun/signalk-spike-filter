// The spike filter itself: a pure function over a small per-stream state.
// Shared with the browser so the charts show exactly what the server does.

export type Reason = 'limit' | 'rate' | 'median'

/** Rule thresholds in SI. Undefined = not checked. */
export interface RuleSI {
  min?: number
  max?: number
  /**
   * Rate/median checks only inside one of these; empty or missing = everywhere.
   * A range's own maxRate / maxMedianDev replace the rule's inside it.
   */
  bands?: BandSI[]
  maxRate?: number
  maxMedianDev?: number
  confirmCount: number
  staleResetMs: number
  angle: boolean
}

export interface BandSI {
  from?: number
  to?: number
  maxRate?: number
  maxMedianDev?: number
}

export interface Sample {
  v: number
  t: number
}

export interface FilterState {
  /** last accepted values, oldest first, at most HISTORY */
  hist: Sample[]
  pending?: { v: number; t: number; count: number }
}

export interface Verdict {
  accept: boolean
  reason?: Reason
  /** accepted only because it repeated confirmCount times */
  confirmed?: boolean
  /** accepted because there was no (fresh) history */
  fresh?: boolean
  /** accepted without checks because it is outside the check range */
  unchecked?: boolean
  /** |change| per second versus the last accepted value */
  rate?: number
  /** median of the accepted history before this sample */
  median?: number
  /** |value - median| */
  medianDev?: number
  /** the thresholds used for this value (its check range's, or the rule's) */
  maxRate?: number
  maxMedianDev?: number
}

export const HISTORY = 5
const MIN_DT_S = 0.1
const TWO_PI = 2 * Math.PI

export function newState(): FilterState {
  return { hist: [] }
}

/** Signed difference a - b; for angles wrapped into (-π, π]. */
export function diff(a: number, b: number, angle: boolean): number {
  const d = a - b
  if (!angle) return d
  let w = d % TWO_PI
  if (w > Math.PI) w -= TWO_PI
  else if (w <= -Math.PI) w += TWO_PI
  return w
}

/** Median of the values; for angles, unwrapped around the last value first. */
export function median(values: number[], angle: boolean): number {
  if (values.length === 0) return NaN
  const ref = values[values.length - 1]!
  const xs = values.map((v) => (angle ? ref + diff(v, ref, true) : v)).sort((a, b) => a - b)
  const m = xs.length >> 1
  return xs.length % 2 ? xs[m]! : (xs[m - 1]! + xs[m]!) / 2
}

function pushHist(st: FilterState, s: Sample) {
  st.hist.push(s)
  if (st.hist.length > HISTORY) st.hist.splice(0, st.hist.length - HISTORY)
}

/**
 * The thresholds that apply to a new value: the rule's, overridden by those of
 * the first check range it falls in. Outside every range the rule's own apply;
 * undefined (no rate/median check) when the rule has none.
 */
function thresholdsFor(r: RuleSI, v: number): { maxRate?: number; maxMedianDev?: number } | undefined {
  const b = r.bands?.find((x) => (x.from === undefined || v >= x.from) && (x.to === undefined || v <= x.to))
  if (b) return { maxRate: b.maxRate ?? r.maxRate, maxMedianDev: b.maxMedianDev ?? r.maxMedianDev }
  if (r.maxRate === undefined && r.maxMedianDev === undefined) return undefined
  return { maxRate: r.maxRate, maxMedianDev: r.maxMedianDev }
}

/**
 * Decides whether a new value is accepted, and updates the state.
 * @param t time in ms
 */
export function evaluate(r: RuleSI, st: FilterState, v: number, t: number): Verdict {
  // 1. absolute limits: never accepted, never confirmed
  if ((r.min !== undefined && v < r.min) || (r.max !== undefined && v > r.max)) {
    return { accept: false, reason: 'limit' }
  }

  const last = st.hist[st.hist.length - 1]
  // 2. nothing to compare with
  if (!last || t - last.t > r.staleResetMs) {
    st.hist = [{ v, t }]
    st.pending = undefined
    return { accept: true, fresh: true }
  }

  // 3. outside the check ranges: accepted as is
  const th = thresholdsFor(r, v)
  if (!th) {
    pushHist(st, { v, t })
    st.pending = undefined
    return { accept: true, unchecked: true }
  }

  const dt = Math.max((t - last.t) / 1000, MIN_DT_S)
  const rate = Math.abs(diff(v, last.v, r.angle)) / dt
  const med = median(
    st.hist.map((s) => s.v),
    r.angle
  )
  const medianDev = Math.abs(diff(v, med, r.angle))
  let reason: Reason | undefined
  if (th.maxRate !== undefined && rate > th.maxRate) reason = 'rate'
  else if (th.maxMedianDev !== undefined && medianDev > th.maxMedianDev) reason = 'median'
  const info = { rate, median: med, medianDev, maxRate: th.maxRate, maxMedianDev: th.maxMedianDev }

  if (!reason) {
    pushHist(st, { v, t })
    st.pending = undefined
    return { accept: true, ...info }
  }

  // 4. suspicious: accept only after confirmCount similar readings in a row
  const p = st.pending
  if (p && t - p.t <= r.staleResetMs) {
    const pdt = Math.max((t - p.t) / 1000, MIN_DT_S)
    const tol = th.maxMedianDev ?? (th.maxRate !== undefined ? th.maxRate * pdt : Infinity)
    if (Math.abs(diff(v, p.v, r.angle)) <= tol) {
      p.count++
      p.v = v
      p.t = t
    } else {
      st.pending = { v, t, count: 1 }
    }
  } else {
    st.pending = { v, t, count: 1 }
  }

  if (st.pending!.count >= r.confirmCount) {
    // a real step change: start over at the new level
    st.hist = [{ v, t }]
    st.pending = undefined
    return { accept: true, confirmed: true, ...info }
  }
  return { accept: false, reason, ...info }
}

/** Runs a whole series through a fresh state (history replay, tests). */
export function runSeries(r: RuleSI, samples: readonly Sample[]): Verdict[] {
  const st = newState()
  return samples.map((s) => evaluate(r, st, s.v, s.t))
}

/**
 * What the plugin sends instead of each rejected value when the rule holds the
 * last good value ('hold', 'holdThenNull'): that value, or null where it sends
 * nothing or null. Mirrors the engine for one stream, so the chart can draw it.
 */
export function heldValues(
  onReject: string,
  nullAfterMs: number,
  samples: readonly Sample[],
  verdicts: readonly Verdict[]
): (number | null)[] {
  const out: (number | null)[] = new Array(samples.length).fill(null)
  if (onReject !== 'hold' && onReject !== 'holdThenNull') return out
  let last: number | undefined
  let since = samples[0]?.t ?? 0
  for (let i = 0; i < samples.length; i++) {
    if (verdicts[i].accept) {
      last = samples[i].v
      since = samples[i].t
    } else if (last !== undefined && (onReject === 'hold' || samples[i].t - since < nullAfterMs)) {
      out[i] = last
    }
  }
  return out
}
