/**
 * `update`: what a launcher click concludes, in every state it can find.
 *
 * The point of the command is that a click never looks dead, so most cases are asserted from
 * the JSON contract and one case from the text a dialog would show.
 * @module dsh-upgrade/tests/update
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skipUnlessPosix, stopPort } from './helpers/platform.ts'

const repoRoot = join(import.meta.dirname, '..')
const cliPath = join(repoRoot, 'src', 'cli.ts')

/** Run the CLI. */
function run(args: readonly string[], cwd: string, env: Record<string, string> = {}): { status: number, stdout: string, stderr: string } {
  const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } })
  assert.equal(result.error, undefined, String(result.error))
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

/** Run git. */
function git(args: readonly string[], cwd: string): void {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}

/** A free port. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0))
    })
  })
}

/** Scratch layout whose slot already carries two tags. */
async function fixture(): Promise<{ root: string, statePath: string, upstream: string }> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-upgrade-update-'))
  const upstream = join(root, 'dsh-slots', 'a')
  mkdirSync(upstream, { recursive: true })
  git(['init', '-b', 'main'], upstream)
  writeFileSync(join(upstream, 'README.md'), '# fixture\n', 'utf8')
  git(['add', '.'], upstream)
  git(['commit', '-m', 'initial'], upstream)
  for (const tag of ['dsh-v0.2.1-rc.2', 'dsh-v0.2.1-rc.3']) git(['tag', tag], upstream)
  writeFileSync(join(root, 'dsh-upgrade.json'), `${JSON.stringify({
    schema: 1, root, upstream, tagPattern: 'dsh-v*',
  }, null, 2)}\n`, 'utf8')
  return { root, statePath: join(root, 'state', 'upgrade-state.json'), upstream }
}

