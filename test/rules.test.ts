import { describe, expect, it } from 'vitest'
import { overlaps, pathMatches, resolve } from '../src/match.js'
import { defaultRule, normalizeRule, ruleNotes, ruleSegments, ruleToSI, validateRule, validateRules } from '../src/rules.js'
import { suggest } from '../src/suggest.js'
import { TEMPLATES } from '../src/templates.js'
import { defaultUnit, deltaToSI, fromSI, toSI, unitsFor } from '../src/units.js'
import { metadataNotes } from '../src/meta.js'
import { runSeries } from '../src/filter.js'

describe('units', () => {
  it('converts knots, degrees and Celsius', () => {
    expect(toSI(1, 'kn')).toBeCloseTo(0.514444)
    expect(toSI(180, 'deg')).toBeCloseTo(Math.PI)
    expect(toSI(20, 'C')).toBeCloseTo(293.15)
    expect(fromSI(293.15, 'C')).toBeCloseTo(20)
    // a difference of 5 °C is 5 K, not 278 K
    expect(deltaToSI(5, 'C')).toBe(5)
    expect(deltaToSI(9, 'F')).toBeCloseTo(5)
  })

  it('converts a rule to SI', () => {
    const si = ruleToSI(defaultRule({ path: 'a', unit: 'kn', min: 0, max: 20, maxRate: 3 }))
    expect(si.max).toBeCloseTo(10.2889)
    expect(si.maxRate).toBeCloseTo(1.5433)
    expect(si.maxMedianDev).toBeUndefined()
  })
})

describe('rules', () => {
  it('records rejected values by default, also for rules saved before the option existed', () => {
    expect(defaultRule().recordRejected).toBe(true)
    expect(normalizeRule({ path: 'a.b' }).recordRejected).toBe(true)
    expect(normalizeRule({ path: 'a.b', recordRejected: false }).recordRejected).toBe(false)
  })

  it('accepts every template', () => {
    for (const t of TEMPLATES) expect(validateRule(defaultRule(t.rule)), t.name).toEqual([])
  })

  it('rejects bad rules with readable messages', () => {
    expect(validateRule(defaultRule({ path: '' }))).toContain('Path is required.')
    expect(validateRule(defaultRule({ path: 'a b', min: 1 }))).toContain('Path may only contain letters, digits, _, -, * and dots.')
    expect(validateRule(defaultRule({ path: 'a', min: 5, max: 1 }))).toContain('Min must be below max.')
    expect(validateRule(defaultRule({ path: 'a' }))).toContain('Set at least one check: min, max, max rate or median deviation.')
    expect(validateRule(defaultRule({ path: 'a', min: 0, confirmCount: 0 }))).toContain('Confirm after must be a whole number from 2 to 50.')
  })

  it('finds duplicate ids', () => {
    const r = defaultRule({ id: 'x', path: 'a', min: 0 })
    expect(validateRules([r, { ...r }])[0]).toMatch(/duplicate id/)
  })

  it('normalizes imported JSON', () => {
    const r = normalizeRule({ path: ' environment.depth.* ', min: '0', max: '', state: 'filter', unit: 'nope' })
    expect(r).toMatchObject({ path: 'environment.depth.*', min: 0, max: null, state: 'filter', unit: 'SI', confirmCount: 2 })
    expect(r.id).toMatch(/\w+/)
  })
})

describe('match', () => {
  it('matches wildcards across dots', () => {
    expect(pathMatches('environment.depth.*', 'environment.depth.belowKeel')).toBe(true)
    expect(pathMatches('electrical.batteries.*.voltage', 'electrical.batteries.house.voltage')).toBe(true)
    expect(pathMatches('environment.depth.*', 'environment.depthX')).toBe(false)
    expect(pathMatches('navigation.speedThroughWater', 'navigation.speedThroughWaterReferenceType')).toBe(false)
  })

  const r = (id: string, path: string, source = '', on = true) => ({ id, path, source, state: on ? 'monitor' : 'off' })

  it('lets the most specific rule win', () => {
    const rules = [r('wild', 'environment.*'), r('depth', 'environment.depth.*'), r('exact', 'environment.depth.belowKeel'), r('src', 'environment.depth.*', 'can0.115')]
    expect(resolve(rules, 'environment.depth.belowKeel', 'can0.115').winner?.id).toBe('exact')
    expect(resolve(rules, 'environment.depth.belowSurface', 'can0.115').winner?.id).toBe('src')
    expect(resolve(rules, 'environment.depth.belowSurface', 'other').winner?.id).toBe('depth')
    expect(resolve(rules, 'environment.depth.belowSurface', 'other').shadowed.map((x) => x.id)).toEqual(['wild'])
  })

  it('ignores disabled rules', () => {
    expect(resolve([r('a', 'x', '', false)], 'x', undefined).winner).toBeUndefined()
  })

  it('reports overlapping rules', () => {
    const rules = [r('a', 'environment.depth.*'), r('b', 'environment.depth.belowKeel'), r('c', 'navigation.*')]
    expect(overlaps(rules, rules[0]!).map((x) => x.id)).toEqual(['b'])
    expect(overlaps(rules, rules[2]!)).toEqual([])
  })
})

