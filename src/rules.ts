// Rule model, validation, defaults and conversion to SI. Shared with the
// browser: no Node imports here.

import { deltaToSI, toSI, unitDef } from './units.js'
import type { RuleSI } from './filter.js'

export type RuleState = 'off' | 'monitor' | 'filter'
export type OnReject = 'drop' | 'dropThenNull' | 'hold' | 'holdThenNull'

/** A rule as stored and edited, in the rule's own unit. Empty numbers are null. */
export interface Rule {
  id: string
  /** off: ignored; monitor: count and log only; filter: remove rejected values */
  state: RuleState
  onReject: OnReject
  /** dropThenNull: send null once after this long without an accepted value */
  nullAfterSec: number
  /** exact path, * wildcard, or an object sub-key such as navigation.attitude.roll */
  path: string
  /** $source to match; empty = any source */
  source: string
  unit: string
  min: number | null
  max: number | null
  /**
   * Rate and median checks only apply when the new value is inside one of
   * these ranges. Empty = check every value. null bound = open-ended.
   */
  bands: Band[]
  /** unit per second */
  maxRate: number | null
  /** maximum distance from the median of the last 5 accepted values */
  maxMedianDev: number | null
  /** suspicious values are accepted after this many consecutive similar readings */
  confirmCount: number
  /** history is forgotten after this many seconds without data */
  staleResetSec: number
  /** compare as angles (wrap at ±180°) */
  angle: boolean
  /** rejections per 60 s that raise a notification; null = off */
  alertThreshold: number | null
  /** also publish each rejected value under REJECTED_PREFIX + path, so the history keeps it */
  recordRejected: boolean
  note: string
}

/** Rejected values are published under this prefix, e.g. spikeFilter.rejected.environment.depth.belowKeel */
export const REJECTED_PREFIX = 'spikeFilter.rejected.'

export const MEDIAN_WINDOW = 5

export function newId(): string {
  return Math.random().toString(36).slice(2, 10)
}

export function defaultRule(partial: Partial<Rule> = {}): Rule {
  return {
    id: newId(),
    state: 'monitor',
    onReject: 'dropThenNull',
    nullAfterSec: 10,
    path: '',
    source: '',
    unit: 'SI',
    min: null,
    max: null,
    bands: [],
    maxRate: null,
    maxMedianDev: null,
    confirmCount: 2,
    staleResetSec: 30,
    angle: false,
    alertThreshold: 10,
    recordRejected: true,
    note: '',
    ...partial
  }
}

const PATH_RE = /^[A-Za-z0-9_\-*]+(\.[A-Za-z0-9_\-*]+)*$/

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

function readState(r: Record<string, unknown>): RuleState {
  if (r.state === 'off' || r.state === 'monitor' || r.state === 'filter') return r.state
  // rules saved by 0.1.0 had enabled + mode
  if (r.enabled === false) return 'off'
  return r.mode === 'filter' ? 'filter' : 'monitor'
}

export interface Band {
  from: number | null
  to: number | null
  /** replace the rule's thresholds inside this range; null = use the rule's */
  maxRate: number | null
  maxMedianDev: number | null
}

export const MAX_BANDS = 10

/** Check ranges; rules from 0.1 stored one range as bandMin / bandMax. */
function readBands(r: Record<string, unknown>): Band[] {
  if (Array.isArray(r.bands)) {
    return r.bands
      .map((b) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : {}))
      .map((b) => ({ from: num(b.from), to: num(b.to), maxRate: num(b.maxRate), maxMedianDev: num(b.maxMedianDev) }))
      .filter((b) => b.from !== null || b.to !== null || b.maxRate !== null || b.maxMedianDev !== null)
  }
  const from = num(r.bandMin)
  const to = num(r.bandMax)
  return from !== null || to !== null ? [{ from, to, maxRate: null, maxMedianDev: null }] : []
}

/** Coerces any JSON object into a Rule, filling defaults. Does not validate. */
export function normalizeRule(raw: unknown): Rule {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = defaultRule()
  const str = (v: unknown, def: string) => (typeof v === 'string' ? v.trim() : def)
  return {
    id: str(r.id, '') || d.id,
    state: readState(r),
    onReject: r.onReject === 'drop' || r.onReject === 'hold' || r.onReject === 'holdThenNull' ? r.onReject : 'dropThenNull',
    nullAfterSec: num(r.nullAfterSec) ?? d.nullAfterSec,
    path: str(r.path, ''),
    source: str(r.source, ''),
    unit: unitDef(str(r.unit, 'SI')).id,
    min: num(r.min),
    max: num(r.max),
    bands: readBands(r),
    maxRate: num(r.maxRate),
    maxMedianDev: num(r.maxMedianDev),
    // 1 would accept every suspicious value at once (no check at all): the least is 2
    confirmCount: num(r.confirmCount) === 1 ? 2 : (num(r.confirmCount) ?? d.confirmCount),
    staleResetSec: num(r.staleResetSec) ?? d.staleResetSec,
    angle: Boolean(r.angle),
    alertThreshold: r.alertThreshold === undefined ? d.alertThreshold : num(r.alertThreshold),
    recordRejected: r.recordRejected === undefined ? d.recordRejected : Boolean(r.recordRejected),
    note: str(r.note, '')
  }
}

