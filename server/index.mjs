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
import { handleConfigRequest, proxyJellyseerr, readConfig } from './runtime.mjs'
import { wantsSpaFallback, contentTypeFor, pickVariant } from './static.mjs'

const PORT = Number(process.env.PORT ?? 4173)
const DIST = process.env.LITEFLIX_DIST ?? path.resolve(process.cwd(), 'dist')
const JELLYFIN_TARGET = (process.env.JELLYFIN_TARGET?.trim() || 'http://DUMB:8096').replace(/\/+$/, '')

// Sliding-window per-IP rate limit for login attempts.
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

function proxyJellyfin(req, res) {
  const url = req.url ?? '/'
  if (url !== '/jf' && !url.startsWith('/jf/') && !url.startsWith('/jf?')) {
    return false
  }
  const stripped = url.replace(/^\/jf/, '') || '/'
  const pathname = stripped.split('?')[0].toLowerCase()

  // Block public user enumeration endpoint.
  if (pathname === '/users/public' || pathname.startsWith('/users/public/')) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ message: 'Not found' }))
    return true
  }

  // Rate-limit authentication attempts per client IP.
  if (req.method === 'POST' && pathname === '/users/authenticatebyname') {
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

  const target = new URL(stripped, JELLYFIN_TARGET)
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

  req.pipe(upstream)
  return true
}

const server = http.createServer(async (req, res) => {
  try {
    setStealthHeaders(res)
    if (proxyJellyfin(req, res)) return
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

server.listen(PORT, () => {
  void readConfig().then((c) =>
    console.log(
      `Liteflix/Liteflix on http://localhost:${PORT}\n` +
        `  serving    ${DIST}\n` +
        `  Jellyfin   -> ${JELLYFIN_TARGET}\n` +
        `  Jellyseerr -> ${c.jellyseerrTarget || '(not configured)'}`,
    ),
  )
})
