import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

// Run the real selectors against local tags, without provisioning or restarting anything.
const installer = readFileSync('scripts/proxmox-install.sh', 'utf8')
const updater = readFileSync('scripts/update.sh', 'utf8')
const install = installer.slice(installer.indexOf('# Inspect tags'), installer.indexOf('step "Summary"'))
const update = updater.slice(updater.indexOf('git fetch --quiet'), updater.indexOf('healthy()'))

it.each(['install', 'update'])('%s checks the release tree before making changes', mode => {
  const root = mkdtempSync(join(tmpdir(), 'liteflix-tags-'))
  const repo = join(root, 'source')
  const checkout = join(root, 'client')
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  const select = (ref = '') => spawnSync('bash', ['-eu', '-o', 'pipefail'], {
    cwd: checkout, encoding: 'utf8',
    env: { PATH: process.env.PATH, REPO: repo, REF: ref },
    input: `
      die() { echo "$*" >&2; exit 1; }
      ${mode === 'install' ? install : update}
      echo "$REF ${mode === 'install' ? '$TARGET' : '$target'}"
    `,
  })
  try {
    mkdirSync(join(repo, 'server'), { recursive: true })
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Release fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    const commit = (tag: string) => {
      git('add', '.')
      git('-c', 'commit.gpgsign=false', 'commit', '-qm', tag)
      git('tag', tag)
    }
    writeFileSync(join(repo, 'apollo.service'), 'legacy')
    writeFileSync(join(repo, 'server/index.mjs'), 'legacy')
    commit('v1.19.4')
    writeFileSync(join(repo, 'liteflix.service'), 'liteflix')
    commit('v1.18.0')
    execFileSync('git', ['clone', '-q', repo, checkout])
    const missing = select()
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain(mode === 'install' ? 'REF=main' : '--edge')
    expect(select('v1.19.4').status).toBe(1)

    writeFileSync(join(repo, 'server/index.mjs'), "if (url.startsWith('/jf/')) proxyJellyfin()")
    rmSync(join(repo, 'liteflix.service'))
    commit('v1.17.0')
    writeFileSync(join(repo, 'liteflix.service'), 'liteflix')
    commit('v1.9.0')
    git('tag', 'v2.0.0-rc.1')
    git('tag', '-a', 'v1.10.0', '-m', 'compatible')
    const chosen = select()
    expect(chosen.status, chosen.stderr).toBe(0)
    const sha = mode === 'install' ? git('rev-parse', 'HEAD') : git('rev-parse', '--short', 'HEAD')
    expect(chosen.stdout.trim()).toBe('v1.10.0 ' + sha)
    expect(select('v1.9.0').stdout.trim()).toBe('v1.9.0 ' + sha)
    expect(select(mode === 'install' ? 'main' : 'origin/main').status).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
