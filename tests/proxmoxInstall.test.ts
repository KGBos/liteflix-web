import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { expect, it } from 'vitest'

const script = readFileSync('scripts/proxmox-install.sh', 'utf8')
const validation = script.slice(script.indexOf('[[ "$PORT"'), script.indexOf('# Catch a typo'))
const config = script.slice(script.indexOf('# The systemd service reads'), script.indexOf('info "building'))

function install(fin: string, seerr: string) {
  const root = mkdtempSync(join(tmpdir(), 'liteflix-install-'))
  try {
    const result = spawnSync('bash', ['-eu'], {
      cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, JELLYFIN_URL: fin, JELLYSEERR_URL: seerr },
      input: `
        CTID=100 PORT=4173
        die() { exit 9; }
        pct() { shift 3; "$@"; }
        run() { bash -c "$1"; }
        ${validation}
        ${config.replaceAll('/opt/liteflix/', './')}
      `,
    })
    if (result.status !== 0) return result.status
    return {
      fin: parseEnv(readFileSync(join(root, '.env'), 'utf8')).JELLYFIN_TARGET,
      seerr: seerr && JSON.parse(readFileSync(join(root, 'liteflix.runtime.json'), 'utf8')).jellyseerrTarget,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('passes addresses as literal arguments and writes valid JSON', () => {
  const fin = "https://media.test/O'Brien"
  const seerr = 'https://requests.test/a"b'
  expect(install(fin, seerr)).toEqual({ fin, seerr })
  expect(install(fin, '')).toEqual({ fin, seerr: '' })
})

it.each(['\n', '\r'])('rejects line breaks in either address (%j)', separator => {
  const good = 'https://media.test'
  const bad = good + separator + 'second'
  expect(install(bad, good)).toBe(9)
  expect(install(good, bad)).toBe(9)
})
