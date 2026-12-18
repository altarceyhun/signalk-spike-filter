// Spike Filter webapp: rule list, rule editor with a Grafana-style time range
// chart (history + live), metadata checks and the rejected-values log.
// Runs the same filter code as the server (lib/*.js) for the previews.

import { heldValues, runSeries } from './lib/filter.js'
import { overlaps, pathMatches } from './lib/match.js'
import { metadataNotes } from './lib/meta.js'
import { clashText, defaultRule, duplicateOf, newId, normalizeRule, REJECTED_PREFIX, ruleNotes, ruleSegments, ruleToSI, validateRule } from './lib/rules.js'
import { suggest, suggestRanges } from './lib/suggest.js'
import { TEMPLATES } from './lib/templates.js'
import { absolute, describeRange, formatAbs, isLive, QUICK_RANGES, resolveRange, shift } from './lib/timerange.js'
import { compatible, defaultUnit, deltaFromSI, deltaToSI, fromSI, toSI, unitDef, unitsFor } from './lib/units.js'
import { createRuleChart } from './chart.js'

const API = '/plugins/signalk-spike-filter/api'
const $ = (sel) => document.querySelector(sel)
const form = $('#form')

const state = {
  rules: [],
  selectedId: null,
  draft: null, // rule being edited; a new one is not in rules yet
  isNew: false,
  dirty: false,
  stats: {},
  alerts: [],
  bypass: false,
  paths: [], // [{path, value, sources, meta}]
  range: { from: 'now-5m', to: 'now' },
  gen: 0, // increases on every chart reload; stale fetches are dropped
  loading: false,
  hist: [], // history samples (SI) for the chart path
  live: [], // raw live samples (SI), all paths of the watch
  watch: null, // {id, since}
  userPickedPath: false,
  lastSuggestion: null,
  showRaw: false,
  /** true unless logged in as admin: everything is shown, nothing can be changed */
  readOnly: false
}

// ---------------------------------------------------------------- api

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  })
  if (res.status === 401 || res.status === 403) {
    $('#auth').hidden = false
    $('#readonly-banner').hidden = true
    throw new Error('not authorized')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.errors?.join('\n') || data.error || res.statusText)
    err.errors = data.errors
    throw err
  }
  return data
}

// ---------------------------------------------------------------- helpers

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

function fmtNum(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–'
  const a = Math.abs(v)
  const d = a >= 1000 ? 0 : a >= 100 ? 1 : a >= 1 ? 2 : 3
  const t = v.toFixed(d)
  return d > 0 ? t.replace(/\.?0+$/, '') : t
}

/** 999 · 12.3k · 4.56M · 1.2B: short counters for the rules list (full value in the tooltip). */
function compact(n) {
  if (n < 10_000) return n.toLocaleString()
  for (const [d, suf] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']]) {
    if (n >= d) {
      const x = n / d
      return (x >= 100 ? Math.floor(x) : Math.floor(x * 10) / 10).toString() + suf
    }
  }
  return String(n)
}

const unitLabel = (id) => (id === 'SI' ? '' : unitDef(id).label)

/** Local date and time, the same format as the time range fields: 2026-12-15 09:30:12 */
function fmtTime(t) {
  return formatAbs(t)
}

function debounce(fn, ms) {
  let h
  return (...a) => {
    clearTimeout(h)
    h = setTimeout(() => fn(...a), ms)
  }
}

const STATE_LABEL = { off: 'Off', monitor: 'Monitor', filter: 'Filter' }
const STATE_HELP = {
  off: 'Off: the rule does nothing.',
  monitor: 'Monitor: values that would be rejected are counted, logged and marked on the chart. Nothing is changed.',
  filter: 'Filter: rejected values are removed before Signal K processes them.'
}

// ---------------------------------------------------------------- known paths and metadata

async function loadPaths() {
  const out = []
  try {
    const res = await fetch('/signalk/v1/api/vessels/self', { credentials: 'same-origin' })
    walk(await res.json(), '', out)
  } catch {
    /* no data tree */
  }
  // The data tree only holds the sources that win Signal K's source
  // priorities; the plugin sees every source before that.
  try {
    const seen = await api('/sources')
    const byPath = new Map(out.map((p) => [p.path, p]))
    for (const [path, sources] of Object.entries(seen)) {
      const p = byPath.get(path)
      if (p) p.sources = [...new Set([...p.sources, ...sources])].sort()
      else out.push({ path, value: undefined, sources, meta: metaOf(path, out) })
    }
  } catch {
    /* older plugin or not logged in */
  }
  out.sort((a, b) => a.path.localeCompare(b.path))
  state.paths = out
}

/** Metadata for a path missing from the tree: borrow its parent's object meta (attitude.roll). */
function metaOf(path, known) {
  const i = path.lastIndexOf('.')
  const parent = known.find((p) => p.path.startsWith(path.slice(0, i) + '.'))
  return parent ? { units: parent.meta.units } : {}
}

function walk(node, prefix, out) {
  if (!node || typeof node !== 'object') return
  if ('value' in node && (node.$source !== undefined || node.timestamp !== undefined)) {
    const sources = node.values ? Object.keys(node.values) : node.$source ? [node.$source] : []
    const meta = node.meta ?? {}
    const v = node.value
    if (typeof v === 'number') out.push({ path: prefix, value: v, sources, meta })
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (typeof x !== 'number') continue
        const units = meta.properties?.[k]?.units ?? (prefix === 'navigation.attitude' ? 'rad' : undefined)
        out.push({ path: `${prefix}.${k}`, value: x, sources, meta: { units }, sub: true })
      }
    }
    return
  }
  for (const [k, child] of Object.entries(node)) {
    if (['meta', 'values', '$source', 'timestamp', 'pgn', 'sentence'].includes(k)) continue
    walk(child, prefix ? `${prefix}.${k}` : k, out)
  }
}

/** Known paths matching a rule path (exact or pattern). */
function matchingPaths(pattern) {
  if (!pattern) return []
  return state.paths.filter((p) => pathMatches(pattern, p.path))
}

/** The SK unit of the rule's paths, when they all agree. */
function skUnitsOf(pattern) {
  const units = [...new Set(matchingPaths(pattern).map((p) => p.meta.units).filter(Boolean))]
  return units.length === 1 ? units[0] : undefined
}

// ---------------------------------------------------------------- rules list

function renderList() {
  const ul = $('#rule-list')
  ul.innerHTML = ''
  // the rule being edited shows its unsaved values; a new one appears at the end
  const rows = state.rules.map((r) => (state.draft && r.id === state.draft.id ? state.draft : r))
  if (state.isNew && state.draft) rows.push(state.draft)
  if (rows.length === 0) {
    ul.innerHTML = '<li class="muted" style="cursor:default">No rules yet. Add one, or start from a template.</li>'
    return
  }
  for (const r of rows) {
    const s = state.stats[r.id] ?? { checked: 0, rejected: 0, wouldReject: 0 }
    const isDraft = state.draft?.id === r.id
    const fresh = isDraft && state.isNew
    const ov = overlaps(rows, r)
    const alerting = state.alerts.some((p) => r.path && pathMatches(r.path, p))
    const li = document.createElement('li')
    li.className = (r.id === state.selectedId ? 'selected ' : '') + (r.state === 'off' ? 'disabled' : '')
    li.tabIndex = 0
    li.innerHTML = `
      <span class="dot ${r.state !== 'off' ? 'on' : ''}"></span>
      <span class="path" title="${escapeHtml(r.path)}">${r.path ? breakablePath(r.path) : '(new rule)'}</span>
      <span class="badge ${r.state}">${STATE_LABEL[r.state]}</span>
      <span class="meta">
        ${isDraft && state.dirty ? '<span class="badge unsaved">unsaved</span>' : ''}
        <span>${escapeHtml(r.source || 'any source')}</span>
        ${
          fresh
            ? ''
            : `<span title="${s.checked.toLocaleString()} checked">${compact(s.checked)} checked</span>
        <span class="${s.rejected ? 'count-bad' : ''}" title="${s.rejected.toLocaleString()} rejected">${compact(s.rejected)} rejected</span>
        ${s.wouldReject ? `<span class="count-bad" title="${s.wouldReject.toLocaleString()} would be rejected">${compact(s.wouldReject)} would be</span>` : ''}`
        }
        ${ov.length ? `<span title="Overlaps with ${escapeHtml(ov.map((o) => o.path).join(', '))}">⚠ overlap</span>` : ''}
        ${alerting ? '<span class="badge alert">alert</span>' : ''}
      </span>`
    li.addEventListener('click', () => select(r.id))
    li.addEventListener('keydown', (ev) => ev.key === 'Enter' && select(r.id))
    ul.appendChild(li)
  }
}

/** A path that wraps at its dots instead of mid-word. */
function breakablePath(p) {
  return p.split('.').map(escapeHtml).join('.<wbr>')
}

function confirmDiscard() {
  return !state.dirty || confirm('Discard the unsaved changes to this rule?')
}

function select(id) {
  if (id === state.selectedId) return
  if (!confirmDiscard()) return
  const r = state.rules.find((x) => x.id === id)
  if (!r) return
  openEditor(structuredClone(r), false)
}