describe('suggest', () => {
  it('suggests thresholds that keep the noise and reject the spike', () => {
    // a slowly varying depth with sounder noise, one spike
    const samples = Array.from({ length: 3600 }, (_, i) => ({ t: i * 1000, v: 10 + Math.sin(i / 300) * 2 + Math.sin(i * 7.3) * 0.05 }))
    const s = suggest(samples, false)!
    expect(s).toBeDefined()
    samples[1800] = { t: 1800 * 1000, v: 60 }
    const rule = { min: s.min, max: s.max, maxRate: s.maxRate, maxMedianDev: s.maxMedianDev, confirmCount: 2, staleResetMs: 30000, angle: false }
    const verdicts = runSeries(rule, samples)
    const rejected = verdicts.map((v, i) => (v.accept ? -1 : i)).filter((i) => i >= 0)
    expect(rejected).toEqual([1800])
  })

  it('needs enough samples', () => {
    expect(suggest([{ t: 0, v: 1 }], false)).toBeUndefined()
  })
})

describe('migration', () => {
  it('maps 0.1.0 enabled + mode to state', () => {
    expect(normalizeRule({ path: 'a', enabled: false, mode: 'filter' }).state).toBe('off')
    expect(normalizeRule({ path: 'a', enabled: true, mode: 'filter' }).state).toBe('filter')
    expect(normalizeRule({ path: 'a', enabled: true, mode: 'monitor' }).state).toBe('monitor')
    expect(normalizeRule({ path: 'a' }).state).toBe('monitor')
  })

  it('off rules never match', () => {
    expect(resolve([{ id: 'a', path: 'x', source: '', state: 'off' }], 'x', undefined).winner).toBeUndefined()
  })
})

describe('units for a path', () => {
  it('offers only units of the same kind', () => {
    expect(unitsFor('m').map((u) => u.id)).toEqual(['m', 'ft', 'fathom', 'nm'])
    expect(unitsFor('K').map((u) => u.id)).toEqual(['C', 'F', 'K'])
    expect(unitsFor(undefined).length).toBeGreaterThan(20)
  })

  it('prefers the displayUnits target, if it fits', () => {
    expect(defaultUnit('m/s', 'kn')).toBe('kn')
    expect(defaultUnit('m', 'degree')).toBe('m')
    expect(defaultUnit('K', 'celsius')).toBe('C')
    expect(defaultUnit('rad', undefined)).toBe('deg')
  })
})

describe('metadata notes', () => {
  const soc = { units: 'ratio', zones: [{ lower: 0, upper: 0.2, state: 'alert', message: 'Battery low' }] }

  it('warns when an alarm zone lies outside min/max', () => {
    const r = defaultRule({ path: 'electrical.batteries.house.capacity.stateOfCharge', unit: '%', min: 25, max: 100 })
    const n = metadataNotes(r, soc)
    expect(n[0]).toMatchObject({ level: 'warn' })
    expect(n[0]!.text).toMatch(/can never trigger/)
  })

  it('tells which part of a cut zone can still trigger', () => {
    const r = defaultRule({ path: 'x', unit: '%', min: 10, max: 100 })
    const n = metadataNotes(r, soc)[0]!
    expect(n.level).toBe('info')
    expect(n.text).toBe('The alert zone "Battery low" (0 % – 20 %) can still trigger between 10 % and 20 %. Values below min 10 % are rejected, so keep min beyond the real values you expect.')
  })

  it('does not warn about an open-ended zone that starts inside min/max', () => {
    const temp = { units: 'K', zones: [{ lower: 368.15, state: 'alarm' }] }
    const r = defaultRule({ path: 'propulsion.main.temperature', unit: 'C', min: 0, max: 110 })
    const n = metadataNotes(r, temp)
    expect(n.some((x) => x.level === 'warn')).toBe(false)
    expect(n[0]!.text).toMatch(/can still trigger between 95 °C and 110 °C/)
  })

  it('tells about the confirmation delay inside a checked zone', () => {
    const r = defaultRule({ path: 'x', unit: '%', min: 0, max: 100, maxRate: 5 })
    const n = metadataNotes(r, soc)
    expect(n).toHaveLength(1)
    expect(n[0]).toMatchObject({ level: 'info' })
  })

  it('is quiet when the rule fits', () => {
    const r = defaultRule({ path: 'x', unit: '%', min: 0, max: 100 })
    expect(metadataNotes(r, soc)).toEqual([])
    expect(metadataNotes(r, undefined)).toEqual([])
  })

  it('compares with displayScale', () => {
    const r = defaultRule({ path: 'x', unit: 'm', min: 1, max: 50 })
    const n = metadataNotes(r, { units: 'm', displayScale: { lower: 0, upper: 100 } })
    expect(n.map((x) => x.text)).toEqual([
      'The gauge scale starts at 0 m, but values below min 1 m are rejected.',
      'The gauge scale goes up to 100 m, but values above max 50 m are rejected.'
    ])
  })
})

