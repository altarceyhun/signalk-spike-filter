// Rule chart: a uPlot time series of one path with the rule drawn on it.
//
// Accepted values are a line. Rejected values are markers whose shape tells
// the reason (✕ limit, ▲ rate, ● median); hollow when the rule only
// monitors. Limits are dashed lines with the region beyond hatched, the check
// range is a tinted band, and the running median ± max deviation is a
// translucent envelope. Values far outside the view are pinned to the top or
// bottom edge with their value, so one 1200 m spike can't flatten the chart.
// When the rule holds the last good value, that value is a dashed line.
// Markers are thinned to the extremes of each few pixels and drawn under the
// line, so thousands of rejections can't hide the data; switched off, they
// become ticks along the bottom edge.

import uPlot from './vendor/uPlot.esm.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

function theme() {
  return {
    surface: css('--surface'),
    ink: css('--ink'),
    ink2: css('--ink-2'),
    grid: css('--grid'),
    series: css('--series'),
    crit: css('--crit'),
    aqua: css('--aqua'),
    band: css('--band'),
    bandEdge: css('--band-edge'),
    envelope: css('--envelope'),
    ghost: css('--ghost'),
    hatch: css('--hatch')
  }
}

const REASON_LABEL = { limit: 'outside limits', rate: 'max rate', median: 'median deviation' }

/**
 * @param {HTMLElement} el container
 * @param {HTMLElement} tip tooltip element
 * @param {{onSelect?: (fromMs:number, toMs:number) => void}} cb
 *   Grafana-style: dragging selects a new time range.
 */