/** Write the state the command reads. */
function writeStateFile(path: string, deployed: string | null, staged: { tag: string, slot: 'a' | 'b' } | null): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify({
    schema: 1,
    deployed: deployed === null ? null : { tag: deployed, slot: 'a', at: '2026-11-15T00:00:00.000Z' },
    staged: staged === null ? null : { ...staged, at: '2026-11-15T00:00:00.000Z' },
    lastCheck: null,
    lastError: null,
    history: [],
  }, null, 2)}\n`, 'utf8')
}

/** Stand-in pnpm that builds a serving entry answering 200. */
const FAKE_PNPM = `
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
if (process.argv[2] === 'install') process.exit(0)
if (process.argv[2] === 'run') {
  const root = process.cwd()
  mkdirSync(join(root, 'apps', 'cli', 'lib'), { recursive: true })
  mkdirSync(join(root, '.dsh-build'), { recursive: true })
  writeFileSync(join(root, '.dsh-build', 'client-build-environment.json'), JSON.stringify({
    formatVersion: 1, environment: { DSH_CLIENT_VERSION: '0.0.0-fake' }, artifacts: { fileCount: 1 },
  }))
  writeFileSync(join(root, 'apps', 'cli', 'lib', 'bin.js'), [
    "import { createServer } from 'node:http'",
    "const at = process.argv.indexOf('--port')",
    'const port = Number(process.argv[at + 1] ?? 0)',
    "createServer((req, res) => { res.writeHead(200); res.end('ok') }).listen(port, '127.0.0.1')",
  ].join('\\n'))
  process.exit(0)
}
process.exit(2)
`

test('update reports that the deployed tag is already current', async () => {
  const { root, statePath } = await fixture()
  writeStateFile(statePath, 'dsh-v0.2.1-rc.3', null)
  const result = run(['update', '--no-fetch', '--json'], root)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout) as { ok: boolean, outcome: string, tag: string }
  assert.equal(report.ok, true)
  assert.equal(report.outcome, 'current')
  assert.equal(report.tag, 'dsh-v0.2.1-rc.3')
  assert.equal(existsSync(join(root, 'logs', 'stage-dsh-v0.2.1-rc.3.log')), false, 'nothing is prepared for a current version')
})

test('update prepares a newer tag in the background', async () => {
  const { root, statePath } = await fixture()
  writeStateFile(statePath, 'dsh-v0.2.1-rc.2', null)

  const planned = run(['update', '--no-fetch', '--dry-run', '--json'], root)
  assert.equal(planned.status, 0, planned.stderr)
  const plan = JSON.parse(planned.stdout) as { outcome: string, tag: string, command: string[] }
  assert.equal(plan.outcome, 'preparing')
  assert.equal(plan.tag, 'dsh-v0.2.1-rc.3')
  assert.ok(plan.command.includes('--tag') && plan.command.includes('dsh-v0.2.1-rc.3'))
  assert.equal(existsSync(join(root, 'logs', 'stage-dsh-v0.2.1-rc.3.log')), false, 'a dry run spawns nothing')

  // A failing package manager keeps the detached stage short: it proves the spawn happened.
  const failingPnpm = join(root, 'failing-pnpm.mjs')
  writeFileSync(failingPnpm, "process.exit(2)\n", 'utf8')
  const started = run(['update', '--no-fetch', '--json'], root, { DSH_UPGRADE_PNPM_JS: failingPnpm })
  assert.equal(started.status, 0, started.stderr)
  const report = JSON.parse(started.stdout) as { outcome: string, tag: string, log: string }
  assert.equal(report.outcome, 'preparing')
  assert.equal(report.tag, 'dsh-v0.2.1-rc.3')
  assert.equal(report.log, join(root, 'logs', 'stage-dsh-v0.2.1-rc.3.log'))

  // The child is detached: poll for its first output instead of assuming it ran.
  let written = false
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise(resolve => { setTimeout(resolve, 250) })
    if (existsSync(report.log) && readFileSync(report.log, 'utf8').length > 0) { written = true; break }
  }
  assert.equal(written, true, 'the detached stage must write its log')
})

test('a failed fetch is reported as unverified, never as up to date', async () => {
  const { root, statePath } = await fixture()
  writeStateFile(statePath, 'dsh-v0.2.1-rc.2', null)
  const configPath = join(root, 'dsh-upgrade.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as { upstream: string }
  config.upstream = join(root, 'missing-upstream')
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')

  const result = run(['update', '--json'], root)
  assert.equal(result.status, 4, result.stderr)
  const report = JSON.parse(result.stdout) as { ok: boolean, outcome: string, unverified: boolean, latest: string }
  assert.equal(report.ok, false)
  assert.equal(report.outcome, 'check-failed')
  assert.equal(report.unverified, true)
  assert.equal(report.latest, 'dsh-v0.2.1-rc.3')
  assert.equal(/up to date/i.test(`${result.stdout}${result.stderr}`), false, 'a failed fetch is never "up to date"')
})

test('a failed fetch names the configured gitProxy in the state and the JSON', async () => {
  const { root, statePath } = await fixture()
  writeStateFile(statePath, 'dsh-v0.2.1-rc.2', null)
  const configPath = join(root, 'dsh-upgrade.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  writeFileSync(configPath, `${JSON.stringify({
    ...config,
    upstream: 'http://example.invalid/repo.git',
    // Nothing listens here: the fetch must fail through the proxy, not fall back to a direct one.
    gitProxy: 'http://127.0.0.1:1',
  }, null, 2)}\n`, 'utf8')

  const result = run(['update', '--json'], root, { DSH_UPGRADE_GIT_TIMEOUT_MS: '5000' })
  assert.equal(result.status, 4, result.stderr)
  const report = JSON.parse(result.stdout) as { ok: boolean, outcome: string, proxy?: boolean, unverified?: boolean }
  assert.equal(report.ok, false)
  assert.equal(report.outcome, 'check-failed')
  assert.equal(report.proxy, true)
  assert.equal(report.unverified, true)
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as { lastError: string | null }
  assert.match(state.lastError ?? '', /gitProxy is configured/)
})

test('update does not start a second preparation while one holds the layout lock', async () => {
  const { root, statePath } = await fixture()
  writeStateFile(statePath, 'dsh-v0.2.1-rc.2', null)
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'layout.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8')
  const result = run(['update', '--no-fetch', '--json'], root)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout) as { outcome: string, tag: string, pid: number }
  assert.equal(report.outcome, 'preparing')
  assert.equal(report.pid, process.pid)
  assert.equal(existsSync(join(root, 'logs', 'stage-dsh-v0.2.1-rc.3.log')), false, 'no second stage is spawned')
})

test('a failed fetch is reported as the running preparation, not as a dead click', async () => {
  const { root, statePath } = await fixture()
  writeStateFile(statePath, 'dsh-v0.2.1-rc.2', null)
  // The fetch still runs: "already up to date" must never come from a stale local list. When it
  // fails and a stage holds the lock, the running preparation is the answer the click needs.
  const configPath = join(root, 'dsh-upgrade.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as { upstream: string }
  config.upstream = join(root, 'missing-upstream')
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'layout.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8')

  const result = run(['update', '--json'], root)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout) as { outcome: string, tag: string | null, latest: string | null, pid: number, unverified: boolean }
  assert.equal(report.outcome, 'preparing')
  assert.equal(report.tag, null, 'the lock file does not say which tag it is preparing')
  assert.equal(report.latest, 'dsh-v0.2.1-rc.3')
  assert.equal(report.pid, process.pid)
  assert.equal(report.unverified, true)
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as { lastError: string | null }
  assert.match(state.lastError ?? '', /^fetch failed:/, 'the failure is still recorded, not hidden')
  assert.equal(existsSync(join(root, 'logs', 'stage-dsh-v0.2.1-rc.3.log')), false, 'no second stage is spawned')
})

test('update serves what is staged, and the new version answers', async (t) => {
  const { root, statePath } = await fixture()
  // Only this case starts a server, so only this case takes ports from the machine.
  const webPort = await freePort()
  const configPath = join(root, 'dsh-upgrade.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  writeFileSync(configPath, `${JSON.stringify({ ...config, webPort, smokePort: await freePort() }, null, 2)}\n`, 'utf8')
  const fakePnpm = join(root, 'fake-pnpm.mjs')
  writeFileSync(fakePnpm, FAKE_PNPM, 'utf8')
  const env = { DSH_UPGRADE_PNPM_JS: fakePnpm, DSH_UPGRADE_START_TIMEOUT_MS: '8000' }
  t.after(() => stopPort(webPort))

  const staged = run(['stage', '--tag', 'dsh-v0.2.1-rc.3', '--json'], root, env)
  assert.equal(staged.status, 0, staged.stderr + staged.stdout)
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).staged?.tag, 'dsh-v0.2.1-rc.3')

  const result = run(['update', '--json'], root, env)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout) as { ok: boolean, outcome: string, tag: string, slot: string }
  assert.equal(report.outcome, 'switched')
  assert.equal(report.tag, 'dsh-v0.2.1-rc.3')
  const after = JSON.parse(readFileSync(statePath, 'utf8')) as { deployed: { tag: string } | null, staged: unknown }
  assert.equal(after.deployed?.tag, 'dsh-v0.2.1-rc.3')
  assert.equal(after.staged, null)
  const response = await fetch(`http://127.0.0.1:${webPort}/`)
  assert.equal(response.status, 200)
})