describe('source tracker', () => {
  it('lists every source of a path, also sub-keys, and forgets old ones', async () => {
    const { SourceTracker } = await import('../src/sources.js')
    const st = new SourceTracker()
    const d = (src: string, path: string, value: unknown) => ({ context: 'vessels.self', updates: [{ $source: src, values: [{ path, value }] }] })
    st.observe(d('can0.1', 'environment.wind.speedApparent', 3), 'vessels.self', 0)
    st.observe(d('AdvancedWind', 'environment.wind.speedApparent', 3.1), 'vessels.self', 1000)
    st.observe(d('pypilot', 'navigation.attitude', { roll: 0.1, pitch: 0 }), 'vessels.self', 1000)
    st.observe({ ...d('ais', 'navigation.speedOverGround', 1), context: 'vessels.urn:mrn:imo:mmsi:1' }, 'vessels.urn:mrn:imo:mmsi:2', 1000)
    expect(st.list(2000)).toEqual({
      'environment.wind.speedApparent': ['AdvancedWind', 'can0.1'],
      'navigation.attitude.roll': ['pypilot'],
      'navigation.attitude.pitch': ['pypilot']
    })
    expect(st.list(10 * 60_000 + 500)['environment.wind.speedApparent']).toEqual(['AdvancedWind'])
  })
})

describe('templates against spikes seen in this boat’s history', () => {
  it('depth below keel has no sensor alert (out of range is normal)', () => {
    const t = TEMPLATES.find((x) => x.name === 'Depth below keel')!
    expect(defaultRule(t.rule).alertThreshold).toBeNull()
  })
  const run = async (name: string, values: number[]) => {
    const { runSeries } = await import('../src/filter.js')
    const t = TEMPLATES.find((x) => x.name === name)!
    const r = ruleToSI(defaultRule(t.rule))
    return runSeries(r, values.map((v, i) => ({ t: i * 1000, v: toSI(v, t.rule.unit!) }))).map((x) => x.accept)
  }
  it('apparent wind 2 → 36 kn for one second is rejected', async () => {
    expect(await run('Apparent wind speed', [4.11, 3.12, 36.26, 2.1, 3.5])).toEqual([true, true, false, true, true])
  })
  it('speed through water 0 → 2.5 kn for one second is rejected', async () => {
    expect(await run('Speed through water', [0, 0, 2.53, 0, 0])).toEqual([true, true, false, true, true])
  })
  it('roll glitch to 110° is rejected', async () => {
    const out = await run('Roll', [0.2, 0.24, 110.74, 92.74, 70.08, 45, 20, 5, 0.3])
    expect(out.slice(2, 6)).toEqual([false, false, false, false])
  })
})

describe('check ranges', () => {
  it('reads the 0.1 bandMin / bandMax as one range', () => {
    expect(normalizeRule({ path: 'a', bandMin: 50, bandMax: '' }).bands).toEqual([{ from: 50, to: null, maxRate: null, maxMedianDev: null }])
    expect(normalizeRule({ path: 'a' }).bands).toEqual([])
    expect(normalizeRule({ path: 'a', bands: [{ from: 0, to: 10 }, { from: null, to: null }, { from: 50 }] }).bands).toEqual([
      { from: 0, to: 10, maxRate: null, maxMedianDev: null },
      { from: 50, to: null, maxRate: null, maxMedianDev: null }
    ])
  })
  it('validates each range', () => {
    expect(validateRule(defaultRule({ path: 'a', min: 0, bands: [{ from: 10, to: 0, maxRate: null, maxMedianDev: null }, { from: 50, to: null, maxRate: -1, maxMedianDev: null }] })).join()).toMatch(/range 1.*range 2 max rate/)
  })
})

