import { expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Exercise the actual swap and EXIT trap without root, a checkout or systemd.
it.each(['move', 'restart', 'health', 'success', 'release', 'release-health'])('stages an update through %s', failure => {
  const root = mkdtempSync(join(tmpdir(), 'liteflix-update-'))
  try {
    mkdirSync(join(root, 'dist'))
    writeFileSync(join(root, 'dist/index.html'), 'old')
    writeFileSync(join(root, 'dist/.liteflix-build'), 'old-version')
    const script = readFileSync('scripts/update.sh', 'utf8')
    const run = spawnSync('bash', ['-eu', '-o', 'pipefail'], {
      cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', failure },
      input: `
        APP_DIR=$PWD SERVICE=fixture OWNER=fixture REF=v1 after=new-version BUILD=1 REPO=fixture
        if [[ $failure == release* ]]; then BUILD=0; fi
        systemctl() { [[ $1 != restart || $failure != restart ]]; }
        curl() {
          if [[ $2 == --retry ]]; then
            printf fixture > "$5"
          else
            [[ $failure != *health ]] && cat dist/index.html
          fi
        }
        sha256sum() { test -s "$3"; }
        tar() {
          test -s "$2" && mkdir "$4/dist" && printf new > "$4/dist/index.html"
        }
        sync_unit() { :; }
        chown() { :; }
        sleep() { :; }
        mv() {
          if [[ $failure == move && $1 == */next ]]; then return 1; fi
          command mv "$@"
        }
        ok() { :; }
        die() { exit 1; }
        ${script.slice(script.indexOf('healthy()'), script.indexOf('if [[ "$before"'))}
        ${script.slice(script.indexOf('stage=$(mktemp'), script.indexOf('build_here()'))}
        build_here() { [[ $BUILD == 1 ]] || exit 2; mkdir "$stage/next"; printf new > "$stage/next/index.html"; }
        ${script.slice(script.lastIndexOf('if [[ $BUILD -eq 1'))}
      `,
    })
    const success = failure === 'success' || failure === 'release'
    expect(run.status, run.stderr).toBe(success ? 0 : 1)
    expect(readFileSync(join(root, 'dist/index.html'), 'utf8')).toBe(success ? 'new' : 'old')
    expect(readFileSync(join(root, 'dist/.liteflix-build'), 'utf8').trim())
      .toBe(success ? 'new-version' : 'old-version')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
