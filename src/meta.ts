// Checks a rule against the path's Signal K metadata (zones, displayScale).
// Shared with the browser.

import { ruleToSI, type Rule } from './rules.js'
import { fromSI, unitDef } from './units.js'

export interface Zone {
  lower?: number
  upper?: number
  state?: string
  message?: string
}

export interface PathMeta {
  units?: string
  zones?: Zone[] | null
  displayScale?: { lower?: number; upper?: number; type?: string } | null
}

export interface MetaNote {
  level: 'warn' | 'info'
  text: string
}

const ALERT_STATES = new Set(['warn', 'alert', 'alarm', 'emergency'])

export function metadataNotes(rule: Rule, meta: PathMeta | undefined): MetaNote[] {
  if (!meta) return []
  const notes: MetaNote[] = []
  const si = ruleToSI(rule)
  const u = rule.unit
  const label = unitDef(u).id === 'SI' ? '' : ` ${unitDef(u).label}`
  const f = (v: number) => `${Number(fromSI(v, u).toPrecision(4))}${label}`
  const range = (lo: number, hi: number) =>
    lo === -Infinity ? `below ${f(hi)}` : hi === Infinity ? `above ${f(lo)}` : `${f(lo)} – ${f(hi)}`
  const min = si.min ?? -Infinity
  const max = si.max ?? Infinity

  for (const z of meta.zones ?? []) {
    if (!z || !ALERT_STATES.has(String(z.state))) continue
    const lo = typeof z.lower === 'number' ? z.lower : -Infinity
    const hi = typeof z.upper === 'number' ? z.upper : Infinity
    const name = `${z.state} zone${z.message ? ` "${z.message}"` : ''} (${range(lo, hi)})`
    if (hi < min || lo > max) {
      notes.push({ level: 'warn', text: `The ${name} lies entirely outside min/max: this alarm can never trigger.` })
      continue
    }
    if (lo < min || hi > max) {
      notes.push({ level: 'warn', text: `Part of the ${name} lies outside min/max: values there are rejected and won't raise the alarm.` })
    }
    // rate/median checks inside the zone delay a sudden entry
    const bands = si.bands?.length ? si.bands : [{}]
    const touches = bands.some((b) => lo <= (b.to ?? Infinity) && hi >= (b.from ?? -Infinity))
    const anyCheck = si.maxRate !== undefined || si.maxMedianDev !== undefined || (si.bands ?? []).some((b) => b.maxRate !== undefined || b.maxMedianDev !== undefined)
    const checked = anyCheck && rule.confirmCount > 1
    if (checked && touches) {
      notes.push({
        level: 'info',
        text: `A sudden jump into the ${name} looks like a spike: it is held back until it repeats ${rule.confirmCount} times, so the alarm can come ${rule.confirmCount - 1} reading(s) late.`
      })
    }
  }

  const ds = meta.displayScale
  if (ds) {
    if (typeof ds.lower === 'number' && si.min !== undefined && si.min > ds.lower) {
      notes.push({ level: 'warn', text: `The gauge scale starts at ${f(ds.lower)}, but values below min ${f(si.min)} are rejected.` })
    }
    if (typeof ds.upper === 'number' && si.max !== undefined && si.max < ds.upper) {
      notes.push({ level: 'warn', text: `The gauge scale goes up to ${f(ds.upper)}, but values above max ${f(si.max)} are rejected.` })
    }
  }
  return notes
}