/** Returns a list of problems; empty when the rule is usable. */
export function validateRule(r: Rule): string[] {
  const e: string[] = []
  if (!r.path) e.push('Path is required.')
  else if (!PATH_RE.test(r.path)) e.push('Path may only contain letters, digits, _, -, * and dots.')
  if (r.min !== null && r.max !== null && !(r.min < r.max)) e.push('Min must be below max.')
  r.bands.forEach((b, i) => {
    const name = `Check range ${r.bands.length > 1 ? `${i + 1} ` : ''}`
    if (b.from !== null && b.to !== null && !(b.from < b.to)) e.push(`${name}"from" must be below "to".`)
    if (b.maxRate !== null && !(b.maxRate > 0)) e.push(`${name}max rate must be greater than 0.`)
    if (b.maxMedianDev !== null && !(b.maxMedianDev > 0)) e.push(`${name}median deviation must be greater than 0.`)
  })
  if (r.bands.length > MAX_BANDS) e.push(`At most ${MAX_BANDS} check ranges.`)
  if (r.maxRate !== null && !(r.maxRate > 0)) e.push('Max rate must be greater than 0.')
  if (r.maxMedianDev !== null && !(r.maxMedianDev > 0)) e.push('Median deviation must be greater than 0.')
  if (!Number.isInteger(r.confirmCount) || r.confirmCount < 2 || r.confirmCount > 50) e.push('Confirm after must be a whole number from 2 to 50.')
  if (!(r.staleResetSec >= 1)) e.push('Restart after must be at least 1 s.')
  if (!(r.nullAfterSec >= 1)) e.push('"Null after" must be at least 1 s.')
  if (r.alertThreshold !== null && !(Number.isInteger(r.alertThreshold) && r.alertThreshold >= 1)) e.push('Alert threshold must be a whole number of at least 1, or empty.')
  const bandChecks = r.bands.some((b) => b.maxRate !== null || b.maxMedianDev !== null)
  if (r.min === null && r.max === null && r.maxRate === null && r.maxMedianDev === null && !bandChecks) e.push('Set at least one check: min, max, max rate or median deviation.')
  return e
}

export interface RuleNote {
  level: 'warn' | 'info'
  text: string
  /** shown next to this form field instead of with the other notes */
  field?: string
}

/** Hints about settings that are allowed but don't do what they seem to; they don't block saving. */
export function ruleNotes(r: Rule): RuleNote[] {
  const n: RuleNote[] = []
  const bs = r.bands
  if (bs.length > 0) {
    // the rule's values apply outside the ranges and where a range leaves them empty
    const outside = ruleSegments(r).some((s) => s.kind === 'all')
    if (!outside && r.maxRate !== null && bs.every((b) => b.maxRate !== null))
      n.push({ level: 'info', text: "The rule's max rate is not used: the check ranges cover all values and each has its own." })
    if (!outside && r.maxMedianDev !== null && bs.every((b) => b.maxMedianDev !== null))
      n.push({ level: 'info', text: "The rule's max deviation is not used: the check ranges cover all values and each has its own." })
    for (let i = 0; i < bs.length; i++) {
      for (let j = i + 1; j < bs.length; j++) {
        const a = bs[i]!
        const b = bs[j]!
        // ranges that only touch (0–10 and 10–50) don't count
        if ((a.from ?? -Infinity) < (b.to ?? Infinity) && (b.from ?? -Infinity) < (a.to ?? Infinity)) {
          n.push({ level: 'warn', text: `Check ranges ${i + 1} and ${j + 1} overlap: where they do, range ${i + 1} is used.` })
        }
      }
    }
  }
  if (r.onReject.endsWith('ThenNull') && r.nullAfterSec >= r.staleResetSec) {
    n.push({
      level: 'warn',
      field: 'nullAfterSec',
      text: `Must be shorter than Restart after (${r.staleResetSec} s), otherwise null is never sent: the filter restarts first.`
    })
  }
  return n
}

export interface Segment {
  from: number
  to: number
  /** rejected: beyond min/max; range: inside check range `range`; all: the rule's own thresholds; unchecked: only min/max */
  kind: 'rejected' | 'range' | 'all' | 'unchecked'
  /** 1-based number of the check range that applies */
  range?: number
  /** other ranges that also cover this part (the first one wins) */
  overlaps?: number[]
  maxRate?: number
  maxMedianDev?: number
}

/**
 * What happens to values along the axis, from low to high: the parts beyond
 * min/max, each check range with the thresholds that apply in it, and the
 * unchecked gaps. Values in the rule's unit; open ends are ±Infinity (angles
 * without min/max end at ±180° / ±π). Mirrors evaluate()/thresholdsFor().
 */