describe('one rule per path and source', () => {
  it('one rule per path and source; any source excludes single sources', async () => {
    const { duplicateOf } = await import('../src/rules.js')
    const a = defaultRule({ id: 'a', path: 'environment.depth.belowKeel', min: 0 })
    const b = defaultRule({ id: 'b', path: 'environment.depth.belowKeel', min: 0 })
    const c = defaultRule({ id: 'c', path: 'environment.depth.belowKeel', source: 'can0.115', min: 0 })
    expect(validateRules([a, b]).join()).toMatch(/already a rule/)
    const d = defaultRule({ id: 'd', path: 'environment.depth.belowKeel', source: 'can0.115', min: 1 })
    // any source and one source on the same path would conflict
    expect(validateRules([a, c]).join()).toMatch(/for any source/)
    expect(validateRules([c, a]).join()).toMatch(/would conflict/)
    const e = defaultRule({ id: 'e', path: 'environment.depth.belowKeel', source: 'other', min: 0 })
    expect(validateRules([c, e])).toEqual([])
    expect(validateRules([c, e, d]).join()).toMatch(/already a rule for environment.depth.belowKeel and source can0.115/)
    expect(validateRules([a, defaultRule({ id: 'd', path: 'environment.depth.belowTransducer', min: 0 })])).toEqual([])
    expect(duplicateOf([a], c)?.id).toBe('a')
    expect(duplicateOf([c], e)).toBeUndefined()
    expect(duplicateOf([c, e], d)?.id).toBe('c')
    expect(duplicateOf([a], a)).toBeUndefined()
  })
})

describe('apparent wind angle template', () => {
  it('rejects the ~0° readings while the wind is aft and keeps normal swings', async () => {
    const { runSeries } = await import('../src/filter.js')
    const t = TEMPLATES.find((x) => x.name === 'Apparent wind angle')!
    const r = ruleToSI(defaultRule(t.rule))
    // real sequences from 23 Nov 2026
    const seq = [-171, 167, 173, -3, 171, 174, 174, -177, -168, -168, -131, -171, 177, 168, -166, -176, -163, -147, 6, 175, 176]
    const out = runSeries(r, seq.map((v, i) => ({ t: i * 1000, v: toSI(v, 'deg') })))
    const rejected = seq.filter((_, i) => !out[i]!.accept)
    expect(rejected).toEqual([-3, 6])
  })
})

describe('suggestion per check range', () => {
  it('suggests from the values inside each range, nothing for an empty range', async () => {
    const { suggestRanges } = await import('../src/suggest.js')
    // 0–10: calm 4 m with 0.02 m noise; 50+: 80 m with 1 m noise; nothing in 200–300
    const s: { t: number; v: number }[] = []
    let t = 0
    for (let i = 0; i < 300; i++) s.push({ t: (t += 1000), v: 4 + (i % 3) * 0.02 })
    for (let i = 0; i < 300; i++) s.push({ t: (t += 1000), v: 80 + (i % 3) })
    const out = suggestRanges(s, false, [{ from: 0, to: 10 }, { from: 50, to: 150 }, { from: 200, to: 300 }])
    expect(out[0]!.samples).toBe(300)
    expect(out[0]!.maxMedianDev).toBeLessThan(0.5)
    expect(out[1]!.maxMedianDev).toBeGreaterThan(2)
    expect(out[2]).toBeUndefined()
  })
})

describe('suggestion ignores values outside the limits', () => {
  it('a sounder’s "no data" code does not swamp the deep range', async () => {
    const { suggest, suggestRanges } = await import('../src/suggest.js')
    const s: { t: number; v: number }[] = []
    let t = 0
    for (let i = 0; i < 600; i++) s.push({ t: (t += 1000), v: 80 + (i % 5) * 0.5 })
    // an hour of "no bottom": 42 949 672.9 m and other garbage
    for (let i = 0; i < 400; i++) s.push({ t: (t += 1000), v: i % 2 ? 42949672.9 : 8589934.5 })
    for (let i = 0; i < 600; i++) s.push({ t: (t += 1000), v: 120 + (i % 5) * 0.5 })
    const opts = { min: 0, max: 200 }
    const g = suggest(s, false, 3, opts)!
    expect(g.max).toBeLessThan(300)
    expect(g.maxMedianDev).toBeLessThan(20)
    const [deep] = suggestRanges(s, false, [{ from: 50 }], 3, opts)
    expect(deep!.samples).toBe(1200)
    expect(deep!.maxRate).toBeLessThan(10)
    expect(deep!.maxMedianDev).toBeLessThan(10)
  })
})