function openEditor(rule, isNew) {
  state.draft = rule
  state.selectedId = rule.id
  state.isNew = isNew
  state.dirty = isNew
  state.lastSuggestion = null
  state.userPickedPath = false
  $('#empty').hidden = true
  form.hidden = false
  hideSuggest()
  $('#suggest-out').textContent = ''
  $('#suggest-apply').hidden = true
  $('#errors').hidden = true
  if (isNew && rule.path) onPathChanged(true)
  fillForm(state.draft)
  renderList()
  updateDirty()
  refreshChartTargets()
  reloadChart()
}

function closeEditor() {
  stopWatch()
  state.gen++
  state.draft = null
  state.selectedId = null
  state.isNew = false
  state.dirty = false
  form.hidden = true
  $('#empty').hidden = false
  chart.clear()
  renderList()
}

// ---------------------------------------------------------------- form

const NUM_FIELDS = ['min', 'max', 'maxRate', 'maxMedianDev', 'confirmCount', 'staleResetSec', 'nullAfterSec', 'alertThreshold']
const ABS_FIELDS = ['min', 'max']
const DELTA_FIELDS = ['maxRate', 'maxMedianDev']

/** Unit options: only the units of this path's kind. */
function fillUnits(r) {
  const sk = skUnitsOf(r.path)
  const list = [...unitsFor(sk)]
  if (!list.some((u) => u.id === r.unit)) list.push(unitDef(r.unit))
  const sel = form.elements.unit
  sel.innerHTML = list.map((u) => `<option value="${u.id}">${escapeHtml(u.label)}${compatible(u.id, sk) ? '' : ' (not this path’s kind)'}</option>`).join('')
  sel.value = r.unit
  $('#unit-help').textContent = sk ? `Signal K stores this path in ${sk}. All numbers below are in the unit chosen here.` : 'All numbers below are in this unit.'
}

/** Source options: only the sources that send this path. */
function fillSources(r) {
  const sources = [...new Set(matchingPaths(r.path).flatMap((p) => p.sources))].sort()
  if (r.source && !sources.includes(r.source)) sources.unshift(r.source)
  const sel = form.elements.source
  // a choice that would conflict with an existing rule for this path is disabled
  // (the rule's own current choice stays selectable, so its warning can show)
  const opt = (value, label) => {
    const other = r.path ? duplicateOf(state.rules, { id: r.id, path: r.path.trim(), source: value }) : undefined
    const why = !other ? '' : other.source === value ? ' (has a rule)' : other.source === '' ? ' (covered by the any-source rule)' : ' (sources have their own rules)'
    const off = other && value !== r.source ? ' disabled' : ''
    return `<option value="${escapeHtml(value)}"${off}>${escapeHtml(label + why)}</option>`
  }
  sel.innerHTML = opt('', 'any source') + sources.map((x) => opt(x, x)).join('')
  sel.value = r.source
}

/** The angle option only makes sense for paths stored in radians. */
function fillAngle(r) {
  $('#angle-wrap').hidden = skUnitsOf(r.path) !== 'rad' && !r.angle
  form.elements.angle.checked = r.angle
}

function writeNumbers(r) {
  for (const k of NUM_FIELDS) form.elements[k].value = r[k] === null || r[k] === undefined ? '' : r[k]
  writeBands(r.bands)
}

/** One row per check range: from – to, and a remove button. */
/** One row per check range: from – to, its own max rate and median deviation, remove. */
function writeBands(bands) {
  const v = (x) => (x === null || x === undefined ? '' : x)
  const u = escapeHtml(unitLabel(form.elements.unit.value))
  $('#bands').innerHTML =
    (bands.length
      ? `<div class="band-head"><span>From</span><span></span><span>To</span><span></span><span>Max rate (${u}/s)</span><span>Max deviation from median (${u})</span><span></span></div>`
      : '') +
    bands
      .map(
        (b, i) =>
          `<div class="band-row" data-i="${i}">` +
          `<input class="band-from" type="number" step="any" placeholder="open" aria-label="Range ${i + 1} from" value="${v(b.from)}" />` +
          `<span>–</span><input class="band-to" type="number" step="any" placeholder="open" aria-label="Range ${i + 1} to" value="${v(b.to)}" />` +
          `<span class="muted">${u}</span>` +
          // the small labels are shown only on phones, where the header row is hidden
          `<span class="band-cell band-cell-rate"><span class="band-l">Max rate (${u}/s)</span><input class="band-rate" type="number" step="any" min="0" aria-label="Range ${i + 1} max rate" value="${v(b.maxRate)}" /></span>` +
          `<span class="band-cell band-cell-dev"><span class="band-l">Max deviation (${u})</span><input class="band-dev" type="number" step="any" min="0" aria-label="Range ${i + 1} max deviation from median" value="${v(b.maxMedianDev)}" /></span>` +
          `<button type="button" class="band-del" aria-label="Remove range ${i + 1}" title="Remove this range">×</button></div>`
      )
      .join('')
  $('#band-add').disabled = state.readOnly || bands.length >= 10
  if (state.readOnly) for (const el of $('#bands').querySelectorAll('input, button')) el.disabled = true
  bandPlaceholders()
}

/** Empty threshold fields of a range use the rule's value: show it as the placeholder. */
function bandPlaceholders() {
  const f = form.elements
  const ph = (x) => (x === '' ? 'not checked' : `rule: ${x}`)
  // phones hide the header row, so the placeholders name the fields
  const phone = matchMedia('(max-width: 600px)').matches
  for (const el of $('#bands').querySelectorAll('.band-rate')) el.placeholder = ph(f.maxRate.value)
  for (const el of $('#bands').querySelectorAll('.band-dev')) el.placeholder = ph(f.maxMedianDev.value)
  for (const el of $('#bands').querySelectorAll('.band-from')) el.placeholder = phone ? 'from (open)' : 'open'
  for (const el of $('#bands').querySelectorAll('.band-to')) el.placeholder = phone ? 'to (open)' : 'open'
  const hasBands = $('#bands').querySelector('.band-row') !== null
  for (const el of form.querySelectorAll('.band-hint')) el.hidden = !hasBands
  renderRangeStrip()
}

/**
 * A strip under the checks: what happens to values from low to high (rejected
 * beyond min/max, which check range and thresholds apply, unchecked gaps). Not
 * to scale: every part gets the same width, so a 0–10 range next to 0–200 stays readable.
 */
function renderRangeStrip() {
  const box = $('#range-strip')
  if (!state.draft) return (box.hidden = true)
  const r = readForm()
  const segs = ruleSegments(r)
  if (segs.every((s) => s.kind === 'unchecked')) {
    box.hidden = true
    return
  }
  const u = unitLabel(r.unit)
  const val = (v) => (v === -Infinity ? '−∞' : v === Infinity ? '+∞' : fmtNum(v))
  const th = (s) => {
    const parts = []
    if (s.maxRate !== undefined) parts.push(`rate ${fmtNum(s.maxRate)} ${u}/s`)
    if (s.maxMedianDev !== undefined) parts.push(`dev ${fmtNum(s.maxMedianDev)} ${u}`)
    return parts.join(' · ') || 'no rate/deviation check'
  }
  const text = (s, i) => {
    if (s.kind === 'rejected') return ['rejected', i === 0 ? 'below min' : 'above max']
    if (s.kind === 'unchecked') return ['not checked', 'only min/max']
    if (s.kind === 'all') return [r.bands.length ? "rule's values" : 'checked', th(s)]
    return [`Range ${s.range}${s.overlaps ? ` (overlaps ${s.overlaps.join(', ')})` : ''}`, th(s)]
  }
  // the live value of the path, in the rule's unit, placed in its part
  let now = ''
  let nowIdx = -1
  let nowV
  const p = r.path ? matchingPaths(r.path).find((x) => typeof x.value === 'number') : undefined
  if (p) {
    const v = fromSI(p.value, r.unit)
    const i = segs.findIndex((s) => v >= s.from && v <= s.to)
    nowIdx = i
    nowV = v
    if (i >= 0) {
      const s = segs[i]
      const frac = Number.isFinite(s.from) && Number.isFinite(s.to) && s.to > s.from ? (v - s.from) / (s.to - s.from) : 0.5
      now = `<div class="rs-now" style="left:${(((i + frac) / segs.length) * 100).toFixed(2)}%">▲ now ${escapeHtml(fmtNum(v))} ${escapeHtml(u)}</div>`
    }
  }
  box.innerHTML =
    `<div class="rs-bar">` +
    segs
      .map((s, i) => {
        const [a, b] = text(s, i)
        const here = i === nowIdx ? `<em class="rs-here">◀ now ${escapeHtml(fmtNum(nowV))} ${escapeHtml(u)}</em>` : ''
        return `<div class="rs-seg rs-${s.kind}"><i class="rs-span">${escapeHtml(val(s.from))} – ${escapeHtml(val(s.to))}</i><b>${escapeHtml(a)}</b><span>${escapeHtml(b)}</span>${here}</div>`
      })
      .join('') +
    `</div><div class="rs-axis">` +
    segs.map((s, i) => `<span>${escapeHtml(val(s.from))}${i === segs.length - 1 ? `<em>${escapeHtml(val(s.to))}</em>` : ''}</span>`).join('') +
    `</div><div class="rs-foot">${now}<span class="muted small">Values in ${escapeHtml(u || 'SI units')}. Not to scale: every part has the same width.</span></div>`
  box.hidden = false
}