export function createRuleChart(el, tip, cb = {}) {
  let plot
  let model = null // last data passed to set()
  let fit = true
  let showMarks = true
  let t = theme()

  function marker(ctx, shape, x, y, r, color, hollow) {
    ctx.save()
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.lineWidth = 2
    ctx.beginPath()
    if (shape === 'limit') {
      ctx.moveTo(x - r, y - r)
      ctx.lineTo(x + r, y + r)
      ctx.moveTo(x + r, y - r)
      ctx.lineTo(x - r, y + r)
      ctx.stroke()
    } else if (shape === 'rate' || shape === 'up') {
      ctx.moveTo(x, y - r)
      ctx.lineTo(x + r, y + r * 0.8)
      ctx.lineTo(x - r, y + r * 0.8)
      ctx.closePath()
      hollow ? ctx.stroke() : ctx.fill()
    } else if (shape === 'down') {
      ctx.moveTo(x, y + r)
      ctx.lineTo(x + r, y - r * 0.8)
      ctx.lineTo(x - r, y - r * 0.8)
      ctx.closePath()
      hollow ? ctx.stroke() : ctx.fill()
    } else if (shape === 'diamond') {
      ctx.moveTo(x, y - r)
      ctx.lineTo(x + r, y)
      ctx.lineTo(x, y + r)
      ctx.lineTo(x - r, y)
      ctx.closePath()
      ctx.fill()
    } else if (shape === 'ring') {
      ctx.lineWidth = 1.5
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.stroke()
    } else {
      ctx.arc(x, y, r * 0.8, 0, Math.PI * 2)
      hollow ? ctx.stroke() : ctx.fill()
    }
    ctx.restore()
  }

  function hatchPattern(ctx) {
    const c = document.createElement('canvas')
    c.width = c.height = 8 * devicePixelRatio
    const g = c.getContext('2d')
    g.strokeStyle = t.hatch
    g.lineWidth = devicePixelRatio
    g.beginPath()
    g.moveTo(0, c.height)
    g.lineTo(c.width, 0)
    g.stroke()
    return ctx.createPattern(c, 'repeat')
  }

  function hline(u, ctx, y, color, dash, label, align = 'top') {
    const { left, width } = u.bbox
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5 * devicePixelRatio
    ctx.setLineDash(dash.map((d) => d * devicePixelRatio))
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(left + width, y)
    ctx.stroke()
    if (label) {
      ctx.setLineDash([])
      ctx.font = `${11 * devicePixelRatio}px system-ui, sans-serif`
      ctx.fillStyle = t.ink2
      ctx.textAlign = 'right'
      ctx.textBaseline = align === 'top' ? 'bottom' : 'top'
      ctx.fillText(label, left + width - 4 * devicePixelRatio, y + (align === 'top' ? -3 : 3) * devicePixelRatio)
    }
    ctx.restore()
  }

  /**
   * Where the check ranges meet the view: their visible edges, one label per
   * range (above its upper edge, else above its lower edge), and the ranges
   * that fill the whole view.
   */
  function bandMarks(u) {
    const { top, height } = u.bbox
    const yOf = (v) => u.valToPos(v, 'y', true)
    const edges = []
    const labels = []
    const inside = []
    for (const b of model?.limits?.bands ?? []) {
      const yTo = b.to !== undefined ? yOf(b.to) : -Infinity
      const yFrom = b.from !== undefined ? yOf(b.from) : Infinity
      const showTo = yTo > top && yTo < top + height
      const showFrom = yFrom > top && yFrom < top + height
      if (showTo) edges.push([yTo])
      if (showFrom) edges.push([yFrom])
      if (showTo || showFrom) labels.push([showTo ? yTo : yFrom, b.label])
      else if (yTo <= top && yFrom >= top + height) inside.push(b.label)
    }
    return { edges, labels, inside }
  }

  // Background: hatched beyond limits, tinted check range.
  function drawBackground(u) {
    if (!model) return
    const { ctx } = u
    const { left, top, width, height } = u.bbox
    const lim = model.limits
    const yOf = (v) => u.valToPos(v, 'y', true)
    const clampY = (y) => Math.min(top + height, Math.max(top, y))
    ctx.save()
    for (const b of lim.bands ?? []) {
      const y1 = clampY(b.to !== undefined ? yOf(b.to) : top)
      const y2 = clampY(b.from !== undefined ? yOf(b.from) : top + height)
      if (y2 > y1) {
        ctx.fillStyle = t.band
        ctx.fillRect(left, y1, width, y2 - y1)
      }
    }
    // dotted edges of the check ranges (their labels are drawn on top, in drawForeground)
    for (const [y] of bandMarks(u).edges) {
      ctx.strokeStyle = t.bandEdge
      ctx.lineWidth = devicePixelRatio
      ctx.setLineDash([2 * devicePixelRatio, 3 * devicePixelRatio])
      ctx.beginPath()
      ctx.moveTo(left, y)
      ctx.lineTo(left + width, y)
      ctx.stroke()
      ctx.setLineDash([])
    }
    const pat = hatchPattern(ctx)
    if (lim.max !== undefined) {
      const y = clampY(yOf(lim.max))
      if (y > top) {
        ctx.fillStyle = pat
        ctx.fillRect(left, top, width, y - top)
      }
    }
    if (lim.min !== undefined) {
      const y = clampY(yOf(lim.min))
      if (y < top + height) {
        ctx.fillStyle = pat
        ctx.fillRect(left, y, width, top + height - y)
      }
    }
    ctx.restore()
  }

  // Foreground: limit lines, ghost suggestion lines, markers.
  function drawForeground(u) {
    if (!model) return
    const { ctx } = u
    const { left, top, width, height } = u.bbox
    const [ymin, ymax] = [u.scales.y.min, u.scales.y.max]
    const inView = (v) => v >= ymin && v <= ymax
    const lim = model.limits
    const unit = model.unitLabel
    const fmt = model.fmt
    const lines = [
      ['max', lim.max, t.ink2, [6, 4]],
      ['min', lim.min, t.ink2, [6, 4]]
    ]
    for (const [name, v, color, dash] of lines) {
      if (v === undefined) continue
      if (inView(v)) hline(u, ctx, u.valToPos(v, 'y', true), color, dash, `${name} ${fmt(v)} ${unit}`, name === 'max' ? 'top' : 'bottom')
      else {
        // off-screen limit: a small note at the left edge, on a backing so markers can't hide it
        ctx.save()
        ctx.font = `${11 * devicePixelRatio}px system-ui, sans-serif`
        const above = v > ymax
        const text = `${name} ${fmt(v)} ${unit} ${above ? '↑' : '↓'}`
        const tw = ctx.measureText(text).width
        const pad = 3 * devicePixelRatio
        const lh = 14 * devicePixelRatio
        const x = left + 4 * devicePixelRatio
        const y = above ? top + 2 * devicePixelRatio : top + height - lh - 2 * devicePixelRatio
        ctx.fillStyle = t.surface
        ctx.globalAlpha = 0.85
        ctx.fillRect(x - pad, y, tw + pad * 2, lh)
        ctx.globalAlpha = 1
        ctx.fillStyle = t.ink2
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(text, x, y + lh / 2)
        ctx.restore()
      }
    }
    // check range labels, on a backing so the data line can't hide them
    const bm = bandMarks(u)
    const tag = (text, x, y) => {
      ctx.save()
      ctx.font = `${10 * devicePixelRatio}px system-ui, sans-serif`
      const tw = ctx.measureText(text).width
      const lh = 13 * devicePixelRatio
      ctx.fillStyle = t.surface
      ctx.globalAlpha = 0.85
      ctx.fillRect(x - 2 * devicePixelRatio, y - lh, tw + 4 * devicePixelRatio, lh)
      ctx.globalAlpha = 1
      ctx.fillStyle = t.bandEdge
      ctx.textAlign = 'left'
      ctx.textBaseline = 'bottom'
      ctx.fillText(text, x, y - 1 * devicePixelRatio)
      ctx.restore()
    }
    // right-aligned, clear of the limit notes on the left
    const tagR = (text, y) => {
      ctx.font = `${10 * devicePixelRatio}px system-ui, sans-serif`
      tag(text, Math.max(left + 4 * devicePixelRatio, left + width - ctx.measureText(text).width - 6 * devicePixelRatio), y)
    }
    for (const [y, label] of bm.labels) if (label && y - 14 * devicePixelRatio > top) tagR(label, y - 1 * devicePixelRatio)
    if (bm.inside.length) tagR(`inside ${bm.inside.join(', ')}`, top + 16 * devicePixelRatio)
    for (const g of model.ghost ?? []) {
      if (g.v !== undefined && inView(g.v)) hline(u, ctx, u.valToPos(g.v, 'y', true), t.ghost, [2, 3], `suggested ${g.name} ${fmt(g.v)} ${unit}`, g.name === 'max' ? 'top' : 'bottom')
    }

  }

  /** Thins marks: per column of COL px, the lowest and highest in view and the farthest pinned ones. */
  const COL = 2
  function thinMarks(u, inView, ymax) {
    const xs = u.data[0]
    const [xmin, xmax] = [u.scales.x.min, u.scales.x.max]
    const cols = new Map()
    const keep = []
    for (const i of model.marks) {
      const x0 = xs[i]
      if (x0 < xmin || x0 > xmax) continue
      const vd = model.verdicts[i]
      if (vd.accept) {
        keep.push(i)
        continue
      }
      const v = model.samples[i].v
      const key = Math.round(u.valToPos(x0, 'x') / COL) * 4 + (inView(v) ? 0 : v > ymax ? 1 : 2)
      const c = cols.get(key)
      if (!c) cols.set(key, { lo: i, hi: i })
      else {
        if (v < model.samples[c.lo].v) c.lo = i
        if (v > model.samples[c.hi].v) c.hi = i
      }
      if (model.server && model.server[i] !== undefined && model.server[i] !== vd.accept) keep.push(i)
    }
    for (const [key, c] of cols) {
      const edge = key % 4
      if (edge === 1) keep.push(c.hi)
      else if (edge === 2) keep.push(c.lo)
      else keep.push(...(c.lo === c.hi ? [c.lo] : [c.lo, c.hi]))
    }
    return [...new Set(keep)].sort((a, b) => a - b)
  }

  // Markers for rejected (and confirmed) values, drawn before the lines so the accepted line stays on top.
  function drawMarks(u) {
    if (!model || !model.marks?.length) return
    const { ctx } = u
    const { left, top, width, height } = u.bbox
    const [ymin, ymax] = [u.scales.y.min, u.scales.y.max]
    const inView = (v) => v >= ymin && v <= ymax
    const fmt = model.fmt
    const xs = u.data[0]
    const list = thinMarks(u, inView, ymax)
    if (!showMarks) {
      // ticks along the bottom edge: where values were rejected, without covering the data
      ctx.save()
      ctx.fillStyle = t.crit
      const h = 6 * devicePixelRatio
      for (const i of list) {
        if (model.verdicts[i].accept) continue
        ctx.fillRect(Math.round(u.valToPos(xs[i], 'x', true)), top + height - h, Math.max(1, devicePixelRatio), h)
      }
      ctx.restore()
      return
    }
    // many marks: smaller and translucent
    const dense = list.length > 300
    const r = (dense ? 2.8 : 4.5) * devicePixelRatio
    // pinned value labels: skip one when it would touch the previous label or the limit note
    const lastLabelX = { up: -Infinity, down: -Infinity }
    const noteRight = left + 110 * devicePixelRatio
    ctx.save()
    ctx.beginPath()
    ctx.rect(left - r * 2, top - r * 2, width + r * 4, height + r * 4)
    ctx.clip()
    if (dense) ctx.globalAlpha = 0.6
    for (const i of list) {
      const x0 = xs[i]
      const s = model.samples[i]
      const vd = model.verdicts[i]
      const x = u.valToPos(x0, 'x', true)
      if (vd.accept) {
        if (vd.confirmed) marker(ctx, 'diamond', x, u.valToPos(s.v, 'y', true), r * 0.8, t.aqua)
      } else if (inView(s.v)) {
        marker(ctx, vd.reason, x, u.valToPos(s.v, 'y', true), r, t.crit, model.hollow)
      } else {
        const above = s.v > ymax
        const y = above ? top + r * 1.3 : top + height - r * 1.3
        marker(ctx, above ? 'up' : 'down', x, y, r, t.crit, model.hollow)
        const edge = above ? 'up' : 'down'
        if (x > noteRight && x - lastLabelX[edge] > 46 * devicePixelRatio) {
          lastLabelX[edge] = x
          ctx.font = `${10 * devicePixelRatio}px system-ui, sans-serif`
          ctx.fillStyle = t.ink
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.fillText(fmt(s.v), x + r * 1.6, y)
        }
      }
      if (model.server && model.server[i] !== undefined && model.server[i] !== vd.accept) {
        marker(ctx, 'ring', x, inView(s.v) ? u.valToPos(s.v, 'y', true) : top + height / 2, r * 1.9, t.ink2)
      }
    }
    ctx.restore()
  }

  function tooltip(u) {
    const i = u.cursor.idx
    if (!model || i === null || i === undefined || !model.samples[i]) {
      tip.hidden = true
      return
    }
    const s = model.samples[i]
    const vd = model.verdicts[i]
    const fmt = model.fmt
    const unit = model.unitLabel
    const rows = [
      `<b>${new Date(s.t).toLocaleString()}</b>`,
      `value <b>${fmt(s.v)} ${esc(unit)}</b>`,
      vd.accept
        ? `<span class="ok">accepted${vd.confirmed ? ' (confirmed)' : vd.fresh ? ' (first value)' : vd.unchecked ? ' (outside check range)' : ''}</span>`
        : `<span class="bad">${model.hollow ? 'would be rejected' : 'rejected'}: ${REASON_LABEL[vd.reason]}</span>`
    ]
    const h = model.held?.[i]
    if (!vd.accept && h !== null && h !== undefined) rows.push(`${model.hollow ? 'would send' : 'sent'} <b>${fmt(h)} ${esc(unit)}</b> (last good value)`)
    const limRate = vd.maxRate ?? model.limits.maxRate
    const limDev = vd.maxMedianDev ?? model.limits.maxMedianDev
    if (vd.rate !== undefined) rows.push(`rate ${model.fmtDelta(vd.rate)} ${unit}/s${limRate !== undefined ? ` (limit ${model.fmtDelta(limRate)})` : ''}`)
    if (vd.medianDev !== undefined) rows.push(`from median ${model.fmtDelta(vd.medianDev)} ${unit}${limDev !== undefined ? ` (limit ${model.fmtDelta(limDev)})` : ''}`)
    if (model.server && model.server[i] !== undefined && model.server[i] !== vd.accept) rows.push(`<span class="muted">saved rule: ${model.server[i] ? 'accepted' : 'rejected'}</span>`)
    if (s.source) rows.push(`<span class="muted">${esc(s.source)}</span>`)
    tip.innerHTML = rows.join('<br>')
    tip.hidden = false
    const { left, top } = u.cursor
    const box = el.getBoundingClientRect()
    const tw = tip.offsetWidth
    const x = left + u.bbox.left / devicePixelRatio
    tip.style.left = `${Math.min(Math.max(0, x + 14), box.width - tw - 4)}px`
    tip.style.top = `${Math.max(0, top + 10)}px`
  }

  function yRange(u, dmin, dmax) {
    if (!model || model.samples.length === 0) return [0, 1]
    let lo = Infinity
    let hi = -Infinity
    if (fit) {
      // the accepted values decide the view; spikes get pinned to the edge
      for (let i = 0; i < model.samples.length; i++) {
        if (!model.verdicts[i].accept) continue
        const v = model.samples[i].v
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
      if (lo === Infinity) {
        // nothing accepted: show the raw values
        for (const s of model.samples) {
          if (s.v < lo) lo = s.v
          if (s.v > hi) hi = s.v
        }
      }
    } else {
      for (const s of model.samples) {
        if (s.v < lo) lo = s.v
        if (s.v > hi) hi = s.v
      }
      for (const v of [model.limits.min, model.limits.max]) {
        if (v === undefined) continue
        lo = Math.min(lo, v)
        hi = Math.max(hi, v)
      }
    }
    const span = Math.max(hi - lo, Math.abs(hi) * 0.02, 1e-3)
    return [lo - span * 0.15, hi + span * 0.15]
  }

  function build() {
    t = theme()
    plot?.destroy()
    const w = el.clientWidth || 600
    const h = Math.max(220, Math.min(380, Math.round(w * 0.45)))
    const axis = { stroke: t.ink2, grid: { stroke: t.grid, width: 1 }, ticks: { stroke: t.grid, width: 1 }, font: '11px system-ui, sans-serif' }
    plot = new uPlot(
      {
        width: w,
        height: h,
        legend: { show: false },
        cursor: {
          drag: { x: true, y: false, setScale: false },
          points: { show: false },
          bind: {
            // no double-click action (uPlot would reset the zoom)
            dblclick: () => null
          }
        },
        scales: {
          x: { time: true, range: (u, min, max) => (model?.xRange ? [model.xRange[0] / 1000, model.xRange[1] / 1000] : [min, max]) },
          y: { range: yRange }
        },
        axes: [{ ...axis }, { ...axis, size: w < 500 ? 44 : 60, values: (u, vals) => vals.map((v) => (model ? model.fmt(v) : v)) }],
        series: [
          {},
          {
            label: 'accepted',
            stroke: t.series,
            width: 2,
            // like Grafana's "connect null values: never": a rejected value leaves a gap
            spanGaps: false,
            // a lone accepted value between gaps has no line: draw it as a dot
            points: { show: false, size: 5, width: 1, fill: t.series, filter: () => (model?.lone?.length ? model.lone : null) },
            gaps: wrapGaps
          },
          { label: 'median', stroke: t.envelope, width: 1, points: { show: false }, gaps: wrapGaps },
          { label: 'upper', stroke: 'transparent', width: 0, points: { show: false }, gaps: wrapGaps },
          { label: 'lower', stroke: 'transparent', width: 0, points: { show: false }, gaps: wrapGaps },
          { label: 'held', stroke: t.series, width: 1.5, dash: [5, 4], spanGaps: false, points: { show: false }, gaps: wrapGaps }
        ],
        bands: [{ series: [3, 4], fill: t.envelope }],
        hooks: {
          drawClear: [drawBackground, drawMarks],
          draw: [drawForeground],
          setCursor: [tooltip],
          setSelect: [
            (u) => {
              if (u.select.width > 3) {
                const a = u.posToVal(u.select.left, 'x') * 1000
                const b = u.posToVal(u.select.left + u.select.width, 'x') * 1000
                cb.onSelect?.(Math.round(a), Math.round(b))
              }
              u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false)
            }
          ]
        }
      },
      empty(),
      el
    )
    plot.over.addEventListener('mouseleave', () => (tip.hidden = true))
    if (model) plot.setData(model.data)
  }

  /**
   * Angles: where a line would jump across the ±180° seam, leave a gap instead
   * of a stroke through the whole plot.
   */
  function wrapGaps(u, sidx, idx0, idx1, nullGaps) {
    const br = model?.breaks?.[sidx]
    if (!br || br.length === 0) return nullGaps
    const xs = u.data[0]
    const out = [...nullGaps]
    for (const [a, b] of br) {
      if (b < idx0 || a > idx1) continue
      const pa = Math.round(u.valToPos(xs[a], 'x', true))
      const pb = Math.round(u.valToPos(xs[b], 'x', true))
      if (pb > pa) out.push([pa + 1, pb - 1])
    }
    out.sort((p, q) => p[0] - q[0])
    // merge overlaps, uPlot expects ordered, separate gaps
    const merged = []
    for (const g of out) {
      const last = merged[merged.length - 1]
      if (last && g[0] <= last[1]) last[1] = Math.max(last[1], g[1])
      else merged.push([...g])
    }
    return merged
  }

  /** Index pairs of consecutive values (nulls skipped) that differ by more than half a turn. */
  function seamBreaks(ys, turn) {
    const br = []
    let prev = -1
    for (let i = 0; i < ys.length; i++) {
      if (ys[i] === null || ys[i] === undefined) continue
      if (prev >= 0 && Math.abs(ys[i] - ys[prev]) > turn / 2) br.push([prev, i])
      prev = i
    }
    return br
  }

  function empty() {
    return [[], [], [], [], [], []]
  }

  /**
   * @param m {{samples:{t:number,v:number,source?:string}[], verdicts:object[], limits:object,
   *   hollow:boolean, unitLabel:string, fmt:(v:number)=>string, fmtDelta:(v:number)=>string,
   *   medians?: (number|null)[], dev?: number, server?: (boolean|undefined)[], ghost?: {name:string,v:number}[],
   *   xRange?: [number, number], turn?: number, held?: (number|null)[]}} m   xRange in ms fixes the x axis to the selected time range;
   *   turn (360 for degrees) marks an angle: lines are not drawn across the seam
   *   values already converted to the display unit
   */
  function set(m) {
    const n = m.samples.length
    const x = new Float64Array(n)
    const acc = new Array(n)
    const med = new Array(n)
    const up = new Array(n)
    const lo = new Array(n)
    const marks = []
    // the held value, from the last accepted value on, so the dashed line starts where the solid one stops
    const held = new Array(n).fill(null)
    for (let i = 0; i < n; i++) {
      const h = m.held?.[i]
      if (h === null || h === undefined) continue
      held[i] = h
      if (i > 0 && m.verdicts[i - 1].accept) held[i - 1] = m.samples[i - 1].v
    }
    for (let i = 0; i < n; i++) {
      const s = m.samples[i]
      const vd = m.verdicts[i]
      x[i] = s.t / 1000
      acc[i] = vd.accept ? s.v : null
      const md = m.medians?.[i]
      med[i] = md ?? null
      // a check range may have its own deviation: prefer the one used for this value
      const dv = vd.maxMedianDev ?? m.dev
      up[i] = md !== null && md !== undefined && dv !== undefined ? md + dv : null
      lo[i] = md !== null && md !== undefined && dv !== undefined ? md - dv : null
      if (!vd.accept || vd.confirmed || (m.server && m.server[i] !== undefined && m.server[i] !== vd.accept)) marks.push(i)
    }
    const breaks = m.turn ? [null, seamBreaks(acc, m.turn), seamBreaks(med, m.turn), seamBreaks(up, m.turn), seamBreaks(lo, m.turn), seamBreaks(held, m.turn)] : null
    const lone = []
    for (let i = 0; i < n; i++) if (acc[i] !== null && (i === 0 || acc[i - 1] === null) && (i === n - 1 || acc[i + 1] === null)) lone.push(i)
    model = { ...m, marks, breaks, lone, data: [x, acc, med, up, lo, held] }
    if (!plot) build()
    else plot.setData(model.data)
    if (n === 0 && plot) plot.redraw()
  }

  function redraw() {
    if (plot && model) plot.setData(model.data, false) || plot.redraw()
  }

  const ro = new ResizeObserver(() => {
    if (!plot) return
    const w = el.clientWidth
    if (w && Math.abs(w - plot.width) > 4) plot.setSize({ width: w, height: Math.max(220, Math.min(380, Math.round(w * 0.45))) })
  })
  ro.observe(el)
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', build)

  build()

  return {
    set,
    /** rebuild with the current theme colours (after the theme button) */
    retheme: build,
    /** off: rejected values are ticks along the bottom edge instead of markers */
    setMarks(on) {
      showMarks = on
      plot?.redraw()
    },
    setFit(on) {
      fit = on
      if (plot && model) {
        plot.setData(model.data)
      }
    },
    resetZoom() {
      if (plot && model) plot.setData(model.data)
    },
    clear(xRange) {
      model = xRange ? { samples: [], verdicts: [], marks: [], limits: {}, data: empty(), xRange, fmt: String, fmtDelta: String, unitLabel: '' } : null
      plot?.setData(empty())
      tip.hidden = true
    },
    redraw
  }
}
