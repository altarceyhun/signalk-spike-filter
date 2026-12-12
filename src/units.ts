// Display units for rules. Signal K stores everything in SI; a rule is
// entered in the unit the user thinks in and converted here.
//
// Absolute values (limits, band) use scale and offset. Differences (max rate,
// median deviation) use the scale only, so °C and °F work for both.

export interface UnitDef {
  id: string
  label: string
  /** SI = value * scale + offset */
  scale: number
  offset: number
}

export const UNITS: readonly UnitDef[] = [
  { id: 'SI', label: 'SI (as stored)', scale: 1, offset: 0 },
  { id: 'm', label: 'm', scale: 1, offset: 0 },
  { id: 'ft', label: 'ft', scale: 0.3048, offset: 0 },
  { id: 'fathom', label: 'fathom', scale: 1.8288, offset: 0 },
  { id: 'nm', label: 'nautical mile', scale: 1852, offset: 0 },
  { id: 'kn', label: 'kn', scale: 1852 / 3600, offset: 0 },
  { id: 'km/h', label: 'km/h', scale: 1 / 3.6, offset: 0 },
  { id: 'm/s', label: 'm/s', scale: 1, offset: 0 },
  { id: 'deg', label: '°', scale: Math.PI / 180, offset: 0 },
  { id: 'rad', label: 'rad', scale: 1, offset: 0 },
  { id: 'deg/s', label: '°/s', scale: Math.PI / 180, offset: 0 },
  { id: 'rad/s', label: 'rad/s', scale: 1, offset: 0 },
  { id: 'deg/min', label: '°/min', scale: Math.PI / 180 / 60, offset: 0 },
  { id: 'C', label: '°C', scale: 1, offset: 273.15 },
  { id: 'F', label: '°F', scale: 5 / 9, offset: 273.15 - (32 * 5) / 9 },
  { id: 'K', label: 'K', scale: 1, offset: 0 },
  { id: 'V', label: 'V', scale: 1, offset: 0 },
  { id: 'A', label: 'A', scale: 1, offset: 0 },
  { id: 'W', label: 'W', scale: 1, offset: 0 },
  { id: '%', label: '%', scale: 0.01, offset: 0 },
  { id: 'ratio', label: 'ratio', scale: 1, offset: 0 },
  { id: 'Pa', label: 'Pa', scale: 1, offset: 0 },
  { id: 'hPa', label: 'hPa', scale: 100, offset: 0 },
  { id: 'bar', label: 'bar', scale: 1e5, offset: 0 },
  { id: 'L', label: 'L', scale: 0.001, offset: 0 },
  { id: 'm3', label: 'm³', scale: 1, offset: 0 },
  { id: 'gal', label: 'US gal', scale: 0.003785411784, offset: 0 },
  { id: 's', label: 's', scale: 1, offset: 0 },
  { id: 'min', label: 'min', scale: 60, offset: 0 },
  { id: 'h', label: 'h', scale: 3600, offset: 0 },
  { id: 'kWh', label: 'kWh', scale: 3.6e6, offset: 0 },
  { id: 'J', label: 'J', scale: 1, offset: 0 },
  { id: 'C(charge)', label: 'C', scale: 1, offset: 0 },
  { id: 'Ah', label: 'Ah', scale: 3600, offset: 0 },
  { id: 'Hz', label: 'Hz', scale: 1, offset: 0 },
  { id: 'rpm', label: 'rpm', scale: 1 / 60, offset: 0 }
]

const BY_ID = new Map(UNITS.map((u) => [u.id, u]))

export function unitDef(id: string | undefined): UnitDef {
  return BY_ID.get(id ?? 'SI') ?? UNITS[0]!
}

export function toSI(v: number, unit: string): number {
  const u = unitDef(unit)
  return v * u.scale + u.offset
}

export function fromSI(v: number, unit: string): number {
  const u = unitDef(unit)
  return (v - u.offset) / u.scale
}

/** Converts a difference (rate, deviation): no offset. */
export function deltaToSI(d: number, unit: string): number {
  return d * unitDef(unit).scale
}

export function deltaFromSI(d: number, unit: string): number {
  return d / unitDef(unit).scale
}