function readBands() {
  const n = (el) => (el.value === '' ? null : Number(el.value))
  return [...$('#bands').querySelectorAll('.band-row')].map((row) => ({
    from: n(row.querySelector('.band-from')),
    to: n(row.querySelector('.band-to')),
    maxRate: n(row.querySelector('.band-rate')),
    maxMedianDev: n(row.querySelector('.band-dev'))
  }))
}

$('#band-add').addEventListener('click', () => {
  const bands = readBands()
  bands.push({ from: null, to: null, maxRate: null, maxMedianDev: null })
  writeBands(bands)
  $('#bands').lastElementChild?.querySelector('.band-from').focus()
})
$('#bands').addEventListener('click', (ev) => {
  const row = ev.target.closest('.band-del')?.closest('.band-row')
  if (!row) return
  row.remove()
  writeBands(readBands())
  onFormInput()
})

function fillForm(r) {
  $('#form-title').textContent = state.isNew ? 'New rule' : r.path || 'Rule'
  const f = form.elements
  for (const el of form.querySelectorAll('input[name=state]')) el.checked = el.value === r.state
  form.elements.recordRejected.checked = r.recordRejected
  f.path.value = r.path
  fillSources(r)
  fillUnits(r)
  writeNumbers(r)
  fillAngle(r)
  f.onReject.value = r.onReject
  f.note.value = r.note
  $('#delete').hidden = state.isNew
  onRejectHelp()
  stateHelp()
  showConflicts()
  showDuplicate()
  showMetaNotes()
  showZones()
}

function readForm() {
  const f = form.elements
  const raw = {
    id: state.draft.id,
    state: form.querySelector('input[name=state]:checked')?.value ?? 'monitor',
    path: f.path.value,
    source: f.source.value,
    unit: f.unit.value,
    angle: !$('#angle-wrap').hidden && f.angle.checked,
    onReject: f.onReject.value,
    recordRejected: f.recordRejected.checked,
    note: f.note.value
  }
  for (const k of NUM_FIELDS) raw[k] = f[k].value === '' ? null : Number(f[k].value)
  raw.bands = readBands()
  const r = normalizeRule(raw)
  if (f.alertThreshold.value === '') r.alertThreshold = null
  return r
}

function stateHelp() {
  const s = form.querySelector('input[name=state]:checked')?.value ?? 'monitor'
  $('#state-help').textContent = STATE_HELP[s]
  onRejectHelp()
}

/** n = "Send null after", s = "Restart after", both in seconds */
const ONREJECT_HELP = {
  dropThenNull: (n) => `A rejected value is not sent. If no good value comes for ${n} s, null is sent once, so displays show "no data". The next good value is sent normally.`,
  holdThenNull: (n) => `The last good value is sent again instead, with a new time. After ${n} s without a good value, null is sent once, so displays show "no data".`,
  drop: () => 'A rejected value is not sent. Displays keep the last value, and its age shows that it is old.',
  hold: (n, s) => `The last good value is sent again with a new time, until a good value comes or ${s} s pass (Restart after). ⚠ Displays can't see that the sensor has a problem.`
}

/** Only the fields that matter for the chosen state and action are shown. */
function onRejectHelp() {
  const v = form.elements.onReject.value
  const s = form.querySelector('input[name=state]:checked')?.value ?? 'monitor'
  const f = form.elements
  const n = f.nullAfterSec.value || '?'
  const sec = f.staleResetSec.value || '?'
  $('#onreject-help').textContent = ONREJECT_HELP[v]?.(n, sec) ?? ''
  $('#onreject-restart').textContent = `After ${sec} s without a good value (Restart after), the next value is accepted as a new start.`
  $('#onreject-restart').hidden = v === 'hold'
  const path = state.draft?.path
  $('#onreject-object').hidden = s === 'off' || !path || !matchingPaths(path).some((p) => p.sub)
  $('#f-onreject').hidden = s === 'off'
  $('#f-nullafter').hidden = s === 'off' || !v.endsWith('ThenNull')
  $('#f-alert').hidden = s === 'off'
  $('#f-record').hidden = s === 'off'
  $('#reject-state-note').textContent =
    s === 'off'
      ? 'The rule is off: nothing is checked.'
      : s === 'monitor'
        ? 'Monitor: values still pass unchanged. "Send instead" takes effect when the rule is switched to Filter.'
        : ''
  $('#reject-state-note').hidden = s === 'filter'
}

/** Unsaved = a new rule, or the form differs from the saved rule. Chart controls never count. */
function computeDirty() {
  if (!state.draft) return false
  if (state.isNew) return true
  const saved = state.rules.find((x) => x.id === state.draft.id)
  return !saved || JSON.stringify(normalizeRule(saved)) !== JSON.stringify(normalizeRule(state.draft))
}

function updateDirty() {
  state.dirty = computeDirty()
  $('#dirty').hidden = !state.dirty
  $('#unsaved-badge').hidden = !state.dirty
}

/** A path (with the same source) can only have one rule. */
function showDuplicate() {
  const d = state.draft
  const dup = d ? duplicateOf(state.rules, d) : undefined
  const box = $('#dup-warn')
  box.hidden = !dup
  form.querySelector('button[type=submit]').disabled = state.readOnly || !!dup
  if (!dup) return
  const text = clashText(dup, d)
  box.innerHTML = `⚠ ${escapeHtml(text)} <button type="button" class="link" data-open="${escapeHtml(dup.id)}">Open that rule</button>`
}
$('#dup-warn').addEventListener('click', (ev) => {
  const id = ev.target.closest('[data-open]')?.dataset.open
  if (!id) return
  state.dirty = false
  state.isNew = false
  state.selectedId = null
  select(id)
})

function showConflicts() {
  const d = state.draft
  const box = $('#conflicts')
  if (!d || !d.path) return (box.hidden = true)
  const ov = overlaps([...state.rules.filter((r) => r.id !== d.id), d], d)
  if (ov.length === 0) return (box.hidden = true)
  box.hidden = false
  box.innerHTML =
    'Also matches: ' +
    ov.map((o) => `<b>${escapeHtml(o.path)}</b>${o.source ? ` (${escapeHtml(o.source)})` : ''}`).join(', ') +
    '.<br><span class="muted">Where both match, the more specific rule applies: an exact path beats a pattern, a longer pattern beats a shorter one, a rule for one source beats a rule for any source.</span>'
}

/** Zone and gauge-scale checks against every known path the rule covers. */
function showMetaNotes() {
  const d = state.draft
  const box = $('#meta-notes')
  if (!d?.path) return (box.hidden = true)
  const paths = matchingPaths(d.path)
  const notes = []
  for (const p of paths) {
    for (const n of metadataNotes(d, p.meta)) notes.push({ ...n, text: (paths.length > 1 ? `${p.path}: ` : '') + n.text })
  }
  // settings that are allowed but don't do what they seem to; field notes go next to their field
  const rn = ruleNotes(d)
  const nullWarn = rn.find((n) => n.field === 'nullAfterSec')
  $('#nullafter-warn').textContent = nullWarn ? `⚠ ${nullWarn.text}` : ''
  $('#nullafter-warn').hidden = !nullWarn
  for (const n of rn) if (!n.field) notes.push(n)
  box.hidden = notes.length === 0
  box.innerHTML = notes.map((n) => `<div class="note ${n.level}">${n.level === 'warn' ? '⚠ ' : 'ℹ '}${escapeHtml(n.text)}</div>`).join('')
}

/** The alarm zones of the rule's paths, in the rule's unit, shown beside the checks. */
function showZones() {
  const d = state.draft
  const box = $('#zones')
  const withZones = d?.path ? matchingPaths(d.path).filter((p) => Array.isArray(p.meta.zones) && p.meta.zones.length) : []
  if (withZones.length === 0) {
    box.hidden = true
    return
  }
  const u = d.unit
  const num = (v) => (typeof v === 'number' ? `${fmtNum(fromSI(v, u))}` : '…')
  // 'ok': min/max keep the whole zone; 'part': some of it is rejected; 'out': all of it
  const fit = (z) => {
    const lo = typeof z.lower === 'number' ? fromSI(z.lower, u) : -Infinity
    const hi = typeof z.upper === 'number' ? fromSI(z.upper, u) : Infinity
    const min = d.min ?? -Infinity
    const max = d.max ?? Infinity
    if (hi < min || lo > max) return 'out'
    return lo < min || hi > max ? 'part' : 'ok'
  }
  const FIT_NOTE = { ok: '', part: ' <span title="The alarm can trigger, but values beyond min/max in this zone are rejected">ℹ</span>', out: ' <span title="This zone is entirely outside min/max">⚠</span>' }
  $('#zones-body').innerHTML = withZones
    .map(
      (p) =>
        (withZones.length > 1 || p.path !== d.path ? `<div class="zone-path">${escapeHtml(p.path)}</div>` : '') +
        '<table class="zone-table"><tbody>' +
        [...p.meta.zones]
          .sort((a, b) => (a.lower ?? -Infinity) - (b.lower ?? -Infinity))
          .map(
            (z) =>
              `<tr class="zone-${fit(z)}"><td><span class="zone-state z-${escapeHtml(z.state)}">${escapeHtml(z.state)}</span></td>` +
              `<td class="num">${num(z.lower)} – ${num(z.upper)} ${escapeHtml(unitLabel(u))}</td>` +
              `<td>${escapeHtml(z.message ?? '')}${FIT_NOTE[fit(z)]}</td></tr>`
          )
          .join('') +
        '</tbody></table>'
    )
    .join('')
  box.hidden = false
}

