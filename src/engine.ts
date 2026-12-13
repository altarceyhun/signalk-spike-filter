// The server side: applies the rules to incoming deltas, keeps counters, the
// rejection log, alerts and the raw traces for the live chart. Independent
// of the Signal K app object so it can be tested directly.

import { evaluate, newState, type FilterState, type RuleSI, type Verdict } from './filter.js'
import { Ring, type RejectionEntry } from './log.js'
import { pathMatches, Resolver } from './match.js'
import { REJECTED_PREFIX, ruleToSI, type Rule } from './rules.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface RuleStats {
  checked: number
  rejected: number
  wouldReject: number
  lastRejection?: RejectionEntry
}

interface Stream {
  filter: FilterState
  lastAccepted?: number
  /** last accepted time, or when the stream was first seen */
  since: number
  nullSent: boolean
}

export interface TraceSample {
  t: number
  v: number
  path: string
  source: string
  /** undefined when no rule applies */
  accept?: boolean
  reason?: string
  confirmed?: boolean
}

interface Watch {
  id: string
  path: string
  source: string
  samples: TraceSample[]
  lastPoll: number
}

export const TRACE_KEEP_MS = 15 * 60 * 1000
export const TRACE_MAX_SAMPLES = 20000
export const WATCH_EXPIRE_MS = 2 * 60 * 1000
export const MAX_WATCHES = 5
export const ALERT_WINDOW_MS = 60 * 1000
export const ALERT_CLEAR_MS = 5 * 60 * 1000

export type Notify = (path: string, value: { state: string; method: string[]; message: string }) => void

type Outcome = { kind: 'pass' } | { kind: 'drop' } | { kind: 'replace'; value: number | null }

/** Notification path of an alert: one per path and source, so two sources never clear each other's alert. */
export function alertPath(leaf: string, src: string): string {
  const key = src.replace(/[^A-Za-z0-9_-]/g, '_')
  return `notifications.spikeFilter.${leaf}` + (key ? `.${key}` : '')
}

export class Engine {
  private rules: Rule[] = []
  private ruleSI = new Map<string, RuleSI>()
  private resolver = new Resolver<Rule>([])
  private streams = new Map<string, Stream>()
  private stats = new Map<string, RuleStats>()
  private watches = new Map<string, Watch>()
  private alerts = new Map<string, { times: number[]; active: boolean; lastReject: number; path: string; note: string }>()
  readonly log = new Ring<RejectionEntry>(100)
  bypass = false
  /** rejected values of the update being processed, published under REJECTED_PREFIX */
  private recorded: { path: string; value: number }[] = []

  constructor(
    private readonly notify: Notify,
    private readonly now: () => number = Date.now
  ) {}

  setRules(rules: Rule[]) {
    this.rules = rules
    this.ruleSI = new Map(rules.map((r) => [r.id, ruleToSI(r)]))
    this.resolver.setRules(rules)
    this.streams.clear()
    for (const id of [...this.stats.keys()]) if (!this.ruleSI.has(id)) this.stats.delete(id)
  }

  getRules(): Rule[] {
    return this.rules
  }

  setBypass(on: boolean) {
    if (on === this.bypass) return
    this.bypass = on
    this.notify('notifications.spikeFilter.bypass', {
      state: on ? 'alert' : 'normal',
      method: on ? ['visual'] : [],
      message: on ? 'Spike filter bypassed: all values pass unfiltered' : 'Spike filter active'
    })
  }

  /** Clears every notification this engine raised; call when the plugin stops. */
  shutdown() {
    for (const a of this.alerts.values()) {
      if (!a.active) continue
      a.active = false
      a.times = []
      this.notify(a.note, { state: 'normal', method: [], message: `${a.path}: spike filter stopped` })
    }
    if (this.bypass) {
      this.notify('notifications.spikeFilter.bypass', { state: 'normal', method: [], message: 'Spike filter stopped' })
    }
  }

  getStats(): Record<string, RuleStats> {
    return Object.fromEntries(this.stats)
  }

  activeAlerts(): string[] {
    return [...this.alerts.values()].filter((a) => a.active).map((a) => a.path)
  }

  resetStats() {
    this.stats.clear()
  }

