/**
 * Runtime configuration shared by the dev server and the production server.
 *
 * The Jellyseerr address has to live somewhere the proxy can read at request
 * time, because the browser can never call Jellyseerr directly (no CORS). A
 * file next to the app is that somewhere — editable from the dashboard, but
 * only by someone who proves they are a Jellyfin administrator.
 */
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'

// Overridable so a container can keep it on a mounted volume rather than
// inside the image.
const CONFIG_PATH =
  process.env.LITEFLIX_CONFIG ?? path.resolve(process.cwd(), 'liteflix.runtime.json')

const DEFAULTS = {
  jellyseerrTarget: process.env.VITE_JELLYSEERR_TARGET ?? '',
  jellyfinServer: process.env.VITE_JELLYFIN_SERVER ?? '',
}

let cache = null
let cachedAt = 0

export async function readConfig() {
  // Re-read at most every second: the proxy consults this on every request.
  if (cache && Date.now() - cachedAt < 1000) return cache
  let parsed = {}
  try {
    parsed = JSON.parse(await readFile(CONFIG_PATH, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Cannot read Liteflix runtime configuration:', err.code ?? 'invalid JSON')
      throw new Error('Cannot read Liteflix runtime configuration')
    }
  }
  cache = { ...DEFAULTS, ...parsed }
  cachedAt = Date.now()
  return cache
}

export async function writeConfig(next) {
  const merged = { ...(await readConfig()), ...next }
  const temp = CONFIG_PATH + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(merged, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temp, CONFIG_PATH)
  } finally {
    await rm(temp, { force: true })
  }
  cache = merged
  cachedAt = Date.now()
  return merged
}

/** Rejects anything that isn't a plain http(s) origin. */
export function normalizeTarget(value, keepPath = false) {
  if (typeof value !== 'string' || !value.trim()) return null
  let candidate = value.trim()
  // Only bare host:port gets a scheme prepended. Prefixing something that
  // already declares one turns file:///etc/passwd into http://file — a bad
  // scheme laundered into a valid-looking target.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (!/^https?:\/\//i.test(candidate)) return null
  } else {
    candidate = `http://${candidate}`
  }
  let url
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url.origin + (keepPath ? url.pathname.replace(/\/+$/, '') : '')
}

/**
 * Returns the deployment's trusted Jellyfin origin used to authorize admin
 * requests. Never derived from caller-supplied request headers.
 */
export function getTrustedJellyfinServer(config) {
  const address = process.env.JELLYFIN_TARGET?.trim() ||
    process.env.VITE_JELLYFIN_SERVER?.trim() || config?.jellyfinServer
  return normalizeTarget(address, true)
}

/**
 * Confirms the caller is a Jellyfin administrator by asking the deployment's
 * trusted Jellyfin server. Redirects are disallowed so auth checks cannot be
 * bounced off-host.
 */