/**
 * The path changed: unit, sources, angle and gauge defaults follow it.
 * @param {boolean} keepUnit keep a compatible unit chosen by a template
 */
function onPathChanged(keepUnit = false) {
  const d = state.draft
  const known = matchingPaths(d.path)
  const sk = skUnitsOf(d.path)
  if (known.length) {
    const pref = defaultUnit(sk, known[0].meta.displayUnits?.targetUnit, known[0].path)
    if (!compatible(d.unit, sk)) {
      if (d.unit !== 'SI') convertNumbers(d, d.unit, pref)
      d.unit = pref
    } else if (!keepUnit && d.unit !== pref) {
      convertNumbers(d, d.unit, pref)
      d.unit = pref
    }
  }
  if (sk === 'rad') d.angle = true
  else if (sk) d.angle = false
  // a gauge scale gives sensible default limits
  const ds = known.length === 1 ? known[0].meta.displayScale : undefined
  if (ds && d.min === null && typeof ds.lower === 'number') d.min = Number(fromSI(ds.lower, d.unit).toPrecision(4))
  if (ds && d.max === null && typeof ds.upper === 'number') d.max = Number(fromSI(ds.upper, d.unit).toPrecision(4))
  if (d.source && known.length && !known.some((p) => p.sources.includes(d.source))) d.source = ''
  // a new rule starts on a source that doesn't conflict with this path's other rules
  if (state.isNew && duplicateOf(state.rules, d)) {
    const free = [...new Set(known.flatMap((p) => p.sources))].sort().find((s) => !duplicateOf(state.rules, { ...d, source: s }))
    if (free !== undefined) d.source = free
  }
}

/** Keeps the meaning of the numbers when the unit changes. */
function convertNumbers(r, from, to) {
  const round = (v) => Number(v.toPrecision(6))
  for (const k of ABS_FIELDS) if (r[k] !== null) r[k] = round(fromSI(toSI(r[k], from), to))
  const cv = (x) => (x === null ? null : round(fromSI(toSI(x, from), to)))
  const cd = (x) => (x === null ? null : round(deltaFromSI(deltaToSI(x, from), to)))
  r.bands = r.bands.map((b) => ({ from: cv(b.from), to: cv(b.to), maxRate: cd(b.maxRate), maxMedianDev: cd(b.maxMedianDev) }))
  for (const k of DELTA_FIELDS) if (r[k] !== null) r[k] = round(deltaFromSI(deltaToSI(r[k], from), to))
}

const onFormInput = debounce(() => {
  if (!state.draft) return
  const prev = state.draft
  const r = readForm()
  const pathChanged = r.path !== prev.path
  if (r.unit !== prev.unit && !pathChanged) {
    // another unit was picked: convert the numbers instead of reinterpreting them
    convertNumbers(r, prev.unit, r.unit)
    writeNumbers(r)
  }
  state.draft = r
  if (pathChanged) {
    onPathChanged()
    fillSources(r)
    fillUnits(r)
    fillAngle(r)
    writeNumbers(r)
  }
  state.dirty = true
  updateDirty()
  stateHelp()
  bandPlaceholders()
  showConflicts()
  showDuplicate()
  showMetaNotes()
  showZones()
  renderList()
  if (pathChanged) {
    refreshChartTargets()
    reloadChart()
  } else renderChart()
}, 250)

form.addEventListener('input', (ev) => {
  if (ev.target.closest('.chart-box') || ev.target.closest('.cal')) return
  if (ev.target.name === 'onReject') onRejectHelp()
  onFormInput()
})
form.addEventListener('change', (ev) => {
  if (ev.target.closest('.chart-box') || ev.target.closest('.cal')) return
  if (ev.target.name === 'onReject') onRejectHelp()
  onFormInput()
})

// Enter in a field must not save: only the Save button does
form.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' || ev.defaultPrevented) return
  const el = ev.target
  if (el.tagName === 'INPUT' && !['button', 'submit', 'checkbox', 'radio'].includes(el.type)) ev.preventDefault()
})

form.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  if (state.readOnly) return
  // only a click (or keypress) on the Save button itself saves
  if (ev.submitter && ev.submitter.type !== 'submit') return
  const r = readForm()
  const dup = duplicateOf(state.rules, r)
  const errors = [...(dup ? [clashText(dup, r)] : []), ...validateRule(r)]
  if (errors.length) return showErrors(errors)
  const rules = state.isNew ? [...state.rules, r] : state.rules.map((x) => (x.id === r.id ? r : x))
  try {
    const out = await api('/rules', { method: 'PUT', body: { rules } })
    state.rules = out.rules.map(normalizeRule)
    state.isNew = false
    state.dirty = false
    state.draft = structuredClone(state.rules.find((x) => x.id === r.id))
    $('#errors').hidden = true
    fillForm(state.draft)
    updateDirty()
    renderList()
    toast('Saved. The rule is active now.')
  } catch (e) {
    showErrors(e.errors ?? [String(e.message)])
  }
})

function showErrors(errors) {
  const box = $('#errors')
  box.hidden = false
  box.innerHTML = 'Not saved:<ul>' + errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('') + '</ul>'
  box.scrollIntoView({ block: 'nearest' })
}

$('#cancel').addEventListener('click', () => {
  if (!confirmDiscard()) return
  if (state.isNew) {
    state.dirty = false
    return closeEditor()
  }
  const r = state.rules.find((x) => x.id === state.selectedId)
  state.dirty = false
  state.selectedId = null
  if (r) openEditor(structuredClone(r), false)
})

$('#delete').addEventListener('click', async () => {
  const r = state.draft
  if (!r || !confirm(`Delete the rule for ${r.path}?`)) return
  try {
    const out = await api('/rules', { method: 'PUT', body: { rules: state.rules.filter((x) => x.id !== r.id) } })
    state.rules = out.rules.map(normalizeRule)
    state.dirty = false
    closeEditor()
    toast('Rule deleted.')
  } catch (e) {
    showErrors(e.errors ?? [String(e.message)])
  }
})

$('#add-rule').addEventListener('click', async () => {
  if (!confirmDiscard()) return
  await loadPaths()
  openEditor(defaultRule({ id: newId() }), true)
  form.elements.path.focus()
  showSuggest()
})

// templates
const tplMenu = $('#tpl-menu')
tplMenu.innerHTML = TEMPLATES.map((t, i) => `<button type="button" data-i="${i}">${escapeHtml(t.name)}<small>${escapeHtml(t.description)}</small></button>`).join('')
$('#tpl-btn').addEventListener('click', (ev) => {
  ev.stopPropagation()
  tplMenu.hidden = !tplMenu.hidden
  $('#tpl-btn').setAttribute('aria-expanded', String(!tplMenu.hidden))
})
tplMenu.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button[data-i]')
  if (!b || !confirmDiscard()) return
  const t = TEMPLATES[Number(b.dataset.i)]
  const existing = duplicateOf(state.rules, { id: '', path: t.rule.path ?? '', source: t.rule.source ?? '' })
  if (existing) {
    tplMenu.hidden = true
    state.dirty = false
    state.isNew = false
    state.selectedId = null
    select(existing.id)
    return toast(`There is already a rule for ${existing.path}; it is open now.`)
  }
  if (state.paths.length === 0) await loadPaths()
  openEditor(defaultRule({ id: newId(), ...t.rule, note: `From template: ${t.name}` }), true)
})

// ---------------------------------------------------------------- path autocomplete

function displayValue(p) {
  if (typeof p.value !== 'number') return ''
  const u = defaultUnit(p.meta.units, p.meta.displayUnits?.targetUnit, p.path)
  return `${fmtNum(fromSI(p.value, u))} ${unitLabel(u)}`
}

const sugList = $('#suggest-list')
const pathInput = form.elements.path
let sugIndex = -1

/** Known paths that match what is typed: every word must appear, or the * pattern must match. */
function suggestions(q) {
  q = q.trim().toLowerCase()
  if (!q) return state.paths
  if (q.includes('*')) return state.paths.filter((p) => pathMatches(q, p.path.toLowerCase()))
  const words = q.split(/\s+/)
  const hits = state.paths.filter((p) => words.every((w) => p.path.toLowerCase().includes(w)))
  // paths starting with the text first
  return hits.sort((x, y) => Number(!x.path.toLowerCase().startsWith(q)) - Number(!y.path.toLowerCase().startsWith(q)))
}

/** "rule: any source" / "rules: can0.115, AdvancedWind" for a path that already has rules. */
function ruleBadge(path) {
  const srcs = state.rules.filter((r) => r.path === path && r.id !== state.draft?.id).map((r) => r.source || 'any source')
  return srcs.length ? ` <span class="badge has-rule">${srcs.length > 1 ? 'rules' : 'rule'}: ${escapeHtml(srcs.join(', '))}</span>` : ''
}