describe('rule notes', () => {
  const band = (from: number | null, to: number | null, maxRate: number | null = null, maxMedianDev: number | null = null) => ({ from, to, maxRate, maxMedianDev })

  it("says when the rule's rate or deviation is never used", () => {
    const r = defaultRule({ path: 'x', min: 0, maxRate: 1, maxMedianDev: 2, bands: [band(0, 10, 3, 4), band(10, null, 5, null)] })
    expect(ruleNotes(r).map((n) => n.text)).toEqual(["The rule's max rate is not used: the check ranges cover all values and each has its own."])
    // with a gap between the ranges the rule's values apply there
    expect(ruleNotes({ ...r, bands: [band(0, 10, 3, 4), band(20, null, 5, 6)] })).toEqual([])
  })

  it('warns about overlapping ranges', () => {
    const r = defaultRule({ path: 'x', maxRate: 1, bands: [band(0, 10), band(5, 20), band(30, null)] })
    expect(ruleNotes(r).map((n) => n.text)).toEqual(['Check ranges 1 and 2 overlap: where they do, range 1 is used.'])
  })

  it('warns when null can never be sent', () => {
    const r = defaultRule({ path: 'x', max: 1, nullAfterSec: 30, staleResetSec: 30 })
    expect(ruleNotes(r)).toEqual([expect.objectContaining({ level: 'warn', field: 'nullAfterSec' })])
    expect(ruleNotes({ ...r, onReject: 'drop' })).toEqual([])
    expect(ruleNotes({ ...r, nullAfterSec: 10 })).toEqual([])
  })

  it('raises a confirm count of 1 to 2', () => {
    expect(normalizeRule({ path: 'x', confirmCount: 1 }).confirmCount).toBe(2)
    expect(normalizeRule({ path: 'x', confirmCount: 5 }).confirmCount).toBe(5)
  })
})

describe('rule segments', () => {
  const band = (from: number | null, to: number | null, maxRate: number | null = null, maxMedianDev: number | null = null) => ({ from, to, maxRate, maxMedianDev })
  const short = (r: Parameters<typeof ruleSegments>[0]) =>
    ruleSegments(r).map((s) => `${s.from}..${s.to} ${s.kind}${s.range ? s.range : ''}${s.overlaps ? `+${s.overlaps}` : ''}${s.maxRate !== undefined ? ` r${s.maxRate}` : ''}${s.maxMedianDev !== undefined ? ` d${s.maxMedianDev}` : ''}`)

  it('splits the depth rule into its parts', () => {
    const r = defaultRule({ path: 'd', min: 0, max: 200, maxRate: 10, maxMedianDev: 20, bands: [band(50, null, 10, 20), band(0, 10, 2, 3)] })
    expect(short(r)).toEqual(['-Infinity..0 rejected', '0..10 range2 r2 d3', '10..50 all r10 d20', '50..200 range1 r10 d20', '200..Infinity rejected'])
  })

  it('leaves the gaps unchecked when the rule itself has no rate/deviation', () => {
    const r = defaultRule({ path: 'd', min: 0, bands: [band(0, 10, 2, 3)] })
    expect(short(r)).toEqual(['-Infinity..0 rejected', '0..10 range1 r2 d3', '10..Infinity unchecked'])
  })

  it('checks everywhere without ranges, and has open ends without min/max', () => {
    expect(short(defaultRule({ path: 'x', maxRate: 1 }))).toEqual(['-Infinity..Infinity all r1'])
    expect(short(defaultRule({ path: 'x', max: 5 }))).toEqual(['-Infinity..5 unchecked', '5..Infinity rejected'])
  })

  it("uses the rule's values in a range that leaves them empty, and marks overlaps", () => {
    const r = defaultRule({ path: 'x', maxRate: 7, bands: [band(0, 10, null, 2), band(5, 20)] })
    expect(short(r)).toEqual(['-Infinity..0 all r7', '0..5 range1 r7 d2', '5..10 range1+2 r7 d2', '10..20 range2 r7', '20..Infinity all r7'])
  })

  it('ends angles at ±180°', () => {
    expect(short(defaultRule({ path: 'a', unit: 'deg', angle: true, maxMedianDev: 90 }))).toEqual(['-180..180 all d90'])
  })
})
