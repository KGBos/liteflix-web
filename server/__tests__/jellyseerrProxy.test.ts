import { afterAll, beforeAll, expect, it } from 'vitest'
import http from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let dir: string
let base: string
let seerr: http.Server
let proxy: http.Server
let abandoned = false

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

beforeAll(async () => {
  seerr = http.createServer((req, res) => {
    if (req.url === '/silent') return
    if (req.url === '/abandoned') {
      res.on('close', () => { abandoned = true })
      res.write('[')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (req.url === '/ok') return res.end('{"ok":true}')
    res.write('{"results":[')
    if (req.url === '/dies') setTimeout(() => res.destroy(), 50)
    // Anything else, /stalls included, never finishes.
  })
  dir = mkdtempSync(path.join(os.tmpdir(), 'liteflix-seerr-test-'))
  process.env.LITEFLIX_CONFIG = path.join(dir, 'config.json')
  writeFileSync(process.env.LITEFLIX_CONFIG, JSON.stringify({ jellyseerrTarget: await listen(seerr) }))
  const { proxyJellyseerr } = await import('../runtime.mjs')
  proxy = http.createServer((req, res) => void proxyJellyseerr(req, res, 500))
  base = await listen(proxy)
})

afterAll(() => {
  for (const server of [proxy, seerr]) {
    server.closeAllConnections()
    server.close()
  }
  rmSync(dir, { recursive: true, force: true })
})

it('relays a whole answer', async () => {
  const res = await fetch(base + '/jellyseerr/ok')
  expect(await res.json()).toEqual({ ok: true })
})

it('answers 502 when Jellyseerr never does', async () => {
  const res = await fetch(base + '/jellyseerr/silent')
  expect(res.status).toBe(502)
})

it.each(['dies', 'stalls'])('fails instead of hanging when an answer %s partway', async (how) => {
  const res = await fetch(base + '/jellyseerr/' + how)
  expect(res.status).toBe(200)
  await expect(res.text()).rejects.toThrow()
  // The server has to survive it, too.
  expect((await fetch(base + '/jellyseerr/ok')).status).toBe(200)
})

it('drops the request to Jellyseerr when the viewer leaves', async () => {
  const res = await fetch(base + '/jellyseerr/abandoned')
  await res.body!.cancel()
  // Sooner than the timeout would do it.
  await expect.poll(() => abandoned, { timeout: 300, interval: 20 }).toBe(true)
})