function showSuggest() {
  const rows = suggestions(pathInput.value).slice(0, 200)
  const exact = rows.length === 1 && rows[0].path === pathInput.value.trim()
  sugIndex = -1
  if (rows.length === 0 || exact) return hideSuggest()
  const q = pathInput.value.trim()
  sugList.innerHTML = rows
    .map(
      (p, i) =>
        `<div class="sug-row" role="option" id="sug-${i}" data-path="${escapeHtml(p.path)}"><span class="p">${highlight(p.path, q)}${ruleBadge(p.path)}</span><span class="v">${escapeHtml(displayValue(p))}</span><span class="s">${escapeHtml(p.sources.join(', '))}</span></div>`
    )
    .join('')
  sugList.hidden = false
  pathInput.setAttribute('aria-expanded', 'true')
}

function hideSuggest() {
  sugList.hidden = true
  sugIndex = -1
  pathInput.setAttribute('aria-expanded', 'false')
  pathInput.removeAttribute('aria-activedescendant')
}

function highlight(path, q) {
  if (!q || q.includes('*')) return escapeHtml(path)
  const lower = path.toLowerCase()
  const mark = new Array(path.length).fill(false)
  for (const w of q.toLowerCase().split(/\s+/).filter(Boolean)) {
    const i = lower.indexOf(w)
    if (i >= 0) mark.fill(true, i, i + w.length)
  }
  let out = ''
  for (let i = 0; i < path.length; i++) {
    const open = mark[i] && !mark[i - 1]
    const close = mark[i] && !mark[i + 1]
    out += (open ? '<b>' : '') + escapeHtml(path[i]) + (close ? '</b>' : '')
  }
  return out
}

function moveSuggest(dir) {
  const rows = sugList.querySelectorAll('.sug-row')
  if (!rows.length) return
  rows[sugIndex]?.classList.remove('active')
  sugIndex = (sugIndex + dir + rows.length) % rows.length
  rows[sugIndex].classList.add('active')
  rows[sugIndex].scrollIntoView({ block: 'nearest' })
  pathInput.setAttribute('aria-activedescendant', rows[sugIndex].id)
}

function pick(row) {
  if (!row) return
  pathInput.value = row.dataset.path
  hideSuggest()
  onFormInput()
}

pathInput.addEventListener('focus', async () => {
  if (state.paths.length === 0) await loadPaths()
  showSuggest()
})
pathInput.addEventListener('input', showSuggest)
pathInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    if (sugList.hidden) showSuggest()
    moveSuggest(ev.key === 'ArrowDown' ? 1 : -1)
    ev.preventDefault()
  } else if (ev.key === 'Enter') {
    if (!sugList.hidden && sugIndex >= 0) {
      ev.preventDefault()
      pick(sugList.querySelectorAll('.sug-row')[sugIndex])
    } else if (!sugList.hidden) {
      ev.preventDefault()
      hideSuggest()
    }
  } else if (ev.key === 'Escape') hideSuggest()
})
pathInput.addEventListener('blur', () => setTimeout(hideSuggest, 150))
// mousedown, so the choice lands before the input loses focus
sugList.addEventListener('mousedown', (ev) => {
  ev.preventDefault()
  pick(ev.target.closest('.sug-row'))
})

// ---------------------------------------------------------------- chart: paths and sources

const chart = createRuleChart($('#chart'), $('#tip'), {
  onSelect: (a, b) => setRange(absolute(a, b))
})

function chartPaths() {
  const d = state.draft
  if (!d?.path) return []
  if (!d.path.includes('*')) return [d.path]
  return matchingPaths(d.path).map((p) => p.path)
}

function refreshChartTargets() {
  const sel = $('#chart-path')
  const paths = chartPaths()
  const prev = sel.value
  sel.innerHTML = paths.map((p) => `<option>${escapeHtml(p)}</option>`).join('') || '<option value="">(no matching path)</option>'
  if (paths.includes(prev)) sel.value = prev
  refreshChartSources()
}

function refreshChartSources() {
  const sel = $('#chart-source')
  const path = $('#chart-path').value
  const known = state.paths.find((p) => p.path === path)?.sources ?? []
  const fromLive = state.live.filter((s) => s.path === path).map((s) => s.source)
  const all = [...new Set([...known, ...fromLive])].sort()
  const prev = sel.value
  sel.innerHTML = '<option value="">all sources</option>' + all.map((s) => `<option>${escapeHtml(s)}</option>`).join('')
  if (all.includes(prev)) sel.value = prev
  else if (state.draft?.source && all.includes(state.draft.source)) sel.value = state.draft.source
  else if (all.length === 1) sel.value = all[0]
}

$('#chart-path').addEventListener('change', () => {
  state.userPickedPath = true
  refreshChartSources()
  reloadChart()
})
$('#chart-source').addEventListener('change', renderChart)

// ---------------------------------------------------------------- chart: time range (Grafana style)

const tMenu = $('#t-menu')
tMenu.innerHTML = QUICK_RANGES.map((q) => `<button type="button" data-from="${q.from}">${escapeHtml(q.label)}</button>`).join('')
$('#t-picker').addEventListener('click', (ev) => {
  ev.stopPropagation()
  tMenu.hidden = !tMenu.hidden
  $('#t-picker').setAttribute('aria-expanded', String(!tMenu.hidden))
  for (const b of tMenu.querySelectorAll('button')) b.classList.toggle('current', isLive(state.range) && b.dataset.from === state.range.from)
})
tMenu.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-from]')
  if (b) setRange({ from: b.dataset.from, to: 'now' })
})
document.addEventListener('click', () => {
  tMenu.hidden = true
  tplMenu.hidden = true
  $('#t-picker').setAttribute('aria-expanded', 'false')
  $('#tpl-btn').setAttribute('aria-expanded', 'false')
})
$('#t-back').addEventListener('click', () => setRange(shift(state.range, -1, Date.now())))
$('#t-fwd').addEventListener('click', () => setRange(shift(state.range, 1, Date.now())))
$('#t-refresh').addEventListener('click', () => reloadChart())
$('#t-apply').addEventListener('click', () => {
  const r = { from: $('#t-from').value.trim(), to: $('#t-to').value.trim() }
  const ok = resolveRange(r, Date.now())
  $('#t-from').classList.toggle('invalid', !ok)
  $('#t-to').classList.toggle('invalid', !ok)
  if (ok) setRange(r)
})
for (const id of ['#t-from', '#t-to']) {
  $(id).addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return
    ev.preventDefault()
    $('#t-apply').click()
  })
}

// ---------------------------------------------------------------- chart: calendar
// Grafana style: each of From and To has its own calendar for one date and
// time. The choice is written into that field; "Apply time range" uses it.

const cal = { field: null, view: new Date(), day: new Date(), other: null }
const pad2 = (n) => String(n).padStart(2, '0')
const dateStr = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const timeStr = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
const sameDay = (a, b) => dateStr(a) === dateStr(b)
const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate())
const calBtn = (field) => document.querySelector(`.t-cal-btn[data-for="${field}"]`)

function fieldTime(field) {
  const now = Date.now()
  const res = resolveRange({ from: $('#t-from').value.trim(), to: $('#t-to').value.trim() }, now) ?? resolveRange(state.range, now)
  return res ? new Date(field === 'from' ? res.from : res.to) : new Date(now)
}

function openCal(field) {
  closeCal()
  cal.field = field
  cal.day = fieldTime(field)
  cal.other = fieldTime(field === 'from' ? 'to' : 'from')
  cal.view = new Date(cal.day.getFullYear(), cal.day.getMonth(), 1)
  $('#cal-which').textContent = field === 'from' ? 'From' : 'To'
  $('#cal-time').value = timeStr(cal.day)
  renderCal()
  // open under the field it belongs to
  const box = $('#cal')
  const host = calBtn(field).closest('.t-field')
  host.appendChild(box)
  box.hidden = false
  calBtn(field).setAttribute('aria-expanded', 'true')
}

function closeCal() {
  $('#cal').hidden = true
  for (const b of document.querySelectorAll('.t-cal-btn')) b.setAttribute('aria-expanded', 'false')
  cal.field = null
}

function renderCal() {
  const v = cal.view
  $('#cal-title').textContent = v.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  const first = new Date(v.getFullYear(), v.getMonth(), 1)
  const start = new Date(first)
  start.setDate(1 - ((first.getDay() + 6) % 7)) // weeks start on Monday
  const today = dayStart(new Date()).getTime()
  const sel = dayStart(cal.day).getTime()
  const oth = cal.other ? dayStart(cal.other).getTime() : sel
  const lo = Math.min(sel, oth)
  const hi = Math.max(sel, oth)
  let html = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => `<span class="cal-dow">${d}</span>`).join('')
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    const t = d.getTime()
    const cls = [
      d.getMonth() !== v.getMonth() ? 'other' : '',
      t >= lo && t <= hi ? 'in' : '',
      t === sel ? 'start' : '',
      t === today ? 'today' : ''
    ].join(' ')
    html += `<button type="button" class="cal-day ${cls}" data-d="${dateStr(d)}" ${t > today ? 'disabled' : ''}>${d.getDate()}</button>`
  }
  $('#cal-grid').innerHTML = html
}

