import { describe, expect, it } from 'vitest'
import plugin from '../src/index.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

/** Records which routes are registered as read-only and which are left admin-only. */
function fakeRouter(withAccess: boolean) {
  const routes: string[] = []
  const add = (level: string) => Object.fromEntries(METHODS.map((m) => [m, (path: string) => routes.push(`${level} ${m.toUpperCase()} ${path}`)]))
  const router: any = add('admin')
  if (withAccess) router.access = (level: string) => add(level)
  return { router, routes }
}

const app = { getDataDirPath: () => '/nonexistent', error: () => {} }

describe('router', () => {
  it('opens reading to read-only users and keeps every change admin-only', () => {
    const { router, routes } = fakeRouter(true)
    plugin(app).registerWithRouter(router)
    expect(routes.filter((r) => r.startsWith('readonly')).sort()).toEqual(
      [
        'readonly DELETE /api/watch/:id',
        'readonly GET /api/bypass',
        'readonly GET /api/export',
        'readonly GET /api/log',
        'readonly GET /api/resolve',
        'readonly GET /api/rules',
        'readonly GET /api/sources',
        'readonly GET /api/stats',
        'readonly GET /api/trace',
        'readonly POST /api/watch'
      ].sort()
    )
    expect(routes.filter((r) => r.startsWith('admin')).sort()).toEqual(
      ['admin DELETE /api/log', 'admin DELETE /api/stats', 'admin POST /api/import', 'admin PUT /api/bypass', 'admin PUT /api/rules'].sort()
    )
  })

  it('keeps every route admin-only on servers without router.access', () => {
    const { router, routes } = fakeRouter(false)
    plugin(app).registerWithRouter(router)
    expect(routes.every((r) => r.startsWith('admin'))).toBe(true)
  })
})