  private active(): boolean {
    return this.rules.some((r) => r.state !== 'off') || this.watches.size > 0
  }

  /**
   * Returns the delta to forward (the same object when nothing changed), or
   * undefined when nothing is left of it.
   */
  process(delta: any, selfContext?: string): any | undefined {
    if (!this.active() || !delta || !Array.isArray(delta.updates)) return delta
    const ctx = delta.context
    if (ctx && ctx !== selfContext && ctx !== 'vessels.self') return delta
    const t = this.now()
    let changed = false
    const updates: any[] = []
    for (const u of delta.updates) {
      if (!u || !Array.isArray(u.values)) {
        updates.push(u)
        continue
      }
      const src: string = u.$source ?? ''
      const values: any[] = []
      let uChanged = false
      this.recorded = []
      for (const pv of u.values) {
        const out = this.processValue(pv?.path, pv?.value, src, t)
        if (out === pv.value) values.push(pv)
        else {
          uChanged = true
          if (out !== DROP) values.push({ ...pv, value: out })
        }
      }
      if (this.recorded.length > 0) {
        uChanged = true
        values.push(...this.recorded)
        this.recorded = []
      }
      if (!uChanged) updates.push(u)
      else {
        changed = true
        if (values.length > 0 || (Array.isArray(u.meta) && u.meta.length > 0)) updates.push({ ...u, values })
      }
    }
    if (!changed) return delta
    if (updates.length === 0) return undefined
    return { ...delta, updates }
  }

  private processValue(path: unknown, value: unknown, src: string, t: number): unknown {
    if (typeof path !== 'string' || path.startsWith(REJECTED_PREFIX)) return value
    if (typeof value === 'number') {
      const o = this.checkLeaf(path, src, value, t, false)
      return o.kind === 'pass' ? value : o.kind === 'drop' ? DROP : o.value
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      let copy: Record<string, unknown> | undefined
      for (const [k, v] of Object.entries(value)) {
        if (typeof v !== 'number') continue
        const o = this.checkLeaf(path + '.' + k, src, v, t, true)
        if (o.kind === 'pass') continue
        copy ??= { ...(value as Record<string, unknown>) }
        if (o.kind === 'drop') delete copy[k]
        else copy[k] = o.value
      }
      if (!copy) return value
      return Object.keys(copy).length === 0 ? DROP : copy
    }
    return value
  }

  private checkLeaf(leaf: string, src: string, v: number, t: number, subKey: boolean): Outcome {
    const rule = this.resolver.get(leaf, src)
    if (!rule) {
      this.trace(leaf, src, t, v, undefined)
      return PASS
    }
    const si = this.ruleSI.get(rule.id)!
    const key = rule.id + '\u0000' + leaf + '\u0000' + src
    let s = this.streams.get(key)
    if (!s) {
      s = { filter: newState(), since: t, nullSent: false }
      this.streams.set(key, s)
    }
    const verdict = evaluate(si, s.filter, v, t)
    const st = this.statsFor(rule.id)
    st.checked++
    this.trace(leaf, src, t, v, verdict)
    if (verdict.accept) {
      s.lastAccepted = v
      s.since = t
      s.nullSent = false
      return PASS
    }

    this.noteAlert(rule, leaf, src, t)
    if (rule.recordRejected) this.recorded.push({ path: REJECTED_PREFIX + leaf, value: v })
    const entry = (action: RejectionEntry['action']): RejectionEntry => ({
      t,
      ruleId: rule.id,
      path: leaf,
      source: src,
      value: v,
      reason: verdict.reason ?? '',
      action
    })
    if (rule.state === 'monitor' || this.bypass) {
      st.wouldReject++
      const e = entry('monitored')
      st.lastRejection = e
      this.log.push(e)
      return PASS
    }
    st.rejected++
    let outcome: Outcome
    let action: RejectionEntry['action']
    if (subKey || rule.onReject === 'hold') {
      // sub-keys always hold, so the other keys of the object keep flowing
      if (s.lastAccepted !== undefined) {
        outcome = { kind: 'replace', value: s.lastAccepted }
        action = 'held'
      } else {
        outcome = DROPPED
        action = 'dropped'
      }
    } else if (rule.onReject === 'holdThenNull') {
      // the last good value until nullAfterSec without one, then null once, then nothing
      if (t - s.since < rule.nullAfterSec * 1000 && s.lastAccepted !== undefined) {
        outcome = { kind: 'replace', value: s.lastAccepted }
        action = 'held'
      } else if (!s.nullSent) {
        s.nullSent = true
        outcome = { kind: 'replace', value: null }
        action = 'nulled'
      } else {
        outcome = DROPPED
        action = 'dropped'
      }
    } else if (rule.onReject === 'dropThenNull' && !s.nullSent && t - s.since >= rule.nullAfterSec * 1000) {
      s.nullSent = true
      outcome = { kind: 'replace', value: null }
      action = 'nulled'
    } else {
      outcome = DROPPED
      action = 'dropped'
    }
    const e = entry(action)
    st.lastRejection = e
    this.log.push(e)
    return outcome
  }