$('#cal-grid').addEventListener('click', (ev) => {
  const b = ev.target.closest('.cal-day')
  if (!b || b.disabled) return
  const [y, m, d] = b.dataset.d.split('-').map(Number)
  const day = new Date(y, m - 1, d)
  // a new day starts at midnight for From, ends at 23:59:59 (or now, today) for To
  cal.day = cal.field === 'from' ? day : sameDay(day, new Date()) ? new Date() : new Date(y, m - 1, d, 23, 59, 59)
  $('#cal-time').value = timeStr(cal.day)
  renderCal()
})

$('#cal-prev').addEventListener('click', () => {
  cal.view = new Date(cal.view.getFullYear(), cal.view.getMonth() - 1, 1)
  renderCal()
})
$('#cal-next').addEventListener('click', () => {
  cal.view = new Date(cal.view.getFullYear(), cal.view.getMonth() + 1, 1)
  renderCal()
})
for (const b of document.querySelectorAll('.t-cal-btn')) {
  b.addEventListener('click', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    cal.field === b.dataset.for ? closeCal() : openCal(b.dataset.for)
  })
}
$('#cal').addEventListener('click', (ev) => {
  // inside a <label>: keep clicks from focusing the text field
  if (!ev.target.closest('input')) ev.preventDefault()
  ev.stopPropagation()
})
$('#cal-cancel').addEventListener('click', closeCal)
$('#cal-apply').addEventListener('click', () => {
  const [h, mi, se] = ($('#cal-time').value || '00:00:00').split(':').map(Number)
  const t = new Date(cal.day.getFullYear(), cal.day.getMonth(), cal.day.getDate(), h || 0, mi || 0, se || 0).getTime()
  const input = cal.field === 'from' ? $('#t-from') : $('#t-to')
  // an end at the present keeps streaming live, as in Grafana
  input.value = cal.field === 'to' && t >= Date.now() - 2000 ? 'now' : formatAbs(t)
  input.classList.remove('invalid')
  const next = cal.field === 'from' ? 'to' : null
  closeCal()
  // as in Grafana: after the start, go straight on to the end
  if (next) openCal(next)
  else input.focus()
})
document.addEventListener('keydown', (ev) => ev.key === 'Escape' && !$('#cal').hidden && closeCal())
document.addEventListener('click', (ev) => !$('#cal').hidden && !ev.target.closest('.t-field') && closeCal())

/** Earlier time ranges, newest last, for the "previous range" button. */
const rangeHistory = []

function setRange(r) {
  const cur = state.range
  if (cur.from !== r.from || cur.to !== r.to) {
    rangeHistory.push(cur)
    if (rangeHistory.length > 50) rangeHistory.shift()
  }
  state.range = r
  $('#t-undo').disabled = rangeHistory.length === 0
  reloadChart()
}

$('#t-undo').addEventListener('click', () => {
  const r = rangeHistory.pop()
  $('#t-undo').disabled = rangeHistory.length === 0
  if (!r) return
  state.range = r
  reloadChart()
})

function showRange() {
  $('#t-from').value = state.range.from
  $('#t-to').value = state.range.to
  $('#t-from').classList.remove('invalid')
  $('#t-to').classList.remove('invalid')
  $('#t-label').textContent = describeRange(state.range)
  $('#t-live').hidden = !isLive(state.range)
}

/** Loads the selected range from the history API; if it ends at "now", live data streams on top. */
async function reloadChart() {
  const gen = ++state.gen
  stopWatch()
  state.hist = []
  state.live = []
  $('#hist-warn').hidden = true
  showRange()
  const path = $('#chart-path').value
  const res = resolveRange(state.range, Date.now())
  if (!path || !res || !state.draft) {
    state.loading = false
    return renderChart()
  }
  state.loading = true
  renderChart()
  // start the live stream first, so nothing falls between history and live
  if (isLive(state.range)) await startWatch(gen)
  await loadHistory(gen, path, res.from, res.to)
  if (gen !== state.gen) return
  state.loading = false
  renderChart()
}

async function loadHistory(gen, path, from, to) {
  const bar = $('#progress')
  const day = 86_400_000
  const chunks = []
  for (let t = from; t < to; t += day) chunks.push([t, Math.min(t + day, to)])
  if (chunks.length > 1) bar.hidden = false
  const out = []
  try {
    for (let i = 0; i < chunks.length; i++) {
      if (gen !== state.gen) return
      const [a, b] = chunks[i]
      bar.firstElementChild.style.width = `${(i / chunks.length) * 100}%`
      if (chunks.length > 1) setChartMsg(`Loading history ${i + 1} / ${chunks.length}…`)
      // the path and its rejected values (published by the plugin), so the raw data can be rebuilt
      const q = new URLSearchParams({ paths: `${path},${REJECTED_PREFIX}${path}`, from: new Date(a).toISOString(), to: new Date(b).toISOString(), resolution: '1' })
      const r = await fetch(`/signalk/v2/api/history/values?${q}`, { credentials: 'same-origin' })
      if (!r.ok) throw new Error(r.status === 404 || r.status === 501 ? 'No history provider is installed (for example signalk-to-influxdb2), so only live data is shown.' : `History API: ${r.status} ${r.statusText}`)
      const body = await r.json()
      for (const x of mergeRejected(body.data ?? [], path)) out.push(x)
    }
  } catch (e) {
    if (gen === state.gen) {
      $('#hist-warn').textContent = String(e.message)
      $('#hist-warn').hidden = false
    }
  } finally {
    bar.firstElementChild.style.width = '100%'
    setTimeout(() => (bar.hidden = true), 300)
  }
  if (gen === state.gen) state.hist = out
}

/**
 * Rebuilds the raw data from history rows [time, value, rejected value]. Where
 * the plugin recorded a rejected value, that value is what the sensor sent (the
 * path itself then holds nothing, null or a held value), so it replaces the row.
 */
function mergeRejected(rows, path) {
  const out = []
  const ok = (v) => typeof v === 'number' && Number.isFinite(v)
  for (const row of rows) {
    const t = Date.parse(row[0])
    if (ok(row[2])) out.push({ t, v: row[2], path, source: '', accept: false })
    else if (ok(row[1])) out.push({ t, v: row[1], path, source: '' })
  }
  return out
}

async function startWatch(gen) {
  const path = state.draft?.path
  if (!path) return
  try {
    const { id } = await api('/watch', { method: 'POST', body: { path, source: '' } })
    if (gen !== state.gen) return api(`/watch/${id}`, { method: 'DELETE' }).catch(() => {})
    state.watch = { id, since: 0 }
  } catch (e) {
    $('#hist-warn').textContent = `Live data unavailable: ${e.message}`
    $('#hist-warn').hidden = false
  }
}

function stopWatch() {
  if (state.watch) api(`/watch/${state.watch.id}`, { method: 'DELETE' }).catch(() => {})
  state.watch = null
}

async function pollLive() {
  const w = state.watch
  if (!w || !isLive(state.range) || document.hidden) return
  try {
    const out = await api(`/trace?id=${encodeURIComponent(w.id)}&since=${w.since}`)
    if (state.watch !== w) return
    if (out.samples.length) {
      w.since = out.samples[out.samples.length - 1].t
      state.live.push(...out.samples)
      adoptLivePaths()
    }
    // the window follows the clock
    const res = resolveRange(state.range, Date.now())
    if (res) {
      if (state.hist[0]?.t < res.from) state.hist = state.hist.filter((s) => s.t >= res.from)
      if (state.live[0]?.t < res.from) state.live = state.live.filter((s) => s.t >= res.from)
    }
    if (!state.loading) renderChart()
  } catch (e) {
    if (/expired|Unknown/.test(String(e.message))) reloadChart()
  }
}
setInterval(pollLive, 1000)

/** Paths seen live are added to "Show"; switches to one with data if the chosen one has none. */
function adoptLivePaths() {
  const sel = $('#chart-path')
  const seen = [...new Set(state.live.map((s) => s.path))]
  const have = new Set([...sel.options].map((o) => o.value))
  for (const p of seen) {
    if (have.has(p)) continue
    const o = document.createElement('option')
    o.textContent = p
    sel.appendChild(o)
  }
  sel.querySelector('option[value=""]')?.remove()
  if (!state.userPickedPath && !state.loading && seen.length && !seen.includes(sel.value) && state.hist.length === 0) {
    sel.value = seen[0]
    refreshChartSources()
  } else if ($('#chart-source').options.length <= 1) refreshChartSources()
}

function setChartMsg(text) {
  $('#chart-msg').textContent = text
}

/** History up to the first live sample, then the live samples of the shown path and source. */
function chartSamples() {
  const path = $('#chart-path').value
  const src = $('#chart-source').value
  const live = state.live.filter((s) => s.path === path && (!src || s.source === src))
  const start = live[0]?.t ?? Infinity
  const hist = state.hist.filter((s) => s.t < start)
  return hist.concat(live)
}

// ---------------------------------------------------------------- chart: drawing

