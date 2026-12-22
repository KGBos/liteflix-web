#!/usr/bin/env node
/**
 * Serves the built Liteflix/Liteflix app, proxies /jf/* to the internal Jellyfin
 * server with login rate limiting and hardening headers, and forwards
 * /jellyseerr to the configured Seerr instance.
 */
import http from 'node:http'
import https from 'node:https'
import { createReadStream, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { getTrustedJellyfinServer, handleConfigRequest, proxyJellyseerr, readConfig } from './runtime.mjs'
import { wantsSpaFallback, contentTypeFor, pickVariant } from './static.mjs'

const PORT = Number(process.env.PORT ?? 4173)
const DIST = process.env.LITEFLIX_DIST ?? path.resolve(process.cwd(), 'dist')
const LOGIN_LIMIT_MAX = 10
const LOGIN_LIMIT_WINDOW_MS = 5 * 60 * 1000
const loginAttempts = new Map()
setInterval(() => {
  const cutoff = Date.now() - LOGIN_LIMIT_WINDOW_MS
  for (const [ip, list] of loginAttempts) {
    const kept = list.filter((ts) => ts > cutoff)
    if (kept.length === 0) loginAttempts.delete(ip)
    else loginAttempts.set(ip, kept)
  }
}, LOGIN_LIMIT_WINDOW_MS).unref()

function setStealthHeaders(res) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim()
  }
  return req.socket?.remoteAddress ?? 'unknown'
}

function allowLoginAttempt(ip) {
  const now = Date.now()
  const cutoff = now - LOGIN_LIMIT_WINDOW_MS
  const list = (loginAttempts.get(ip) ?? []).filter((ts) => ts > cutoff)
  if (list.length >= LOGIN_LIMIT_MAX) {
    loginAttempts.set(ip, list)
    return false
  }
  list.push(now)
  loginAttempts.set(ip, list)
  return true
}

/**
 * The route Jellyfin will match for a proxied URL, or null if it is malformed.
 *
 * Jellyfin ignores case, percent-encoding, dot segments, a trailing slash and
 * its legacy /emby and /mediabrowser prefixes. Comparing the raw URL would let
 * any of those spellings past the checks below.
 */
function jellyfinRoute(stripped) {
  try {
    const { pathname } = new URL('http://jellyfin' + (stripped.startsWith('/') ? '' : '/') + stripped)
    const route = path.posix.normalize(decodeURIComponent(pathname).replace(/\\/g, '/').replace(/\/+/g, '/'))
    return route.toLowerCase().replace(/^(?:\/(?:emby|mediabrowser)(?=\/))+/, '').replace(/\/+$/, '') || '/'
  } catch {
    return null
  }
}

const isUnder = (route, prefix) => route === prefix || route.startsWith(prefix + '/')

async function proxyJellyfin(req, res) {
  const url = req.url ?? '/'
  if (url !== '/jf' && !url.startsWith('/jf/') && !url.startsWith('/jf?')) {
    return false
  }
  const stripped = url.replace(/^\/jf/, '') || '/'
  const route = jellyfinRoute(stripped)
  if (route === null) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ message: 'Malformed address' }))
    return true
  }

  // Jellyfin serves these to anyone who can reach it. None are for the public.
  if (['/users/public', '/metrics', '/api-docs'].some((prefix) => isUnder(route, prefix))) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ message: 'Not found' }))
    return true
  }

  // Rate-limit authentication attempts per client IP.
  if (req.method === 'POST' && /^\/users\/(?:authenticatebyname|[^/]+\/authenticate)$/.test(route)) {
    const ip = getClientIp(req)
    if (!allowLoginAttempt(ip)) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': '300',
      })
      res.end(JSON.stringify({ message: 'Too many attempts. Please wait and try again.' }))
      return true
    }
  }

  const base = getTrustedJellyfinServer(await readConfig())
  if (res.destroyed) return true
  if (!base) {
    res.writeHead(503)
    res.end('Jellyfin is not configured')
    return true
  }
  const target = new URL(base + stripped)
  const lib = target.protocol === 'https:' ? https : http

  const headers = { ...req.headers }
  headers.host = target.host
  delete headers['accept-encoding']

  const upstream = lib.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
    },
    (upRes) => {
      const outHeaders = { ...upRes.headers }
      delete outHeaders.server
      outHeaders['x-robots-tag'] = 'noindex, nofollow, noarchive'
      outHeaders['x-frame-options'] = 'DENY'
      outHeaders['referrer-policy'] = 'no-referrer'
      res.writeHead(upRes.statusCode ?? 502, outHeaders)
      upRes.on('error', () => res.destroy())
      res.once('close', () => { if (!upRes.complete) upRes.destroy() })
      upRes.pipe(res)
    },
  )

  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ message: 'Upstream unavailable' }))
    } else {
      res.destroy()
    }
  })

  res.once('close', () => { if (!res.writableFinished) upstream.destroy() })
  req.pipe(upstream)
  return true
}

