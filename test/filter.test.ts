import { describe, expect, it } from 'vitest'
import { diff, evaluate, heldValues, median, newState, runSeries, type RuleSI } from '../src/filter.js'
import { defaultRule, ruleToSI } from '../src/rules.js'

const series = (vs: number[], stepMs = 1000) => vs.map((v, i) => ({ v, t: 1_000_000 + i * stepMs }))
const accepted = (r: RuleSI, vs: number[], stepMs = 1000) => runSeries(r, series(vs, stepMs)).map((x) => x.accept)

const depth = (over: Partial<Parameters<typeof defaultRule>[0]> = {}) =>
  ruleToSI(defaultRule({ path: 'environment.depth.belowTransducer', unit: 'm', min: 0, max: 300, maxRate: 10, maxMedianDev: 20, ...over }))

describe('filter', () => {
  it('drops a 1200 m reading by the absolute limit', () => {
    expect(accepted(depth(), [10, 1200, 10])).toEqual([true, false, true])
  })

  it('never accepts a value outside the limits, however often it repeats', () => {
    expect(accepted(depth(), [10, 1200, 1200, 1200, 1200])).toEqual([true, false, false, false, false])
  })

  it('checks only inside the ranges when the rule itself has no rate/deviation', () => {
    const r = depth({ maxRate: null, maxMedianDev: null, confirmCount: 2, bands: [{ from: 0, to: 10, maxRate: 1, maxMedianDev: 1 }, { from: 50, to: null, maxRate: 1, maxMedianDev: 1 }] })
    // a jump to 5 m is in 0–10: checked and rejected; 30 m lies between the ranges: accepted unchecked;
    // 80 m is in the second range: checked and rejected
    expect(accepted(r, [20, 20, 5, 20, 30, 30, 80])).toEqual([true, true, false, true, true, true, false])
  })

  it('uses each range’s own thresholds (shallow tight, deep loose)', () => {
    const r = depth({ maxRate: 10, maxMedianDev: 20, bands: [{ from: 0, to: 10, maxRate: null, maxMedianDev: 2 }, { from: 50, to: null, maxRate: null, maxMedianDev: null }] })
    // the real 11:30 dip 4 → 0.8 m on 12 Dec: 3.2 m from the median, rejected by the 2 m of 0–10 m
    expect(accepted(r, [4.1, 4.0, 4.1, 0.8, 4.0])).toEqual([true, true, true, false, true])
    // at depth the rule's 20 m applies: an 8 m wobble passes
    expect(accepted(r, [80, 81, 80, 88, 80])).toEqual([true, true, true, true, true])
  })

  it("uses the rule's own thresholds outside the ranges", () => {
    const r = depth({ maxRate: 1, maxMedianDev: 1, confirmCount: 2, bands: [{ from: 0, to: 10, maxRate: 5, maxMedianDev: 5 }] })
    // 20 → 30 m lies outside 0–10 m: the rule's 1 m/s applies and rejects it; 4 → 7 m inside: 5 m/s, accepted
    expect(accepted(r, [20, 20, 30, 20])).toEqual([true, true, false, true])
    expect(accepted(r, [4, 4, 7, 7])).toEqual([true, true, true, true])
  })

  it('leaves values outside the check range unchecked (band >= 50 m)', () => {
    // recorded false returns, 2026-12-09 22:32
    const real = [4.36, 4.33, 1.22, 4.33, 1.35, 4.3]
    expect(accepted(depth({ maxRate: null, maxMedianDev: null, bands: [{ from: 50, to: null, maxRate: 10, maxMedianDev: 20 }] }), real).every(Boolean)).toBe(true)
  })

  it('drops the recorded false returns when the whole range is checked', () => {
    const r = depth({ maxRate: 1, maxMedianDev: 1 })
    expect(accepted(r, [4.36, 4.33, 1.22, 4.33, 1.35, 4.3])).toEqual([true, true, false, true, false, true])
  })

  it('accepts a real step change on the second consecutive reading', () => {
    const r = depth({ maxRate: 2, maxMedianDev: 2 })
    const v = runSeries(r, series([10, 10, 3, 3, 3]))
    expect(v.map((x) => x.accept)).toEqual([true, true, false, true, true])
    expect(v[3]!.confirmed).toBe(true)
  })

  it('needs confirmCount readings in a row', () => {
    const r = depth({ maxRate: 2, maxMedianDev: 2, confirmCount: 3 })
    expect(accepted(r, [10, 10, 3, 3, 3, 3])).toEqual([true, true, false, false, true, true])
  })

  it('restarts the confirmation when the suspicious values disagree', () => {
    const r = depth({ maxRate: 2, maxMedianDev: 2 })
    expect(accepted(r, [10, 10, 30, 3, 10])).toEqual([true, true, false, false, true])
  })

  it('handles the recorded pypilot roll glitch (2026-12-09 11:40)', () => {
    const roll = [0.0016, 1.91, 1.27, 1.04, 0.52, 0.42, 0.31, 0.17, 0.15, 0.11, 0.08]
    const base = { path: 'navigation.attitude.roll', unit: 'deg', min: -90, max: 90, maxRate: 60, maxMedianDev: 30, angle: true }
    const strict = ruleToSI(defaultRule({ ...base, confirmCount: 5 }))
    const loose = ruleToSI(defaultRule({ ...base, confirmCount: 2 }))
    // 1.91 rad = 109°, beyond the ±90° limit in both cases
    expect(accepted(strict, roll, 600)[1]).toBe(false)
    const s = accepted(strict, roll, 600)
    // with 5 confirmations every value more than 30° from the median stays out
    expect(s.slice(2, 4)).toEqual([false, false])
    const l = runSeries(loose, series(roll, 600))
    expect(l.slice(2).some((x) => x.confirmed)).toBe(true)
  })

  it('treats angles across ±180° as close', () => {
    expect(diff((179 * Math.PI) / 180, (-179 * Math.PI) / 180, true)).toBeCloseTo((-2 * Math.PI) / 180)
    const r = ruleToSI(defaultRule({ path: 'x', unit: 'deg', maxRate: 10, maxMedianDev: 10, angle: true }))
    expect(accepted(r, [178, 179, -179, -178].map((d) => (d * Math.PI) / 180))).toEqual([true, true, true, true])
  })

  it('takes the median of angles around the wrap', () => {
    const d = (x: number) => (x * Math.PI) / 180
    const m = median([d(179), d(-179), d(178)], true)
    expect(Math.abs(diff(m, d(179), true))).toBeLessThan(1e-9)
  })

  it('accepts the first value after a long gap (stale reset)', () => {
    const r = depth({ maxRate: 1, maxMedianDev: 1, staleResetSec: 30 })
    const st = newState()
    expect(evaluate(r, st, 10, 0).accept).toBe(true)
    expect(evaluate(r, st, 40, 1000).accept).toBe(false)
    expect(evaluate(r, st, 40, 41_000)).toMatchObject({ accept: true, fresh: true })
  })

  it('reports rate and median information for tooltips', () => {
    const r = depth({ maxRate: 2, maxMedianDev: 2 })
    const v = runSeries(r, series([10, 10, 50]))
    expect(v[2]).toMatchObject({ accept: false, reason: 'rate', median: 10 })
    expect(v[2]!.rate).toBeCloseTo(40)
  })
})

describe('heldValues', () => {
  const ss = series([5, 6, 99, 99, 99, 7], 1000)
  const vd = ss.map((s) => ({ accept: s.v !== 99 }))
  it('holds the last good value while rejected', () => {
    expect(heldValues('hold', 1000, ss, vd)).toEqual([null, null, 6, 6, 6, null])
  })
  it('stops holding after nullAfter without an accepted value', () => {
    expect(heldValues('holdThenNull', 2500, ss, vd)).toEqual([null, null, 6, 6, null, null])
  })
  it('holds nothing before the first accepted value or when dropping', () => {
    const v2 = [{ accept: false }, ...vd.slice(1)]
    expect(heldValues('hold', 1000, ss, v2)[0]).toBeNull()
    expect(heldValues('dropThenNull', 1000, ss, vd).every((x) => x === null)).toBe(true)
  })
})