function renderChart() {
  const d = state.draft
  if (!d) return
  const res = resolveRange(state.range, Date.now())
  const xRange = res ? [res.from, res.to] : undefined
  const samples = chartSamples()
  const unit = d.unit
  if (samples.length === 0) {
    chart.clear(xRange)
    $('#summary').hidden = true
    $('#table-wrap').hidden = true
    if (!d.path) setChartMsg('Pick a path first.')
    else if (state.loading) setChartMsg($('#chart-msg').textContent.startsWith('Loading history') ? $('#chart-msg').textContent : 'Loading…')
    else setChartMsg(isLive(state.range) ? 'No data yet in this time range. Waiting for live data…' : 'No data in this time range.')
    return
  }
  setChartMsg('')
  const si = ruleToSI(d)
  // while "show unfiltered" is held, every value counts as accepted and no marks are drawn
  const verdicts = state.showRaw ? samples.map(() => ({ accept: true })) : runSeries(si, samples)
  const convD = (v) => deltaFromSI(v, unit)
  // Angles are drawn around their average direction, so a wind from astern
  // (±180°) is one band around 180° instead of lines between the top and the
  // bottom of the plot. The labels show the real values.
  const ang = d.angle ? angleView(samples.map((s) => s.v), unit) : null
  const conv = (v) => fromSI(v, unit)
  const fmtV = ang ? (v) => fmtNum(ang.real(v)) : fmtNum
  const shown = samples.map((s, i) => ({ t: s.t, v: ang ? ang.unwrap(conv(s.v), i) : conv(s.v), source: s.source }))
  // the last good value the plugin sends instead of a rejected one (hold modes)
  const held = state.showRaw
    ? undefined
    : heldValues(d.onReject, d.nullAfterSec * 1000, samples, verdicts).map((h, i) => (h === null ? null : ang ? ang.unwrap(conv(h), i) : conv(h)))
  const vds = verdicts.map((v, i) => ({
    ...v,
    rate: v.rate === undefined ? undefined : convD(v.rate),
    median: v.median === undefined ? undefined : ang ? ang.unwrap(conv(v.median), i) : conv(v.median),
    medianDev: v.medianDev === undefined ? undefined : convD(v.medianDev),
    maxRate: v.maxRate === undefined ? undefined : convD(v.maxRate),
    maxMedianDev: v.maxMedianDev === undefined ? undefined : convD(v.maxMedianDev)
  }))
  const limits = {
    min: d.min ?? undefined,
    max: d.max ?? undefined,
    bands: d.bands.map((b, i) => ({
      from: b.from ?? undefined,
      to: b.to ?? undefined,
      label: `check range ${i + 1}: ${b.from === null ? '−∞' : fmtNum(b.from)} – ${b.to === null ? '+∞' : fmtNum(b.to)} ${unitLabel(unit)}`
    })),
    // the envelope and tooltip use each value's own thresholds (see verdicts)
    maxRate: d.maxRate ?? undefined,
    maxMedianDev: d.maxMedianDev ?? undefined
  }
  const ghost = state.lastSuggestion
    ? [
        { name: 'min', v: conv(state.lastSuggestion.min) },
        { name: 'max', v: conv(state.lastSuggestion.max) }
      ]
    : []
  // while editing a saved rule, mark live points where the saved rule decided differently
  const server = state.dirty && !state.isNew && !state.showRaw ? samples.map((s) => s.accept) : undefined
  chart.set({
    samples: shown,
    verdicts: vds,
    limits,
    hollow: d.state !== 'filter' || state.bypass,
    unitLabel: unitLabel(unit),
    fmt: fmtV,
    fmtDelta: fmtNum,
    turn: ang?.turn,
    medians: vds.map((v) => (v.median === undefined ? null : v.median)),
    dev: state.showRaw ? undefined : (d.maxMedianDev ?? undefined),
    server,
    held,
    ghost,
    xRange
  })
  const counts = { limit: 0, rate: 0, median: 0 }
  let rej = 0
  for (const v of verdicts) {
    if (!v.accept) {
      rej++
      counts[v.reason]++
    }
  }
  if (state.showRaw) {
    $('#summary').hidden = false
    $('#summary').textContent = `Unfiltered: all ${samples.length.toLocaleString()} values`
    return
  }
  const pct = ((rej / samples.length) * 100).toFixed(rej && rej / samples.length < 0.01 ? 2 : 1)
  $('#summary').hidden = false
  $('#summary').textContent = `${rej.toLocaleString()} of ${samples.length.toLocaleString()} would be rejected (${pct} %)  ·  limit ${counts.limit} · rate ${counts.rate} · median ${counts.median}`
  if ($('#table-toggle').checked) renderTable(shown.map((s) => ({ ...s, v: ang ? ang.real(s.v) : s.v })), vds)
}

/**
 * Display helpers for angle data. unwrap(v, i) moves value i by whole turns to
 * within half a turn of the local average direction, which follows the data
 * continuously: a wind from astern stays one band around 180°, and a wind that
 * veers through 180° is drawn as a smooth turn instead of jumping between the
 * top and the bottom of the plot. real() gives back the value in the data's
 * own convention (−180…180, or 0…360 when no value is negative).
 */
function angleView(siValues, unit) {
  const turn = fromSI(2 * Math.PI, unit)
  const n = siValues.length
  const half = Math.max(10, Math.min(600, Math.round(n / 200))) // samples each side
  const cos = siValues.map(Math.cos)
  const sin = siValues.map(Math.sin)
  // running sums for a centred moving circular mean
  const cs = new Float64Array(n + 1)
  const ss = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) {
    cs[i + 1] = cs[i] + cos[i]
    ss[i + 1] = ss[i] + sin[i]
  }
  const centre = new Float64Array(n)
  let prev = null
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half)
    const b = Math.min(n, i + half + 1)
    const sx = cs[b] - cs[a]
    const sy = ss[b] - ss[a]
    let c = Math.hypot(sx, sy) > 1e-9 ? fromSI(Math.atan2(sy, sx), unit) : (prev ?? 0)
    if (prev !== null) c -= turn * Math.round((c - prev) / turn) // continuous
    centre[i] = c
    prev = c
  }
  const signed = siValues.some((v) => v < 0)
  return {
    turn,
    unwrap: (v, i) => v - turn * Math.round((v - centre[Math.min(i, n - 1)]) / turn),
    real: (v) => {
      const w = v - turn * Math.floor(v / turn) // 0 … turn
      return signed && w > turn / 2 ? w - turn : w
    }
  }
}