const server = http.createServer(async (req, res) => {
  try {
    setStealthHeaders(res)
    if (await proxyJellyfin(req, res)) return
    if (await handleConfigRequest(req, res)) return
    if (await proxyJellyseerr(req, res)) return
    serveStatic(req, res)
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: err?.message ?? 'Server error' }))
  }
})

function serveStatic(req, res) {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0])
  const candidate = path.resolve(DIST, `.${urlPath}`)
  const safe = candidate.startsWith(DIST) ? candidate : DIST

  const hit = existsSync(safe) && statSync(safe).isFile()
  if (!hit && !wantsSpaFallback(urlPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
    res.end('Not found')
    return
  }

  const file = hit ? safe : path.join(DIST, 'index.html')

  if (!existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
    res.end('Run `npm run build` first.')
    return
  }

  const variant = pickVariant(file, req.headers['accept-encoding'], (p) => existsSync(p))

  const headers = {
    'Content-Type': contentTypeFor(file),
    'Cache-Control': file.endsWith('index.html')
      ? 'no-cache'
      : 'public, max-age=31536000, immutable',
    Vary: 'Accept-Encoding',
    'Content-Length': statSync(variant.path).size,
  }
  if (variant.encoding) headers['Content-Encoding'] = variant.encoding

  res.writeHead(200, headers)
  createReadStream(variant.path).pipe(res)
}

// Only the Jellyfin socket can upgrade. Preserve any frames received with the handshake.
server.on('upgrade', async (req, socket, head) => {
  if (req.url.split('?')[0] !== '/jf/socket' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    return socket.destroy()
  }
  socket.on('error', () => socket.destroy())
  try {
    const base = getTrustedJellyfinServer(await readConfig())
    if (!base || socket.destroyed) return socket.destroy()
    const target = new URL(base + req.url.slice(3))
    const client = target.protocol === 'https:' ? https : http
    const upstream = client.request(target, { headers: { ...req.headers, host: target.host } })
    socket.once('close', () => upstream.destroy())
    upstream.on('error', () => socket.destroy())
    upstream.on('response', (response) => {
      response.destroy()
      socket.destroy()
    })
    upstream.on('upgrade', (response, peer, first) => {
      if (socket.destroyed) return peer.destroy()
      peer.on('error', () => socket.destroy())
      peer.once('close', () => socket.destroy())
      socket.once('close', () => peer.destroy())
      socket.write('HTTP/1.1 101 Switching Protocols\r\n')
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        socket.write(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\r\n')
      }
      socket.write('\r\n')
      if (first.length) socket.write(first)
      if (head.length) peer.write(head)
      socket.pipe(peer).pipe(socket)
    })
    upstream.end()
  } catch {
    socket.destroy()
  }
})

server.listen(PORT, () => {
  void readConfig().then((c) =>
    console.log(
      `Liteflix/Liteflix on http://localhost:${server.address().port}\n` +
        `  serving    ${DIST}\n` +
        `  Jellyfin   -> ${getTrustedJellyfinServer(c) || '(not configured)'}\n` +
        `  Jellyseerr -> ${c.jellyseerrTarget || '(not configured)'}`,
    ),
  ).catch(() => {})
})