export async function isJellyfinAdmin({ server, token }) {
  const origin = normalizeTarget(server, true)
  if (!origin || !token) return false
  try {
    const res = await fetch(`${origin}/Users/Me`, {
      headers: { Authorization: `MediaBrowser Token="${token}"` },
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return false
    const user = await res.json()
    return Boolean(user?.Policy?.IsAdministrator)
  } catch {
    return false
  }
}

/** A link to show people, kept whole. Only http(s), and never with a login in it. */
function publicUrl(value) {
  try {
    const url = new URL(value?.trim())
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return ''
    return url.pathname === '/' && !url.search && !url.hash ? url.origin : url.href
  } catch {
    return ''
  }
}

/**
 * Addresses the sign-in page and Settings may show to anyone. Each is optional
 * and hides its part of the page when unset.
 */
export function publicLinks(env = process.env) {
  return {
    inviteUrl: publicUrl(env.LITEFLIX_INVITE_URL),
    appServerUrl: publicUrl(env.LITEFLIX_APP_SERVER_URL),
    classicUrl: publicUrl(env.LITEFLIX_CLASSIC_URL),
  }
}

/** Handles GET/PUT of the runtime config. Returns true if it took the request. */
export async function handleConfigRequest(req, res) {
  if (!req.url?.startsWith('/__liteflix/config')) return false

  const config = await readConfig()
  const trustedServer = getTrustedJellyfinServer(config)

  if (req.method === 'GET') {
    const admin = trustedServer
      ? await isJellyfinAdmin({
          server: trustedServer,
          token: req.headers['x-jellyfin-token'],
        })
      : false
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    if (admin) {
      res.end(
        JSON.stringify({
          ...config,
          ...publicLinks(),
          jellyseerrConfigured: Boolean(config.jellyseerrTarget),
        }),
      )
    } else {
      // Do not leak internal backend URLs (e.g. http://DUMB:5055) unauthenticated.
      res.end(
        JSON.stringify({
          jellyseerrConfigured: Boolean(config.jellyseerrTarget),
          jellyfinServer: '',
          ...publicLinks(),
        }),
      )
    }
    return true
  }

  if (req.method === 'PUT') {
    const body = await readBody(req)
    let payload
    try {
      payload = JSON.parse(body || '{}')
    } catch {
      return send(res, 400, { message: 'Invalid JSON.' })
    }

    if (!trustedServer) {
      return send(res, 403, { message: 'Trusted Jellyfin server is not configured.' })
    }

    const admin = await isJellyfinAdmin({
      server: trustedServer,
      token: req.headers['x-jellyfin-token'],
    })
    if (!admin) {
      return send(res, 403, { message: 'Only a Jellyfin administrator can change this.' })
    }

    const target = normalizeTarget(payload.jellyseerrTarget)
    if (payload.jellyseerrTarget && !target) {
      return send(res, 400, { message: 'That does not look like a valid address.' })
    }

    const saved = await writeConfig({ jellyseerrTarget: target ?? '' })
    return send(res, 200, {
      ...saved,
      jellyseerrConfigured: Boolean(saved.jellyseerrTarget),
    })
  }

  return send(res, 405, { message: 'Method not allowed.' })
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
  return true
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      // Guard against an unbounded body on an unauthenticated endpoint.
      if (data.length > 10_000) req.destroy()
    })
    req.on('end', () => resolve(data))
    req.on('error', () => resolve(''))
  })
}

/** How long Jellyseerr may go silent before the browser is told it failed. */
const SEERR_TIMEOUT_MS = 30_000

/**
 * Forwards /jellyseerr/* to the configured address. Shared by the dev server
 * and the production one so there is a single implementation to reason about.
 * Returns true if it handled the request.
 */
export async function proxyJellyseerr(req, res, timeoutMs = SEERR_TIMEOUT_MS) {
  if (!req.url?.startsWith('/jellyseerr')) return false

  const { jellyseerrTarget } = await readConfig()
  if (!jellyseerrTarget) {
    res.writeHead(503, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: 'No Jellyseerr address is configured.' }))
    return true
  }

  const target = new URL(jellyseerrTarget)
  const client = target.protocol === 'https:' ? https : http

  // Host has to be the upstream's or Jellyseerr builds wrong absolute URLs.
  const headers = { ...req.headers, host: target.host }
  delete headers['accept-encoding']

  const upstream = client.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url.replace(/^\/jellyseerr/, '') || '/',
      headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      // Headers are already gone, so cutting the connection is the only way
      // left to say the rest is not coming. pipe() alone would wait for ever.
      upstreamRes.on('error', () => res.destroy())
      upstreamRes.pipe(res)
    },
  )

  upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('it took too long to answer')))
  upstream.on('error', (err) => {
    if (res.headersSent) return res.destroy()
    res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: `Could not reach Jellyseerr: ${err.message}` }))
  })

  res.once('close', () => { if (!res.writableFinished) upstream.destroy() })
  req.pipe(upstream)
  return true
}
