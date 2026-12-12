import { describe, expect, it } from 'vitest'
import { absolute, describeRange, formatAbs, isLive, parseTime, resolveRange, shift } from '../src/timerange.js'

const NOW = new Date(2026, 11, 12, 10, 30, 0).getTime()

describe('timerange', () => {
  it('parses relative and absolute times', () => {
    expect(parseTime('now', NOW)).toBe(NOW)
    expect(parseTime('now-5m', NOW)).toBe(NOW - 5 * 60_000)
    expect(parseTime('now-7d', NOW)).toBe(NOW - 7 * 86_400_000)
    expect(parseTime('now/d', NOW)).toBe(new Date(2026, 11, 12).getTime())
    expect(parseTime('2026-12-12 09:00:00', NOW)).toBe(new Date(2026, 11, 12, 9).getTime())
    expect(parseTime('2026-12-12 09:00', NOW)).toBe(new Date(2026, 11, 12, 9).getTime())
    expect(parseTime('yesterday', NOW)).toBeNaN()
  })

  it('round-trips the absolute format', () => {
    expect(parseTime(formatAbs(NOW), NOW)).toBe(NOW)
  })

  it('describes quick ranges', () => {
    expect(describeRange({ from: 'now-5m', to: 'now' })).toBe('Last 5 minutes')
    expect(isLive({ from: 'now-5m', to: 'now' })).toBe(true)
    expect(isLive(absolute(NOW - 1000, NOW))).toBe(false)
  })

  it('rejects an empty or reversed range', () => {
    expect(resolveRange({ from: 'now', to: 'now-5m' }, NOW)).toBeUndefined()
  })


  it('shifts by half the range and snaps to live at now', () => {
    const back = shift({ from: 'now-1h', to: 'now' }, -1, NOW)
    expect(resolveRange(back, NOW)).toEqual({ from: NOW - 90 * 60_000, to: NOW - 30 * 60_000 })
    expect(shift(back, 1, NOW)).toEqual({ from: formatAbs(NOW - 3600_000), to: 'now' })
  })
})
