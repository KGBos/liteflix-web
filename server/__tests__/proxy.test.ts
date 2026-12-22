import { afterAll, beforeAll, expect, it } from 'vitest'
import { createServer, request } from 'node:http'
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'

let closed = false
const jellyfin = createServer((req, res) => {
  if (req.url === '/media/stream') {
    res.on('close', () => { closed = true })
    res.write('playing')
    return
  }
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ path: req.url, Policy: { IsAdministrator: req.url === '/media/Users/Me' } }))
})
jellyfin.on('upgrade', (req, socket) => {
  const accept = createHash('sha1')
    .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64')
  socket.on('error', () => socket.destroy())
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  const data = Buffer.from(req.url!)
  socket.write(Buffer.concat([Buffer.from([129, data.length]), data]))
  socket.on('data', () => socket.end())
})
let child: ChildProcess
let base: string
beforeAll(async () => {
  jellyfin.listen(0, '127.0.0.1')
  await once(jellyfin, 'listening')
  const { port } = jellyfin.address() as { port: number }
  child = spawn(process.execPath, ['server/index.mjs'], {
    env: { ...process.env, PORT: '0', JELLYFIN_TARGET: '',
      VITE_JELLYFIN_SERVER: `http://127.0.0.1:${port}/media/`, LITEFLIX_CONFIG: `./missing-config-${port}.json` },
  })
  const [line] = await once(child.stdout!, 'data')
  base = 'http://127.0.0.1:' + /localhost:(\d+)/.exec(String(line))![1]
})
afterAll(() => {
  child?.kill()
  jellyfin.close()
})
it('uses the installer setting and preserves the base path for API and admin calls', async () => {
  const result = await fetch(base + '/jf/Items?Limit=1')
  expect(await result.json()).toMatchObject({ path: '/media/Items?Limit=1' })
  const config = await fetch(base + '/__liteflix/config', { headers: { 'x-jellyfin-token': 'fixture' } })
  expect(await config.json()).toHaveProperty('jellyseerrTarget')
})
it('relays the Jellyfin socket and its first message', async () => {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/jf/socket?deviceId=tv')
  try {
    const message = await new Promise((resolve, reject) => {
      ws.onmessage = event => resolve(event.data)
      ws.onerror = reject
    })
    expect(message).toBe('/media/socket?deviceId=tv')
  } finally {
    ws.close()
  }
})

it('releases the upstream stream when the viewer leaves', async () => {
  const stream = await fetch(base + '/jf/stream')
  await stream.body!.cancel()
  await expect.poll(() => closed).toBe(true)
})

// fetch() tidies a URL before sending it, so these go over a bare request.
function send(path: string, method = 'GET', ip = '192.0.2.1') {
  return new Promise<number>((resolve, reject) => {
    const { port } = new URL(base)
    request({ port, path, method, headers: { 'x-forwarded-for': ip } }, res => {
      res.resume()
      resolve(res.statusCode!)
    }).on('error', reject).end()
  })
}

it.each([
  '/jf/metrics', '/jf/metrics/', '/jf/Metrics?x=1', '/jf//metrics', '/jf/%6detrics', '/jf/x/../metrics',
  '/jf/x/%2e%2e/metrics', '/jf/emby/metrics', '/jf/api-docs/swagger/index.html',
  '/jf/Users/Public', '/jf/Users/Public/', '/jf/Users/Publi%63', '/jf/Users//Public', '/jf/mediabrowser/Users/Public',
])('keeps %s private', async path => {
  expect(await send(path)).toBe(404)
})

it('refuses a malformed address and still relays similar ones', async () => {
  expect(await send('/jf/%')).toBe(400)
  expect(await send('/jf/Users/Me')).toBe(200)
  expect(await send('/jf/metricsish')).toBe(200)
  expect(await send('/jf/Items/caf%C3%A9')).toBe(200)
})

it('counts every spelling of the sign-in address against one limit', async () => {
  const spellings = ['/Users/AuthenticateByName', '/Users/AuthenticateByName/', '//Users/AuthenticateByName',
    '/Users/AuthenticateByN%61me', '/emby/Users/AuthenticateByName']
  for (let i = 0; i < 10; i++) {
    expect(await send('/jf' + spellings[i % spellings.length], 'POST', '192.0.2.9')).toBe(200)
  }
  for (const spelling of spellings) expect(await send('/jf' + spelling, 'POST', '192.0.2.9')).toBe(429)
  expect(await send('/jf/Users/AuthenticateByName', 'POST', '192.0.2.10')).toBe(200)
})
