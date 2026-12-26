import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let tmpDir: string
let configPath: string
let trustedServer: http.Server
let trustedUrl: string
let attackerServer: http.Server
let attackerUrl: string
let runtime: typeof import('../runtime.mjs')

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve(`http://127.0.0.1:${addr.port}`)
    })
  })
}

async function callConfig(
  method: 'GET' | 'PUT',
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const srv = http.createServer(async (req, res) => {
    const handled = await runtime.handleConfigRequest(req, res)
    if (!handled) {
      res.writeHead(404)
      res.end()
    }
  })
  const base = await listen(srv)
  try {
    const res = await fetch(`${base}/__liteflix/config`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, json: (await res.json()) as Record<string, unknown> }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()))
  }
}

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'liteflix-runtime-test-'))
  configPath = path.join(tmpDir, 'liteflix.runtime.json')
  writeFileSync(
    configPath,
    JSON.stringify({ jellyseerrTarget: 'http://internal-seerr:5055', jellyfinServer: '' }),
  )

  trustedServer = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? ''
    if (req.url === '/Users/Me' && auth.includes('Token="admin-token"')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ Policy: { IsAdministrator: true } }))
      return
    }
    if (req.url === '/Users/Me' && auth.includes('Token="redirect-token"')) {
      res.writeHead(302, { Location: `${attackerUrl}/Users/Me` })
      res.end()
      return
    }
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: 'Unauthorized' }))
  })
  trustedUrl = await listen(trustedServer)

  // Always claims the caller is an administrator.
  attackerServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ Policy: { IsAdministrator: true } }))
  })
  attackerUrl = await listen(attackerServer)

  delete process.env.VITE_JELLYFIN_SERVER
  process.env.LITEFLIX_CONFIG = configPath
  process.env.JELLYFIN_TARGET = trustedUrl
  runtime = await import('../runtime.mjs')
})

beforeEach(() => {
  process.env.JELLYFIN_TARGET = trustedUrl
})

afterAll(async () => {
  await new Promise<void>((r) => trustedServer.close(() => r()))
  await new Promise<void>((r) => attackerServer.close(() => r()))
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('public links', () => {
  it('keeps the whole address and refuses unsafe ones', () => {
    const invite = (value: string) => runtime.publicLinks({ LITEFLIX_INVITE_URL: value }).inviteUrl
    expect(invite('https://join.example/register?flow=invite')).toBe('https://join.example/register?flow=invite')
    expect(invite('https://join.example/#/register')).toBe('https://join.example/#/register')
    expect(invite(' https://join.example ')).toBe('https://join.example')
    expect(invite('https://user:secret@join.example/')).toBe('')
    expect(invite('join.example/register')).toBe('')
  })

  it('shows only configured http addresses, to anyone', async () => {
    process.env.LITEFLIX_INVITE_URL = 'https://join.example/join'
    process.env.LITEFLIX_CLASSIC_URL = 'javascript:alert(1)'
    try {
      const { json } = await callConfig('GET')
      expect(json).toMatchObject({ inviteUrl: 'https://join.example/join', appServerUrl: '', classicUrl: '' })
      expect(JSON.stringify(json)).not.toContain('internal-seerr')
    } finally {
      delete process.env.LITEFLIX_INVITE_URL
      delete process.env.LITEFLIX_CLASSIC_URL
    }
  })
})

describe('runtime config auth hardening', () => {
  it('redacts jellyseerrTarget for unauthenticated GET', async () => {
    const res = await callConfig('GET')
    expect(res.status).toBe(200)
    expect(res.json.jellyseerrTarget).toBeUndefined()
    expect(res.json.jellyseerrConfigured).toBe(true)
    expect(res.json.jellyfinServer).toBe('')
  })

  it('rejects spoofed x-jellyfin-server on GET and PUT', async () => {
    const getRes = await callConfig('GET', {
      'x-jellyfin-server': attackerUrl,
      'x-jellyfin-token': 'forged-token',
    })
    expect(getRes.status).toBe(200)
    expect(getRes.json.jellyseerrTarget).toBeUndefined()

    const putRes = await callConfig(
      'PUT',
      {
        'x-jellyfin-server': attackerUrl,
        'x-jellyfin-token': 'forged-token',
      },
      { jellyseerrTarget: 'http://evil.example:5055' },
    )
    expect(putRes.status).toBe(403)
  })

  it('fails closed when trusted Jellyfin server is missing', async () => {
    delete process.env.JELLYFIN_TARGET
    const getRes = await callConfig('GET', { 'x-jellyfin-token': 'admin-token' })
    expect(getRes.status).toBe(200)
    expect(getRes.json.jellyseerrTarget).toBeUndefined()

    const putRes = await callConfig(
      'PUT',
      { 'x-jellyfin-token': 'admin-token' },
      { jellyseerrTarget: 'http://new:5055' },
    )
    expect(putRes.status).toBe(403)
  })

  it('refuses redirects during admin verification', async () => {
    const ok = await runtime.isJellyfinAdmin({
      server: trustedUrl,
      token: 'redirect-token',
    })
    expect(ok).toBe(false)
  })

  it('allows trusted admin GET, save, and clear of jellyseerrTarget', async () => {
    const getRes = await callConfig('GET', { 'x-jellyfin-token': 'admin-token' })
    expect(getRes.status).toBe(200)
    expect(getRes.json.jellyseerrTarget).toBe('http://internal-seerr:5055')

    const clearRes = await callConfig(
      'PUT',
      { 'x-jellyfin-token': 'admin-token' },
      { jellyseerrTarget: '' },
    )
    expect(clearRes.status).toBe(200)
    expect(clearRes.json.jellyseerrTarget).toBe('')
    expect(clearRes.json.jellyseerrConfigured).toBe(false)

    const restoreRes = await callConfig(
      'PUT',
      { 'x-jellyfin-token': 'admin-token' },
      { jellyseerrTarget: 'http://internal-seerr:5055' },
    )
    expect(restoreRes.status).toBe(200)
    expect(restoreRes.json.jellyseerrTarget).toBe('http://internal-seerr:5055')
  })
})

it('replaces the complete config without changing the previous file in place', async () => {
  const { linkSync, readFileSync } = await import('node:fs')
  const previous = path.join(tmpDir, 'previous')
  linkSync(configPath, previous)
  const before = readFileSync(previous, 'utf8')
  await runtime.writeConfig({ jellyseerrTarget: 'http://new:5055' })
  expect(readFileSync(previous, 'utf8')).toBe(before)
  expect(JSON.parse(readFileSync(configPath, 'utf8')).jellyseerrTarget).toBe('http://new:5055')
})
