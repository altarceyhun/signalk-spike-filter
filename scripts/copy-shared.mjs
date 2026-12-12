// Copies the browser-safe modules from dist/ into public/lib/ so the webapp
// runs exactly the same filter, matching and suggestion code as the server.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SHARED = ['units.js', 'filter.js', 'match.js', 'rules.js', 'suggest.js', 'templates.js', 'meta.js', 'timerange.js']

const out = join(root, 'public', 'lib')
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
for (const f of readdirSync(join(root, 'dist'))) {
  if (SHARED.includes(f)) copyFileSync(join(root, 'dist', f), join(out, f))
}
console.log(`copied ${SHARED.length} shared modules to public/lib`)
