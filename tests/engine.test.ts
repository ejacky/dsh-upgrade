/**
 * Configuration and state persistence: validation, derived paths, and atomic writes.
 * @module dsh-upgrade/tests/engine
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultConfig, loadConfig, parseConfig, saveConfig } from '../src/engine/config.ts'
import { gitArgs, redactProxy } from '../src/engine/git.ts'
import { emptyState, readState, statePathOf, updateState, withDeployed, writeState } from '../src/engine/state.ts'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

/** Throwaway directory for one test. */
function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-upgrade-'))
}

test('defaults derive the stable path and slots from root', () => {
  const config = defaultConfig({ root: 'C:\\dsh' })
  assert.equal(config.stablePath, resolve('C:\\dsh', 'deepseek-harness'))
  assert.equal(config.slotsRoot, resolve('C:\\dsh', 'dsh-slots'))
  assert.equal(config.tagPattern, 'dsh-v*')
  assert.equal(config.webPort, 3080)
  assert.deepEqual(config.patchFiles, [])
  assert.equal(config.gitProxy, null, 'a configuration without a proxy leaves git alone')
})

test('gitProxy is validated, trimmed, and needs an http(s) upstream', () => {
  const dir = scratch()
  const withProxy = parseConfig({
    root: dir,
    upstream: 'https://example.invalid/repo.git',
    gitProxy: '  http://127.0.0.1:7897  ',
  }, dir)
  assert.equal(withProxy.gitProxy, 'http://127.0.0.1:7897')

  assert.throws(() => parseConfig({ root: dir, gitProxy: '' }, dir), /gitProxy/)
  assert.throws(() => parseConfig({ root: dir, gitProxy: '127.0.0.1:7897' }, dir), /gitProxy/)
  assert.throws(() => parseConfig({ root: dir, gitProxy: 'http://127.0.0.1:7897\n' }, dir), /control characters/)
  assert.throws(() => parseConfig({ root: dir, gitProxy: 'http://127.0.0.1:7897/status' }, dir), /path/)
  assert.throws(
    () => parseConfig({ root: dir, upstream: 'git@github.com:deepseek-ai/deepseek-harness.git', gitProxy: 'http://127.0.0.1:7897' }, dir),
    /http\(s\) "upstream"/,
    'an SSH remote cannot use an HTTP proxy',
  )
  assert.throws(
    () => parseConfig({ root: dir, upstream: 'git://example.invalid/repo.git', gitProxy: 'http://127.0.0.1:7897' }, dir),
    /http\(s\) "upstream"/,
  )
  assert.throws(
    () => parseConfig({ root: dir, upstream: join(dir, 'local-repo'), gitProxy: 'http://127.0.0.1:7897' }, dir),
    /http\(s\) "upstream"/,
  )

  // Existing users with an SSH remote and no proxy keep loading; SOCKS proxies are accepted.
  const ssh = parseConfig({ root: dir, upstream: 'git@github.com:deepseek-ai/deepseek-harness.git' }, dir)
  assert.equal(ssh.gitProxy, null)
  const socks = parseConfig({ root: dir, upstream: 'https://example.invalid/repo.git', gitProxy: 'socks5h://127.0.0.1:1080' }, dir)
  assert.equal(socks.gitProxy, 'socks5h://127.0.0.1:1080')
})

test('redactProxy hides a credentialed proxy URL in git output', () => {
  const proxy = 'http://user:secret@127.0.0.1:7897'
  const text = `fatal: Invalid proxy URL '${proxy}': nope\n${proxy}/`
  const redacted = redactProxy(text, proxy)
  assert.doesNotMatch(redacted, /secret/)
  assert.match(redacted, /<gitProxy>/)
  assert.equal(redactProxy('plain', null), 'plain')
})

test('gitArgs inserts the proxy before the subcommand, and nothing when unset', () => {
  assert.deepEqual(gitArgs(['fetch', '--tags', 'https://example.invalid/x.git'], null),
    ['fetch', '--tags', 'https://example.invalid/x.git'])
  assert.deepEqual(gitArgs(['clone', 'https://example.invalid/x.git', 'slot'], 'http://127.0.0.1:7897'),
    ['-c', 'http.proxy=http://127.0.0.1:7897', 'clone', 'https://example.invalid/x.git', 'slot'])
})

test('parseConfig validates ports and patch lists', () => {
  const dir = scratch()
  const ok = parseConfig({ root: dir, webPort: 4000, patchFiles: ['a.patch'] }, dir)
  assert.equal(ok.webPort, 4000)
  assert.deepEqual(ok.patchFiles, ['a.patch'])

  assert.throws(() => parseConfig({ root: dir, webPort: 70000 }, dir), /port/)
  assert.throws(() => parseConfig({ root: dir, patchFiles: [1] }, dir), /array of strings/)
  assert.throws(() => parseConfig({ root: '' }, dir), /root/)
  assert.throws(() => parseConfig({ root: dir, schema: 2 }, dir), /schema/)
})

