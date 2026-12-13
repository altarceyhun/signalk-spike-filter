import { describe, expect, it } from 'vitest'
import { Engine } from '../src/engine.js'
import { defaultRule, type Rule } from '../src/rules.js'

const SELF = 'vessels.urn:mrn:imo:mmsi:123456789'

function setup(rules: Partial<Rule>[]) {
  let now = 1_000_000
  const notes: { path: string; value: any }[] = []
  const e = new Engine(
    (path, value) => notes.push({ path, value }),
    () => now
  )
  e.setRules(rules.map((r, i) => defaultRule({ id: `r${i}`, state: 'filter', ...r })))
  const send = (path: string, value: unknown, source = 'can0.115') =>
    e.process({ context: SELF, updates: [{ $source: source, values: [{ path, value }] }] }, SELF)
  const valueOf = (d: any) => d?.updates?.[0]?.values?.[0]?.value
  return { e, notes, send, valueOf, advance: (ms: number) => (now += ms), get now() { return now } }
}

// recording is tested on its own; the other tests look at the filtered values only
const DEPTH = { path: 'environment.depth.*', unit: 'm', min: 0, max: 300, maxRate: 1, maxMedianDev: 1, recordRejected: false }

describe('engine', () => {
  it('passes paths without a rule untouched, as the same object', () => {
    const { e } = setup([DEPTH])
    const d = { context: SELF, updates: [{ $source: 'x', values: [{ path: 'navigation.speedOverGround', value: 3 }] }] }
    expect(e.process(d, SELF)).toBe(d)
  })

  it('ignores other vessels', () => {
    const { e } = setup([DEPTH])
    const d = { context: 'vessels.urn:mrn:imo:mmsi:999', updates: [{ values: [{ path: 'environment.depth.belowKeel', value: 5000 }] }] }
    expect(e.process(d, SELF)).toBe(d)
  })

  it('drops a rejected value and the empty delta', () => {
    const { send, advance } = setup([{ ...DEPTH, onReject: 'drop' }])
    send('environment.depth.belowKeel', 4)
    advance(1000)
    expect(send('environment.depth.belowKeel', 1200)).toBeUndefined()
  })

  it('keeps other values of the same update', () => {
    const { e, advance } = setup([{ ...DEPTH, onReject: 'drop' }])
    const d = (v: number) => ({
      context: SELF,
      updates: [{ $source: 's', values: [{ path: 'environment.depth.belowKeel', value: v }, { path: 'navigation.speedOverGround', value: 2 }] }]
    })
    e.process(d(4), SELF)
    advance(1000)
    const out = e.process(d(1200), SELF)
    expect(out.updates[0].values).toEqual([{ path: 'navigation.speedOverGround', value: 2 }])
  })

  it('monitor mode forwards the value and logs it', () => {
    const { e, send, advance } = setup([{ ...DEPTH, state: 'monitor' }])
    send('environment.depth.belowKeel', 4)
    advance(1000)
    const d = send('environment.depth.belowKeel', 1200)
    expect(d.updates[0].values[0].value).toBe(1200)
    expect(e.getStats().r0).toMatchObject({ checked: 2, rejected: 0, wouldReject: 1 })
    expect(e.log.all()[0]).toMatchObject({ action: 'monitored', reason: 'limit', value: 1200 })
  })

  it('bypass forwards everything but keeps counting', () => {
    const { e, send, advance, notes } = setup([DEPTH])
    e.setBypass(true)
    expect(notes.at(-1)).toMatchObject({ path: 'notifications.spikeFilter.bypass', value: { state: 'alert' } })
    send('environment.depth.belowKeel', 4)
    advance(1000)
    expect(send('environment.depth.belowKeel', 1200).updates[0].values[0].value).toBe(1200)
    expect(e.getStats().r0!.wouldReject).toBe(1)
  })

  it('hold re-sends the last accepted value', () => {
    const { send, advance, valueOf } = setup([{ ...DEPTH, onReject: 'hold' }])
    send('environment.depth.belowKeel', 4)
    advance(1000)
    expect(valueOf(send('environment.depth.belowKeel', 1200))).toBe(4)
  })

  it('holdThenNull repeats the last good value, then sends null once after nullAfterSec', () => {
    const { send, advance, valueOf } = setup([{ ...DEPTH, onReject: 'holdThenNull', nullAfterSec: 10 }])
    send('environment.depth.belowKeel', 4)
    for (let i = 1; i <= 9; i++) {
      advance(1000)
      expect(valueOf(send('environment.depth.belowKeel', 1200))).toBe(4)
    }
    advance(1000)
    expect(valueOf(send('environment.depth.belowKeel', 1200))).toBeNull()
    advance(1000)
    expect(send('environment.depth.belowKeel', 1200)).toBeUndefined()
    advance(1000)
    expect(valueOf(send('environment.depth.belowKeel', 4.1))).toBe(4.1)
    advance(1000)
    expect(valueOf(send('environment.depth.belowKeel', 1200))).toBe(4.1)
  })

  it('dropThenNull drops, then sends null once after nullAfterSec', () => {
    const { send, advance, valueOf } = setup([{ ...DEPTH, onReject: 'dropThenNull', nullAfterSec: 10 }])
    send('environment.depth.belowKeel', 4)
    for (let i = 1; i <= 9; i++) {
      advance(1000)
      expect(send('environment.depth.belowKeel', 1200)).toBeUndefined()
    }
    advance(1000)
    const d = send('environment.depth.belowKeel', 1200)
    expect(d).toBeDefined()
    expect(valueOf(d)).toBeNull()
    advance(1000)
    expect(send('environment.depth.belowKeel', 1200)).toBeUndefined()
    advance(1000)
    expect(valueOf(send('environment.depth.belowKeel', 4))).toBe(4)
  })

  it('replaces a rejected object sub-key and keeps the others', () => {
    const roll = { path: 'navigation.attitude.roll', unit: 'deg', min: -90, max: 90, maxRate: 60, maxMedianDev: 30, angle: true }
    const { send, advance, valueOf } = setup([roll])
    send('navigation.attitude', { roll: 0.01, pitch: 0.02, yaw: 1 })
    advance(600)
    const out = valueOf(send('navigation.attitude', { roll: 1.91, pitch: 0.25, yaw: 1.1 }))
    expect(out).toEqual({ roll: 0.01, pitch: 0.25, yaw: 1.1 })
  })

  it('keeps separate state per source', () => {
    const { send, advance } = setup([{ ...DEPTH, onReject: 'drop' }])
    send('environment.depth.belowKeel', 4, 'a')
    send('environment.depth.belowKeel', 40, 'b')
    advance(1000)
    expect(send('environment.depth.belowKeel', 40.2, 'b')).toBeDefined()
    expect(send('environment.depth.belowKeel', 4.1, 'a')).toBeDefined()
  })

  it('raises an alert above the threshold and clears it after 5 quiet minutes', () => {
    const { e, send, advance, notes } = setup([{ ...DEPTH, alertThreshold: 10 }])
    send('environment.depth.belowKeel', 4)
    for (let i = 0; i < 11; i++) {
      advance(1000)
      send('environment.depth.belowKeel', 1200)
    }
    const warn = notes.find((n) => n.path === 'notifications.spikeFilter.environment.depth.belowKeel.can0_115')
    expect(warn?.value).toMatchObject({ state: 'warn' })
    expect(e.activeAlerts()).toEqual(['environment.depth.belowKeel'])
    advance(5 * 60 * 1000 + 1)
    e.tick()
    expect(notes.at(-1)).toMatchObject({ path: 'notifications.spikeFilter.environment.depth.belowKeel.can0_115', value: { state: 'normal' } })
  })

  it('keeps one alert per source, so one source cannot clear the other', () => {
    const { e, send, advance, notes } = setup([{ ...DEPTH, alertThreshold: 2 }])
    send('environment.depth.belowKeel', 4, 'a.1')
    send('environment.depth.belowKeel', 4, 'b.2')
    for (let i = 0; i < 3; i++) {
      advance(1000)
      send('environment.depth.belowKeel', 1200, 'a.1')
      send('environment.depth.belowKeel', 1200, 'b.2')
    }
    advance(4 * 60 * 1000)
    for (let i = 0; i < 3; i++) {
      advance(1000)
      send('environment.depth.belowKeel', 1200, 'b.2')
    }
    advance(60 * 1000 + 10_000)
    e.tick()
    const last = (p: string) => notes.filter((n) => n.path === p).at(-1)?.value.state
    expect(last('notifications.spikeFilter.environment.depth.belowKeel.a_1')).toBe('normal')
    expect(last('notifications.spikeFilter.environment.depth.belowKeel.b_2')).toBe('warn')
  })

  it('clears its alerts and the bypass notification on shutdown', () => {
    const { e, send, advance, notes } = setup([{ ...DEPTH, alertThreshold: 2 }])
    e.setBypass(true)
    send('environment.depth.belowKeel', 4)
    for (let i = 0; i < 3; i++) {
      advance(1000)
      send('environment.depth.belowKeel', 1200)
    }
    notes.length = 0
    e.shutdown()
    expect(notes).toEqual([
      expect.objectContaining({ path: 'notifications.spikeFilter.environment.depth.belowKeel.can0_115', value: expect.objectContaining({ state: 'normal' }) }),
      expect.objectContaining({ path: 'notifications.spikeFilter.bypass', value: expect.objectContaining({ state: 'normal' }) })
    ])
  })

  it('publishes rejected values under spikeFilter.rejected, keeping source and update', () => {
    const { send, advance } = setup([{ ...DEPTH, onReject: 'drop', recordRejected: true }])
    send('environment.depth.belowKeel', 4)
    advance(1000)
    const out = send('environment.depth.belowKeel', 1200)
    expect(out?.updates).toHaveLength(1)
    expect(out.updates[0].$source).toBe('can0.115')
    expect(out.updates[0].values).toEqual([{ path: 'spikeFilter.rejected.environment.depth.belowKeel', value: 1200 }])
  })

  it('records rejections in monitor mode too, next to the unchanged value', () => {
    const { send, advance } = setup([{ ...DEPTH, state: 'monitor', recordRejected: true }])
    send('environment.depth.belowKeel', 4)
    advance(1000)
    const out = send('environment.depth.belowKeel', 1200)
    expect(out.updates[0].values).toEqual([
      { path: 'environment.depth.belowKeel', value: 1200 },
      { path: 'spikeFilter.rejected.environment.depth.belowKeel', value: 1200 }
    ])
  })

  it('records a rejected object key under its own path', () => {
    const { send, advance } = setup([{ path: 'navigation.attitude.roll', unit: 'rad', min: -1, max: 1 }])
    send('navigation.attitude', { roll: 0.1, pitch: 0 })
    advance(1000)
    const out = send('navigation.attitude', { roll: 1.9, pitch: 0.01 })
    expect(out.updates[0].values).toEqual([
      { path: 'navigation.attitude', value: { roll: 0.1, pitch: 0.01 } },
      { path: 'spikeFilter.rejected.navigation.attitude.roll', value: 1.9 }
    ])
  })

  it('does not record when recordRejected is off, and never filters its own paths', () => {
    const { send, advance } = setup([{ ...DEPTH, onReject: 'drop', recordRejected: false }, { path: '*', min: 0, max: 1 }])
    send('environment.depth.belowKeel', 4)
    advance(1000)
    expect(send('environment.depth.belowKeel', 1200)).toBeUndefined()
    const own = send('spikeFilter.rejected.environment.depth.belowKeel', 1200)
    expect(own.updates[0].values[0].value).toBe(1200)
  })

  it('does not alert at exactly the threshold', () => {
    const { send, advance, notes } = setup([{ ...DEPTH, alertThreshold: 10 }])
    send('environment.depth.belowKeel', 4)
    for (let i = 0; i < 10; i++) {
      advance(1000)
      send('environment.depth.belowKeel', 1200)
    }
    expect(notes).toEqual([])
  })

  it('traces raw input with verdicts for a watched path', () => {
    const { e, send, advance } = setup([DEPTH])
    const id = e.addWatch('environment.depth.belowKeel', '')
    send('environment.depth.belowKeel', 4)
    advance(1000)
    send('environment.depth.belowKeel', 1200)
    send('navigation.speedOverGround', 3)
    const s = e.readWatch(id, 0)!
    expect(s.map((x) => [x.v, x.accept, x.reason])).toEqual([
      [4, true, undefined],
      [1200, false, 'limit']
    ])
  })

  it('traces paths that have no rule', () => {
    const { e, send } = setup([DEPTH])
    const id = e.addWatch('navigation.speedOverGround', '')
    send('navigation.speedOverGround', 3)
    expect(e.readWatch(id, 0)).toEqual([{ t: expect.any(Number), v: 3, path: 'navigation.speedOverGround', source: 'can0.115', accept: undefined, reason: undefined, confirmed: undefined }])
  })

  it('expires unpolled watches', () => {
    const { e, advance } = setup([DEPTH])
    const id = e.addWatch('x', '')
    advance(2 * 60 * 1000 + 1)
    e.tick()
    expect(e.readWatch(id, 0)).toBeUndefined()
  })
})
