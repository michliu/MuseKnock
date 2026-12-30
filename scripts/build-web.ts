// Bundles the chat room page (spec 16.3) into web/dist, which wrangler serves as static assets under /app.
import { cp, mkdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

const out = 'web/dist/app'
await rm('web/dist', { recursive: true, force: true })
await mkdir(out, { recursive: true })
await cp('web/static', out, { recursive: true })
await build({
  entryPoints: ['web/src/app.ts'],
  outfile: out + '/app.js',
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
})
