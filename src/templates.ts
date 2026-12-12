// One-click presets for common sensors. Values are in the template's unit and
// meant as a starting point: check them with "Suggest thresholds" and the
// history replay before switching a rule to filter mode.
//
// The numbers come from 24 hours of this boat's own history (December 2026,
// moored): sensor noise sets the rate and median limits, and the physical
// range of a cruising sailing yacht sets min/max. Spikes seen in that data,
// which these settings reject: apparent wind 2 → 36 kn for one second, speed
// through water 0 → 2.5 kn for one second, roll jumping to 110° after a
// server restart.

import type { Rule } from './rules.js'

export interface Template {
  name: string
  description: string
  rule: Partial<Rule>
}

export const TEMPLATES: readonly Template[] = [
  {
    name: 'Depth below keel',
    description: 'Echo sounder: "no bottom" codes and false returns. Rate and median checks only above 50 m. No sensor alert: out of range the sounder sends "no bottom" for hours.',
    // Past ~180 m this sounder loses the bottom and sends 42 949 672.9 m (an
    // all-ones "no data" code) for hours. That is its range, not a fault.
    rule: { path: 'environment.depth.belowKeel', unit: 'm', min: 0, max: 300, bands: [{ from: 50, to: null, maxRate: null, maxMedianDev: null }], maxRate: 10, maxMedianDev: 20, alertThreshold: null }
  },
  {
    name: 'Speed through water',
    description: 'Paddle wheel spikes. A boat does not gain 1.5 kn in a second.',
    rule: { path: 'navigation.speedThroughWater', unit: 'kn', min: 0, max: 15, maxRate: 1.5, maxMedianDev: 1.5 }
  },
  {
    name: 'Speed over ground',
    description: 'GNSS speed jumps. Pick one receiver as the source if several send it.',
    rule: { path: 'navigation.speedOverGround', unit: 'kn', min: 0, max: 20, maxRate: 3, maxMedianDev: 2 }
  },
  {
    name: 'Apparent wind speed',
    description: 'Anemometer spikes. Gusts pass on the second reading.',
    rule: { path: 'environment.wind.speedApparent', unit: 'kn', min: 0, max: 70, maxRate: 15, maxMedianDev: 10 }
  },
  {
    name: 'Apparent wind angle',
    description: 'Wind vane: false readings near 0° while the wind is aft. Normal swings of 30–60° pass. Best on the raw sensor source.',
    // From 2 days of sailing and mooring (23–24 Nov 2026): with the wind aft
    // (±120–180°) the vane now and then reads about 0° for one or two samples,
    // a 150–180° jump. Real wind never moves that far within 3 readings, but
    // turbulence swings it 30–60° every second, so rate and small deviations
    // are left unchecked.
    rule: { path: 'environment.wind.angleApparent', unit: 'deg', maxMedianDev: 150, confirmCount: 3, angle: true }
  },
  {
    name: 'Roll',
    description: 'Heel / roll from an IMU. Glitches last several readings, so 5 are needed to confirm.',
    rule: { path: 'navigation.attitude.roll', unit: 'deg', min: -70, max: 70, maxRate: 45, maxMedianDev: 20, confirmCount: 5, angle: true }
  },
  {
    name: 'Pitch',
    description: 'Pitch from an IMU.',
    rule: { path: 'navigation.attitude.pitch', unit: 'deg', min: -30, max: 30, maxRate: 30, maxMedianDev: 15, confirmCount: 5, angle: true }
  }
]