test('a configuration written for the retired plugin still loads', () => {
  const dir = scratch()
  const path = join(dir, 'dsh-upgrade.json')
  writeFileSync(path, `${JSON.stringify({
    schema: 1,
    root: dir,
    profile: 'web',
    opencodeSession: { enabled: false, source: 'npm', header: 'x-custom', urlMarkers: ['example.test'] },
  }, null, 2)}\n`, 'utf8')
  const parsed = loadConfig(path)
  assert.equal(parsed.webPort, 3080, 'an old key is ignored, not rejected')
  assert.equal(parsed.gitProxy, null, 'a configuration written before gitProxy existed has no proxy')
  assert.equal('opencodeSession' in parsed, false, 'the retired key must not come back')
  assert.equal('profile' in parsed, false, 'the profile field no longer exists')
  const defaults = defaultConfig({ root: dir })
  assert.equal('opencodeSession' in defaults, false)
  assert.equal('profile' in defaults, false)
})

test('a saved configuration loads back unchanged', () => {
  const dir = scratch()
  const path = join(dir, 'dsh-upgrade.json')
  const config = defaultConfig({
    root: dir,
    upstream: 'https://example.invalid/repo.git',
    manualBuild: true,
    gitProxy: 'http://127.0.0.1:7897',
  })
  saveConfig(path, config)
  const loaded = loadConfig(path)
  assert.deepEqual(loaded, config)
})

test('a missing configuration is a clear error', () => {
  assert.throws(() => loadConfig(join(scratch(), 'absent.json')), /run "dsh-upgrade init"/)
})

test('state round-trips and records switches newest first', () => {
  const dir = scratch()
  const path = join(dir, 'state.json')
  const base = emptyState()
  const first = withDeployed(base, { tag: 'dsh-v0.2.1-rc.2', slot: 'a', at: '2026-10-19T00:00:00.000Z' })
  writeState(path, first)
  assert.deepEqual(readState(path), first)

  const second = withDeployed(readState(path), { tag: 'dsh-v0.2.1-rc.3', slot: 'b', at: '2026-10-20T00:00:00.000Z' })
  assert.equal(second.deployed?.tag, 'dsh-v0.2.1-rc.3')
  assert.equal(second.staged, null)
  assert.deepEqual(second.history.map(record => record.tag), ['dsh-v0.2.1-rc.3', 'dsh-v0.2.1-rc.2'])
})

test('state writes leave no temporary file behind', () => {
  const dir = scratch()
  const path = join(dir, 'state.json')
  writeState(path, emptyState())
  assert.deepEqual(readdirSync(dir), ['state.json'])
})

test('reading an absent state file yields the empty state', () => {
  assert.deepEqual(readState(join(scratch(), 'state.json')), emptyState())
})

test('statePathOf stays inside the configured root', () => {
  const dir = scratch()
  assert.equal(statePathOf(defaultConfig({ root: dir })), join(dir, 'state', 'upgrade-state.json'))
})

test('a corrupt state file fails loudly instead of being ignored', () => {
  const dir = scratch()
  const path = join(dir, 'state.json')
  writeFileSync(path, '{"schema":1,"deployed":{"tag":"x","slot":"c","at":"now"}}', 'utf8')
  assert.throws(() => readState(path), /slot must be "a" or "b"/)
  assert.ok(existsSync(path))
  assert.match(readFileSync(path, 'utf8'), /"slot":"c"/)
})

/** The tool checkout, for tests that spawn a helper against its sources. */
const repoRoot = join(import.meta.dirname, '..')

test('a transition derives from the file, so an old snapshot cannot revert it', () => {
  const dir = scratch()
  const path = join(dir, 'state.json')
  writeState(path, emptyState())
  // What `check` used to hold across `git fetch`: a snapshot from before a commit.
  const stale = readState(path)
  assert.equal(stale.staged, null)
  // Another transition commits while that command is busy.
  updateState(path, current => ({
    ...current,
    staged: { tag: 'dsh-v0.2.1-rc.2', slot: 'a', at: '2026-10-21T00:00:00.000Z' },
  }))
  // The slow command commits through a mutator, which sees the staged record.
  updateState(path, current => ({ ...current, lastCheck: '2026-10-21T00:01:00.000Z' }))
  const after = readState(path)
  assert.equal(after.staged?.tag, 'dsh-v0.2.1-rc.2')
  assert.equal(after.lastCheck, '2026-10-21T00:01:00.000Z')
})

test('a transition waits for a competing writer instead of overwriting it', async () => {
  const dir = scratch()
  const path = join(dir, 'state.json')
  writeState(path, emptyState())
  const script = join(dir, 'hold.mjs')
  const stateUrl = pathToFileURL(join(repoRoot, 'src', 'engine', 'state.ts')).href
  writeFileSync(script, [
    `import { updateState } from ${JSON.stringify(stateUrl)}`,
    'const path = process.argv[2]',
    'updateState(path, current => {',
    '  const until = Date.now() + 150',
    '  while (Date.now() < until) { /* hold the lock like a slow transition */ }',
    "  return { ...current, lastError: 'holder' }",
    '})',
  ].join('\n'), 'utf8')
  const child = spawn(process.execPath, [script, path], { stdio: 'ignore' })
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', code => resolve(code))
  })
  await new Promise(resolve => { setTimeout(resolve, 60) })
  updateState(path, current => ({ ...current, lastCheck: '2026-10-21T00:02:00.000Z' }))
  assert.equal(await exited, 0)
  const after = readState(path)
  assert.equal(after.lastError, 'holder', 'the competing write is not lost')
  assert.equal(after.lastCheck, '2026-10-21T00:02:00.000Z')
})