  private statsFor(id: string): RuleStats {
    let st = this.stats.get(id)
    if (!st) {
      st = { checked: 0, rejected: 0, wouldReject: 0 }
      this.stats.set(id, st)
    }
    return st
  }

  // ---- alerts ----

  private noteAlert(rule: Rule, leaf: string, src: string, t: number) {
    if (rule.alertThreshold === null) return
    const key = leaf + '\u0000' + src
    let a = this.alerts.get(key)
    if (!a) {
      a = { times: [], active: false, lastReject: t, path: leaf, note: alertPath(leaf, src) }
      this.alerts.set(key, a)
    }
    a.times.push(t)
    a.lastReject = t
    while (a.times.length && a.times[0]! < t - ALERT_WINDOW_MS) a.times.shift()
    if (!a.active && a.times.length > rule.alertThreshold) {
      a.active = true
      this.notify(a.note, {
        state: 'warn',
        method: ['visual'],
        message: `${leaf}${src ? ` (${src})` : ''}: ${a.times.length} spikes rejected in 60 s, sensor unreliable`
      })
    }
  }

  // ---- live trace ----

  addWatch(path: string, source: string): string {
    if (this.watches.size >= MAX_WATCHES) {
      const oldest = [...this.watches.values()].sort((a, b) => a.lastPoll - b.lastPoll)[0]!
      this.watches.delete(oldest.id)
    }
    const id = Math.random().toString(36).slice(2, 10)
    this.watches.set(id, { id, path, source, samples: [], lastPoll: this.now() })
    return id
  }

  readWatch(id: string, since: number): TraceSample[] | undefined {
    const w = this.watches.get(id)
    if (!w) return undefined
    w.lastPoll = this.now()
    return w.samples.filter((s) => s.t > since)
  }

  removeWatch(id: string) {
    this.watches.delete(id)
  }

  private trace(leaf: string, src: string, t: number, v: number, verdict: Verdict | undefined) {
    if (this.watches.size === 0) return
    for (const w of this.watches.values()) {
      if (w.source && w.source !== src) continue
      if (!pathMatches(w.path, leaf)) continue
      w.samples.push({ t, v, path: leaf, source: src, accept: verdict?.accept, reason: verdict?.reason, confirmed: verdict?.confirmed })
      if (w.samples.length > TRACE_MAX_SAMPLES) w.samples.splice(0, w.samples.length - TRACE_MAX_SAMPLES)
    }
  }

  /** Housekeeping: call every few seconds. */
  tick() {
    const t = this.now()
    for (const a of this.alerts.values()) {
      if (a.active && t - a.lastReject > ALERT_CLEAR_MS) {
        a.active = false
        a.times = []
        this.notify(a.note, { state: 'normal', method: [], message: `${a.path}: no spikes for 5 minutes` })
      }
    }
    for (const w of this.watches.values()) {
      if (t - w.lastPoll > WATCH_EXPIRE_MS) this.watches.delete(w.id)
      else {
        const cut = t - TRACE_KEEP_MS
        let i = 0
        while (i < w.samples.length && w.samples[i]!.t < cut) i++
        if (i) w.samples.splice(0, i)
      }
    }
  }
}

const DROP = Symbol('drop')
const PASS: Outcome = { kind: 'pass' }
const DROPPED: Outcome = { kind: 'drop' }
