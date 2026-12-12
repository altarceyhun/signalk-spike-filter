// Which rule applies to a path and source. Shared with the browser.
//
// Patterns: an exact path, or a path with * wildcards (* matches any run of
// characters, dots included). A pattern may name an object sub-key, such as
// navigation.attitude.roll, which matches the "roll" key of the
// navigation.attitude value.
//
// When several active (not off) rules match, the most specific wins:
//   1. an exact path beats any wildcard
//   2. more literal characters beat fewer
//   3. a rule for one source beats a rule for any source
//   4. earlier in the list wins a remaining tie

export interface MatchableRule {
  id: string
  /** 'off' rules never match */
  state: string
  path: string
  source: string
}

const isOn = (r: MatchableRule) => r.state !== 'off'

const reCache = new Map<string, RegExp>()

function patternRe(pattern: string): RegExp {
  let re = reCache.get(pattern)
  if (!re) {
    re = new RegExp('^' + pattern.split('*').map(escapeRe).join('.*') + '$')
    reCache.set(pattern, re)
  }
  return re
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

export function pathMatches(pattern: string, path: string): boolean {
  if (!pattern.includes('*')) return pattern === path
  return patternRe(pattern).test(path)
}

export function ruleMatches(rule: MatchableRule, path: string, source: string | undefined): boolean {
  if (rule.source && rule.source !== source) return false
  return pathMatches(rule.path, path)
}

/** Larger = more specific. */
export function specificity(rule: MatchableRule): number {
  const exact = rule.path.includes('*') ? 0 : 1
  const literal = rule.path.replace(/\*/g, '').length
  const src = rule.source ? 1 : 0
  return exact * 1e6 + literal * 10 + src
}

export interface Resolution<R extends MatchableRule> {
  /** the rule that applies, if any */
  winner?: R
  /** other active rules that also match but lose */
  shadowed: R[]
}

export function resolve<R extends MatchableRule>(rules: readonly R[], path: string, source: string | undefined): Resolution<R> {
  const hits = rules
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => isOn(r) && ruleMatches(r, path, source))
    .sort((a, b) => specificity(b.r) - specificity(a.r) || a.i - b.i)
  return { winner: hits[0]?.r, shadowed: hits.slice(1).map((h) => h.r) }
}

/**
 * Rules that can overlap with this one on some path: same pattern, or one
 * pattern matching the other's literal path. Used for the ⚠ marks in the UI.
 */
export function overlaps<R extends MatchableRule>(rules: readonly R[], rule: R): R[] {
  return rules.filter((o) => {
    if (o.id === rule.id || !isOn(o) || !isOn(rule)) return false
    if (o.source && rule.source && o.source !== rule.source) return false
    if (o.path === rule.path) return true
    const probeA = rule.path.replace(/\*/g, 'x')
    const probeB = o.path.replace(/\*/g, 'x')
    return pathMatches(o.path, probeA) || pathMatches(rule.path, probeB)
  })
}

/**
 * Caches the winning rule per (path, source); clear it when rules change.
 */
export class Resolver<R extends MatchableRule> {
  private cache = new Map<string, R | null>()
  constructor(private rules: readonly R[]) {}

  setRules(rules: readonly R[]) {
    this.rules = rules
    this.cache.clear()
  }

  get(path: string, source: string | undefined): R | undefined {
    const key = path + '\u0000' + (source ?? '')
    let hit = this.cache.get(key)
    if (hit === undefined) {
      hit = resolve(this.rules, path, source).winner ?? null
      if (this.cache.size > 20000) this.cache.clear()
      this.cache.set(key, hit)
    }
    return hit ?? undefined
  }
}