test('update asks before it restarts the server from a desktop', async (t) => {
  if (skipUnlessPosix(t, 'the desktop dialog path exists only with a POSIX launcher')) return
  const { root, statePath } = await fixture()
  writeStateFile(statePath, null, { tag: 'dsh-v0.2.1-rc.3', slot: 'a' })
  const bin = join(root, 'bin')
  const marker = join(root, 'dialog.txt')
  mkdirSync(bin, { recursive: true })
  const zenity = join(bin, 'zenity')
  writeFileSync(zenity, `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`, 'utf8')
  chmodSync(zenity, 0o755)

  const result = run(['update'], root, { DISPLAY: ':0', PATH: `${bin}:${process.env['PATH'] ?? ''}` })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /cancelled; nothing changed/)
  assert.match(readFileSync(marker, 'utf8'), /restarts the server/)
  const after = JSON.parse(readFileSync(statePath, 'utf8')) as { staged: { tag: string } | null, deployed: unknown }
  assert.equal(after.staged?.tag, 'dsh-v0.2.1-rc.3', 'nothing is switched without consent')
  assert.equal(after.deployed, null)
})

test('update refuses to switch when a desktop dialog cannot be shown', async (t) => {
  if (skipUnlessPosix(t, 'the dialog path exists only with a POSIX launcher')) return
  const { root, statePath } = await fixture()
  writeStateFile(statePath, null, { tag: 'dsh-v0.2.1-rc.3', slot: 'a' })
  const empty = join(root, 'empty-path')
  mkdirSync(empty, { recursive: true })
  const result = run(['update'], root, { DISPLAY: ':0', PATH: empty })
  assert.equal(result.status, 3, result.stdout + result.stderr)
  assert.match(result.stderr, /no dialog tool found/)
})