function renderTable(shown, vds) {
  const wrap = $('#table-wrap')
  wrap.hidden = false
  const rows = []
  for (let i = shown.length - 1; i >= 0 && rows.length < 500; i--) {
    if (vds[i].accept) continue
    const s = shown[i]
    const v = vds[i]
    rows.push(
      `<tr><td>${fmtTime(s.t)}</td><td class="num">${fmtNum(s.v)}</td><td>${v.reason}</td><td class="num">${fmtNum(v.rate)}</td><td class="num">${fmtNum(v.medianDev)}</td><td>${escapeHtml(s.source || 'history')}</td></tr>`
    )
  }
  const u = unitLabel(state.draft.unit)
  wrap.innerHTML = rows.length
    ? `<table><thead><tr><th>Time</th><th class="num">Value ${u}</th><th>Reason</th><th class="num">Rate ${u}/s</th><th class="num">From median</th><th>Source</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
    : '<p class="muted small">Nothing would be rejected.</p>'
}

// "Show unfiltered": the data without the filter, until switched off again
$('#raw-toggle').addEventListener('change', () => {
  state.showRaw = $('#raw-toggle').checked
  renderChart()
})

// phones: the legend starts folded
if (matchMedia('(max-width: 600px)').matches) $('.legend-box').open = false

// theme: auto (follows the device) → light → dark, remembered in this browser
{
  const btn = $('#theme')
  const ICON = { auto: '◐', light: '☀', dark: '☾' }
  const NEXT = { auto: 'light', light: 'dark', dark: 'auto' }
  let cur = 'auto'
  try {
    cur = ICON[localStorage.getItem('spikeFilter.theme')] ? localStorage.getItem('spikeFilter.theme') : 'auto'
  } catch {}
  const apply = () => {
    if (cur === 'auto') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = cur
    btn.textContent = ICON[cur]
    btn.title = `Theme: ${cur}`
    btn.setAttribute('aria-label', `Theme: ${cur}`)
    chart.retheme()
  }
  apply()
  btn.addEventListener('click', () => {
    cur = NEXT[cur]
    try {
      localStorage.setItem('spikeFilter.theme', cur)
    } catch {}
    apply()
  })
}

$('#fit').addEventListener('change', () => chart.setFit($('#fit').checked))
// rejected values as markers, or (off) only as ticks along the bottom edge; remembered in this browser
$('#marks-toggle').checked = localStorage.getItem('spikeFilter.marks') !== 'off'
chart.setMarks($('#marks-toggle').checked)
$('#marks-toggle').addEventListener('change', () => {
  const on = $('#marks-toggle').checked
  localStorage.setItem('spikeFilter.marks', on ? 'on' : 'off')
  chart.setMarks(on)
})
$('#table-toggle').addEventListener('change', () => {
  if (!$('#table-toggle').checked) $('#table-wrap').hidden = true
  renderChart()
})

// ---------------------------------------------------------------- suggestion

$('#suggest').addEventListener('click', () => {
  const samples = chartSamples()
  const angle = !$('#angle-wrap').hidden && form.elements.angle.checked
  const d = readForm()
  const si = ruleToSI(d)
  // values outside min/max are always rejected: they don't count (sensor "no data" codes)
  const opts = { min: si.min, max: si.max, staleMs: si.staleResetMs }
  const s = suggest(samples, angle, 3, opts)
  if (s) {
    // one suggestion per check range, from the values inside it
    s.ranges = (si.bands ?? []).length ? suggestRanges(samples, angle, si.bands, 3, opts) : []
    s.bands = d.bands
    s.limited = si.min !== undefined || si.max !== undefined
  }
  if (!s) {
    $('#suggest-out').textContent = 'Not enough data in the chart. Choose a longer time range.'
    $('#suggest-apply').hidden = true
    return
  }
  state.lastSuggestion = s
  showSuggestion(s)
  renderChart()
})

function showSuggestion(s) {
  const u = form.elements.unit.value
  const ul = unitLabel(u)
  const d = (v) => fmtNum(deltaFromSI(v, u))
  const bound = (v) => (v === null ? '' : fmtNum(v))
  let html =
    `From ${s.samples.toLocaleString()} samples${s.limited ? ' inside min/max' : ''}: min <b>${fmtNum(fromSI(s.min, u))}</b>, max <b>${fmtNum(fromSI(s.max, u))}</b> ${ul}, ` +
    `max rate <b>${d(s.maxRate)}</b> ${ul}/s, median deviation <b>${d(s.maxMedianDev)}</b> ${ul}${s.ranges.length ? ' (the rule’s: used outside the ranges and for ranges without their own)' : ''}` +
    ` <span class="muted">(99.9 %: rate ${d(s.p999Rate)}, deviation ${d(s.p999Dev)})</span>`
  if (s.ranges.length) {
    html +=
      '<table class="sug-ranges"><thead><tr><th>Check range</th><th class="num">Values</th>' +
      `<th class="num">Max rate ${ul}/s</th><th class="num">Median deviation ${ul}</th></tr></thead><tbody>` +
      s.ranges
        .map((r, i) => {
          const b = s.bands[i]
          const name = b.to === null ? `${bound(b.from)} ${ul} and above` : b.from === null ? `up to ${bound(b.to)} ${ul}` : `${bound(b.from)} – ${bound(b.to)} ${ul}`
          return r
            ? `<tr><td>${escapeHtml(name)}</td><td class="num">${r.samples.toLocaleString()}</td><td class="num"><b>${d(r.maxRate)}</b></td><td class="num"><b>${d(r.maxMedianDev)}</b></td></tr>`
            : `<tr class="muted"><td>${escapeHtml(name)}</td><td colspan="3">No values in this range in the chart: no suggestion, left as it is.</td></tr>`
        })
        .join('') +
      '</tbody></table>'
  }
  $('#suggest-out').innerHTML = html
  $('#suggest-apply').hidden = false
  $('#suggest-apply').disabled = state.readOnly
}

$('#suggest-apply').addEventListener('click', () => {
  const s = state.lastSuggestion
  if (!s) return
  const u = form.elements.unit.value
  const round = (v) => Number(v.toPrecision(3))
  const f = form.elements
  f.min.value = round(fromSI(s.min, u))
  f.max.value = round(fromSI(s.max, u))
  f.maxRate.value = round(deltaFromSI(s.maxRate, u))
  f.maxMedianDev.value = round(deltaFromSI(s.maxMedianDev, u))
  // each range with values gets its own; ranges without values are not touched
  const rows = $('#bands').querySelectorAll('.band-row')
  s.ranges.forEach((r, i) => {
    if (!r || !rows[i]) return
    rows[i].querySelector('.band-rate').value = round(deltaFromSI(r.maxRate, u))
    rows[i].querySelector('.band-dev').value = round(deltaFromSI(r.maxMedianDev, u))
  })
  state.lastSuggestion = null
  $('#suggest-apply').hidden = true
  $('#suggest-out').textContent = 'Applied. Check the chart, then save.'
  onFormInput()
})

// ---------------------------------------------------------------- bypass, import, stats, log

$('#bypass').addEventListener('change', async (ev) => {
  const on = ev.target.checked
  if (on && !confirm('Bypass all filtering? Every value, including spikes, will pass through until you turn this off.')) {
    ev.target.checked = false
    return
  }
  try {
    setBypass((await api('/bypass', { method: 'PUT', body: { bypass: on } })).bypass)
  } catch (e) {
    ev.target.checked = !on
    alert(e.message)
  }
})

function setBypass(on) {
  state.bypass = on
  $('#bypass').checked = on
  $('#bypass-banner').hidden = !on
}

$('#import').addEventListener('change', async (ev) => {
  const file = ev.target.files?.[0]
  ev.target.value = ''
  if (!file) return
  let data
  try {
    data = JSON.parse(await file.text())
  } catch {
    return alert('That file is not JSON.')
  }
  if (!Array.isArray(data.rules)) return alert('That file has no "rules" list. Use a file made with Export.')
  if (!confirmDiscard()) return
  const replace = confirm(`Import ${data.rules.length} rules.\n\nOK = replace all current rules\nCancel = merge (same id replaces, new ones are added)`)
  try {
    const out = await api('/import', { method: 'POST', body: { rules: data.rules, replace } })
    state.rules = out.rules.map(normalizeRule)
    state.dirty = false
    closeEditor()
    toast(`Imported ${data.rules.length} rules.`)
  } catch (e) {
    alert('Import failed:\n' + e.message)
  }
})

$('#reset-stats').addEventListener('click', async () => {
  if (!confirm('Set all counters to zero?')) return
  await api('/stats', { method: 'DELETE' }).catch(() => {})
  pollStats()
})

async function pollStats() {
  try {
    const out = await api('/stats')
    state.stats = out.stats
    state.alerts = out.alerts
    if (out.bypass !== state.bypass) setBypass(out.bypass)
    const active = state.rules.filter((r) => r.state !== 'off')
    const rej = Object.values(out.stats).reduce((a, s) => a + s.rejected, 0)
    $('#status').textContent = `${active.length} active rules · ${rej.toLocaleString()} values rejected since start`
    renderList()
  } catch {
    /* shown by the auth banner */
  }
}

async function pollLog() {
  try {
    const { entries } = await api('/log')
    $('#log-body').innerHTML =
      entries
        .slice()
        .reverse()
        .map((e) => {
          const u = state.rules.find((r) => r.id === e.ruleId)?.unit ?? 'SI'
          return `<tr><td>${fmtTime(e.t)}</td><td class="path">${escapeHtml(e.path)}</td><td>${escapeHtml(e.source)}</td><td class="num">${fmtNum(fromSI(e.value, u))} ${escapeHtml(unitLabel(u))}</td><td class="reason-${e.reason}">${escapeHtml(e.reason)}</td><td>${escapeHtml(e.action)}</td></tr>`
        })
        .join('') || '<tr><td colspan="6" class="muted">Nothing rejected yet.</td></tr>'
  } catch {
    /* ignore */
  }
}

$('#clear-log').addEventListener('click', async () => {
  await api('/log', { method: 'DELETE' }).catch(() => {})
  pollLog()
})

// ---------------------------------------------------------------- toast

let toastTimer
function toast(text) {
  let el = $('#toast')
  if (!el) {
    el = document.createElement('div')
    el.id = 'toast'
    el.setAttribute('role', 'status')
    Object.assign(el.style, { position: 'fixed', bottom: '16px', left: '50%', transform: 'translateX(-50%)', background: 'var(--ink)', color: 'var(--surface)', padding: '8px 14px', borderRadius: '6px', zIndex: 50 })
    document.body.appendChild(el)
  }
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (el.hidden = true), 2500)
}

window.addEventListener('beforeunload', (ev) => {
  stopWatch()
  if (state.dirty) {
    ev.preventDefault()
    ev.returnValue = ''
  }
})

// ---------------------------------------------------------------- start

/** Only an admin can change anything; everyone else who may read Signal K sees a read-only view. */
async function checkAccess() {
  let s = {}
  try {
    const r = await fetch('/skServer/loginStatus', { credentials: 'same-origin' })
    if (r.ok) s = await r.json()
  } catch {
    // unknown: the API answers decide
  }
  // with security off there is no login status and everyone is admin
  const admin = s.status === 'loggedIn' ? s.userLevel === 'admin' : s.authenticationRequired !== true
  if (admin) return
  state.readOnly = true
  document.body.classList.add('read-only')
  $('#readonly-banner').hidden = false
  for (const id of ['#bypass', '#add-rule', '#tpl-btn', '#import', '#reset-stats', '#band-add', '#delete', '#save', '#suggest-apply']) $(id).disabled = true
  for (const el of form.querySelectorAll('[name]')) el.disabled = true
}

async function init() {
  showRange()
  await checkAccess()
  try {
    state.rules = (await api("/rules")).rules.map(normalizeRule)
  } catch (e) {
    if (e.message !== 'not authorized') $('#empty').innerHTML = `<p>Could not load the rules: ${escapeHtml(e.message)}</p><p class="muted">Is the Spike Filter plugin enabled?</p>`
    return
  }
  renderList()
  await Promise.all([pollStats(), pollLog(), loadPaths()])
  setInterval(pollStats, 2000)
  setInterval(pollLog, 3000)
  if (state.rules[0]) select(state.rules[0].id)
}

init()
