// signalk-spike-filter: drops fake spikes from any Signal K path before the
// server processes them. Rules live in <data dir>/rules.json and are edited
// in the Spike Filter webapp, not on the plugin configuration page, so saving
// that page can never wipe them.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { resolve } from './match.js'
import { normalizeRule, validateRules, type Rule } from './rules.js'
import { SourceTracker } from './sources.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

export const PLUGIN_ID = 'signalk-spike-filter'
export const EXPORT_FORMAT = 'signalk-spike-filter'

interface Stored {
  rules: Rule[]
  bypass: boolean
}

export default function plugin(app: any) {
  let engine: Engine | undefined
  const sources = new SourceTracker()
  let timer: NodeJS.Timeout | undefined
  let unregister: (() => void) | undefined

  const file = () => join(app.getDataDirPath(), 'rules.json')

  function load(): Stored {
    try {
      const raw = JSON.parse(readFileSync(file(), 'utf8'))
      return { rules: (Array.isArray(raw.rules) ? raw.rules : []).map(normalizeRule), bypass: Boolean(raw.bypass) }
    } catch (e: any) {
      // first start: an empty list; rules are added in the webapp
      if (e?.code !== 'ENOENT') app.error(`reading ${file()}: ${String(e)}; starting with no rules`)
      return { rules: [], bypass: false }
    }
  }

  function save(s: Stored) {
    mkdirSync(app.getDataDirPath(), { recursive: true })
    const tmp = file() + '.tmp'
    writeFileSync(tmp, JSON.stringify({ rules: s.rules, bypass: s.bypass }, null, 2))
    renameSync(tmp, file())
  }

  function current(): Stored {
    return { rules: engine?.getRules() ?? [], bypass: engine?.bypass ?? false }
  }

  function notify(path: string, value: unknown) {
    app.handleMessage(PLUGIN_ID, { updates: [{ values: [{ path, value }] }] })
  }

  function status() {
    if (!engine) return
    const rules = engine.getRules().filter((r) => r.state !== 'off')
    const filter = rules.filter((r) => r.state === 'filter').length
    let rejected = 0
    let would = 0
    for (const s of Object.values(engine.getStats())) {
      rejected += s.rejected
      would += s.wouldReject
    }
    const text = `${rules.length} rules (${filter} filtering, ${rules.length - filter} monitoring), ${rejected} rejected, ${would} would be rejected`
    if (engine.bypass) app.setPluginError(`BYPASSED: nothing is filtered. ${text}`)
    else app.setPluginStatus(text)
  }

  const p: any = {
    id: PLUGIN_ID,
    name: 'Spike Filter',
    description: 'Drops fake spikes from any path. Edit the rules in the Spike Filter webapp.',
    schema: () => ({
      type: 'object',
      title: 'Spike Filter',
      description:
        'Rules are edited in the Spike Filter webapp (Webapps menu) and stored separately, so this page has no settings.',
      properties: {}
    }),

    start() {
      const s = load()
      const e = (engine = new Engine(notify))
      e.setRules(s.rules)
      if (s.bypass) e.setBypass(true)
      // write back, so rules from an older version are stored in the current format
      try {
        save(current())
      } catch (err) {
        app.error(`saving rules: ${String(err)}`)
      }
      unregister = app.registerDeltaInputHandler((delta: any, next: (d: any) => void) => {
        sources.observe(delta, app.selfContext, Date.now())
        const out = e.process(delta, app.selfContext)
        if (out) next(out)
      })
      timer = setInterval(() => {
        e.tick()
        status()
      }, 5000)
      status()
    },

    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
      unregister?.()
      unregister = undefined
      try {
        engine?.shutdown()
      } catch (err) {
        app.error(`clearing notifications: ${String(err)}`)
      }
      engine = undefined
    },

    registerWithRouter(router: any) {
      // Reading is open to anyone Signal K lets read (also without a login when
      // the server allows read-only access); every change stays admin-only.
      // Signal K servers without router.access keep every route admin-only.
      const ro = typeof router.access === 'function' ? router.access('readonly') : router
      const need = (res: any): Engine | undefined => {
        if (!engine) res.status(503).json({ error: 'The plugin is not running.' })
        return engine
      }

      const applyRules = (res: any, raw: unknown[]) => {
        const e = need(res)
        if (!e) return
        const rules = raw.map(normalizeRule)
        const errors = validateRules(rules)
        if (errors.length) return res.status(400).json({ errors })
        e.setRules(rules)
        try {
          save(current())
        } catch (err) {
          return res.status(500).json({ errors: [`Saving failed: ${String(err)}`] })
        }
        status()
        res.json({ rules })
      }

      ro.get('/api/sources', (_req: any, res: any) => {
        res.json(sources.list(Date.now()))
      })

      ro.get('/api/rules', (_req: any, res: any) => {
        const e = need(res)
        if (e) res.json({ rules: e.getRules() })
      })

      router.put('/api/rules', (req: any, res: any) => {
        const raw = req.body?.rules
        if (!Array.isArray(raw)) return res.status(400).json({ errors: ['Body must be {"rules": [...]}.'] })
        applyRules(res, raw)
      })

      ro.get('/api/stats', (_req: any, res: any) => {
        const e = need(res)
        if (e) res.json({ bypass: e.bypass, stats: e.getStats(), alerts: e.activeAlerts() })
      })

      router.delete('/api/stats', (_req: any, res: any) => {
        const e = need(res)
        if (!e) return
        e.resetStats()
        res.json({ ok: true })
      })

      ro.get('/api/log', (_req: any, res: any) => {
        const e = need(res)
        if (e) res.json({ entries: e.log.all() })
      })

      router.delete('/api/log', (_req: any, res: any) => {
        const e = need(res)
        if (!e) return
        e.log.clear()
        res.json({ ok: true })
      })

      ro.get('/api/export', (_req: any, res: any) => {
        const e = need(res)
        if (!e) return
        const stamp = new Date().toISOString().slice(0, 10)
        res.setHeader('Content-Disposition', `attachment; filename="spike-filter-rules-${stamp}.json"`)
        res.json({ format: EXPORT_FORMAT, version: 1, exported: new Date().toISOString(), rules: e.getRules() })
      })

      router.post('/api/import', (req: any, res: any) => {
        const e = need(res)
        if (!e) return
        const body = req.body ?? {}
        if (!Array.isArray(body.rules)) return res.status(400).json({ errors: ['Not a spike filter export: no "rules" list.'] })
        const incoming: Rule[] = body.rules.map(normalizeRule)
        let rules: Rule[]
        if (body.replace) rules = incoming
        else {
          // merge: same id replaces, new ids are appended
          const byId = new Map(e.getRules().map((r) => [r.id, r]))
          for (const r of incoming) byId.set(r.id, r)
          rules = [...byId.values()]
        }
        applyRules(res, rules)
      })

      ro.get('/api/bypass', (_req: any, res: any) => {
        const e = need(res)
        if (e) res.json({ bypass: e.bypass })
      })

      router.put('/api/bypass', (req: any, res: any) => {
        const e = need(res)
        if (!e) return
        e.setBypass(Boolean(req.body?.bypass))
        try {
          save(current())
        } catch (err) {
          app.error(`saving bypass: ${String(err)}`)
        }
        status()
        res.json({ bypass: e.bypass })
      })

      ro.get('/api/resolve', (req: any, res: any) => {
        const e = need(res)
        if (!e) return
        const r = resolve(e.getRules(), String(req.query.path ?? ''), req.query.source ? String(req.query.source) : undefined)
        res.json({ winner: r.winner?.id ?? null, shadowed: r.shadowed.map((x) => x.id) })
      })

      ro.post('/api/watch', (req: any, res: any) => {
        const e = need(res)
        if (!e) return
        const path = String(req.body?.path ?? '').trim()
        if (!path) return res.status(400).json({ errors: ['path is required'] })
        res.json({ id: e.addWatch(path, String(req.body?.source ?? '').trim()), now: Date.now() })
      })

      ro.delete('/api/watch/:id', (req: any, res: any) => {
        const e = need(res)
        if (!e) return
        e.removeWatch(String(req.params.id))
        res.json({ ok: true })
      })

      ro.get('/api/trace', (req: any, res: any) => {
        const e = need(res)
        if (!e) return
        const samples = e.readWatch(String(req.query.id ?? ''), Number(req.query.since ?? 0) || 0)
        if (!samples) return res.status(404).json({ error: 'Unknown or expired watch.' })
        res.json({ now: Date.now(), samples })
      })
    }
  }
  return p
}