/**
 * Units that make sense for a Signal K unit. A rule can only be entered in
 * one of these; an unknown SK unit allows every unit.
 */
export const UNIT_FAMILIES: Record<string, readonly string[]> = {
  m: ['m', 'ft', 'fathom', 'nm'],
  'm/s': ['kn', 'km/h', 'm/s'],
  rad: ['deg', 'rad'],
  'rad/s': ['deg/s', 'deg/min', 'rad/s'],
  K: ['C', 'F', 'K'],
  V: ['V'],
  A: ['A'],
  W: ['W'],
  J: ['kWh', 'J'],
  C: ['Ah', 'C(charge)'],
  ratio: ['%', 'ratio'],
  Pa: ['hPa', 'bar', 'Pa'],
  m3: ['L', 'gal', 'm3'],
  'm3/s': ['SI'],
  Hz: ['rpm', 'Hz'],
  s: ['s', 'min', 'h']
}

export function unitsFor(skUnits: string | undefined): readonly UnitDef[] {
  const fam = skUnits ? UNIT_FAMILIES[skUnits] : undefined
  if (!fam) return UNITS
  return fam.map((id) => unitDef(id))
}

export function compatible(unit: string, skUnits: string | undefined): boolean {
  const fam = skUnits ? UNIT_FAMILIES[skUnits] : undefined
  return !fam || fam.includes(unit)
}

/** Maps Signal K displayUnits.targetUnit (the user's unit preference) to a rule unit. */
const DISPLAY_TARGET: Record<string, string> = {
  m: 'm',
  ft: 'ft',
  fathom: 'fathom',
  fathoms: 'fathom',
  'naut-mile': 'nm',
  nm: 'nm',
  kn: 'kn',
  knots: 'kn',
  'km/h': 'km/h',
  kph: 'km/h',
  'm/s': 'm/s',
  degree: 'deg',
  deg: 'deg',
  rad: 'rad',
  'deg/s': 'deg/s',
  'deg/min': 'deg/min',
  'rad/s': 'rad/s',
  celsius: 'C',
  C: 'C',
  fahrenheit: 'F',
  F: 'F',
  K: 'K',
  kelvin: 'K',
  percent: '%',
  '%': '%',
  ratio: 'ratio',
  hPa: 'hPa',
  mbar: 'hPa',
  bar: 'bar',
  Pa: 'Pa',
  V: 'V',
  A: 'A',
  W: 'W',
  rpm: 'rpm',
  Hz: 'Hz',
  L: 'L',
  liter: 'L',
  gal: 'gal',
  s: 's',
  second: 's',
  minute: 'min',
  hour: 'h',
  kWh: 'kWh',
  Ah: 'Ah'
}

/**
 * The default rule unit for a path: the user's display unit preference if it
 * fits, otherwise a sensible unit for the SK unit.
 */
export function defaultUnit(skUnits: string | undefined, displayTarget: string | undefined, path = ''): string {
  const pref = displayTarget ? DISPLAY_TARGET[displayTarget] : undefined
  if (pref && compatible(pref, skUnits)) return pref
  const s = suggestUnit(skUnits, path)
  return compatible(s, skUnits) ? s : (unitsFor(skUnits)[0]?.id ?? 'SI')
}

/** Suggests a display unit from Signal K metadata units. */
export function suggestUnit(skUnits: string | undefined, path = ''): string {
  switch (skUnits) {
    case 'm':
      return 'm'
    case 'm/s':
      return /wind/i.test(path) || /speed/i.test(path) ? 'kn' : 'm/s'
    case 'rad':
      return 'deg'
    case 'rad/s':
      return 'deg/s'
    case 's':
      return 's'
    case 'J':
      return 'kWh'
    case 'C':
      return 'Ah'
    case 'K':
      return 'C'
    case 'V':
      return 'V'
    case 'A':
      return 'A'
    case 'W':
      return 'W'
    case 'ratio':
      return '%'
    case 'Pa':
      return /pressure/i.test(path) && /outside|environment/i.test(path) ? 'hPa' : 'Pa'
    case 'Hz':
      return /revolutions/i.test(path) ? 'rpm' : 'Hz'
    case 'm3':
      return 'L'
    default:
      return 'SI'
  }
}