export function ruleSegments(r: Rule): Segment[] {
  const half = r.unit === 'deg' ? 180 : Math.PI
  const lo = r.min ?? (r.angle ? -half : -Infinity)
  const hi = r.max ?? (r.angle ? half : Infinity)
  const pts = new Set<number>([lo, hi])
  for (const b of r.bands) for (const x of [b.from, b.to]) if (x !== null && x > lo && x < hi) pts.add(x)
  const xs = [...pts].sort((a, b) => a - b)
  const out: Segment[] = []
  if (r.min !== null) out.push({ from: -Infinity, to: r.min, kind: 'rejected' })
  const opt = (v: number | null) => (v === null ? undefined : v)
  for (let i = 0; i + 1 < xs.length; i++) {
    const a = xs[i]!
    const b = xs[i + 1]!
    const m = a === -Infinity ? (b === Infinity ? 0 : b - 1) : b === Infinity ? a + 1 : (a + b) / 2
    let seg: Segment
    if (r.bands.length === 0) {
      seg = r.maxRate === null && r.maxMedianDev === null ? { from: a, to: b, kind: 'unchecked' } : { from: a, to: b, kind: 'all', maxRate: opt(r.maxRate), maxMedianDev: opt(r.maxMedianDev) }
    } else {
      const hit = r.bands.map((x, k) => ((x.from === null || m >= x.from) && (x.to === null || m <= x.to) ? k : -1)).filter((k) => k >= 0)
      // outside every range the rule's own thresholds apply (none = only min/max)
      if (hit.length === 0)
        seg = r.maxRate === null && r.maxMedianDev === null ? { from: a, to: b, kind: 'unchecked' } : { from: a, to: b, kind: 'all', maxRate: opt(r.maxRate), maxMedianDev: opt(r.maxMedianDev) }
      else {
        const band = r.bands[hit[0]!]!
        seg = { from: a, to: b, kind: 'range', range: hit[0]! + 1, maxRate: opt(band.maxRate ?? r.maxRate), maxMedianDev: opt(band.maxMedianDev ?? r.maxMedianDev) }
        if (hit.length > 1) seg.overlaps = hit.slice(1).map((k) => k + 1)
      }
    }
    const prev = out[out.length - 1]
    const same = (x: Segment, y: Segment) =>
      x.kind === y.kind && x.range === y.range && String(x.overlaps) === String(y.overlaps) && x.maxRate === y.maxRate && x.maxMedianDev === y.maxMedianDev
    if (prev && prev.kind !== 'rejected' && same(prev, seg)) prev.to = b
    else out.push(seg)
  }
  if (r.max !== null) out.push({ from: r.max, to: Infinity, kind: 'rejected' })
  return out
}

export function validateRules(rules: Rule[]): string[] {
  const e: string[] = []
  const ids = new Set<string>()
  rules.forEach((r, i) => {
    const label = r.path || `rule ${i + 1}`
    if (ids.has(r.id)) e.push(`${label}: duplicate id ${r.id}.`)
    ids.add(r.id)
    const twin = rules.findIndex((o) => o.path === r.path && clash(o.source, r.source))
    if (r.path && twin < i) e.push(`${label}: ${clashText(rules[twin]!, r)}`)
    for (const m of validateRule(r)) e.push(`${label}: ${m}`)
  })
  return e
}

/** Converts the user-facing numbers to SI for the filter. */
/**
 * Rules for one path either cover every source (one "any source" rule) or one
 * source each (a rule per source), never both, so they can't conflict.
 */
function clash(a: string, b: string): boolean {
  return a === b || a === '' || b === ''
}

/** Why rule r can't be added next to the existing rule o (same path). */
export function clashText(o: { path: string; source: string }, r: { source: string }): string {
  if (o.source === r.source) return `there is already a rule for ${o.path} and ${o.source ? `source ${o.source}` : 'any source'}.`
  if (o.source === '') return `there is already a rule for ${o.path} for any source; remove it or set its source before adding one for a single source.`
  return `${o.path} already has a rule for source ${o.source}; a rule for any source would conflict with it. Pick a source instead.`
}

/** The existing rule that a new rule for the same path would conflict with, if any. */
export function duplicateOf<T extends { id: string; path: string; source: string }>(
  rules: readonly T[],
  r: { id: string; path: string; source: string }
): T | undefined {
  const path = r.path.trim()
  return path ? rules.find((o) => o.id !== r.id && o.path === path && clash(o.source, r.source)) : undefined
}

export function ruleToSI(r: Rule): RuleSI {
  const abs = (v: number | null) => (v === null ? undefined : toSI(v, r.unit))
  const dif = (v: number | null) => (v === null ? undefined : deltaToSI(v, r.unit))
  return {
    min: abs(r.min),
    max: abs(r.max),
    bands: r.bands.map((b) => ({ from: abs(b.from), to: abs(b.to), maxRate: dif(b.maxRate), maxMedianDev: dif(b.maxMedianDev) })),
    maxRate: dif(r.maxRate),
    maxMedianDev: dif(r.maxMedianDev),
    confirmCount: r.confirmCount,
    staleResetMs: r.staleResetSec * 1000,
    angle: r.angle
  }
}
