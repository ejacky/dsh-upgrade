/**
 * Local-time formatting for human-facing log timestamps.
 *
 * The process's own zone is not controllable in-process, so zone-specific cases run the
 * formatter in a child with `TZ` set; that is how a UTC CI runner still checks +08:00.
 *
 * @module dsh-upgrade/tests/time
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { formatLocalIso } from '../src/engine/time.ts'

const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'engine', 'time.ts')).href

/** Render one instant in a chosen IANA zone. */
function inZone(tz: string, iso: string): string {
  const script = `import { formatLocalIso } from ${JSON.stringify(moduleUrl)}; process.stdout.write(formatLocalIso(new Date(${JSON.stringify(iso)})))`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, TZ: tz },
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('formatLocalIso renders +08:00 wall time for an Asia/Shanghai instant', () => {
  assert.equal(inZone('Asia/Shanghai', '2026-12-25T03:14:34.615Z'), '2026-12-25T11:14:34.615+08:00')
})

test('formatLocalIso selects the offset in force for the date (DST and winter)', () => {
  assert.equal(inZone('America/New_York', '2026-07-01T12:00:00.000Z'), '2026-07-01T08:00:00.000-04:00')
  assert.equal(inZone('America/New_York', '2026-01-01T12:00:00.000Z'), '2026-01-01T07:00:00.000-05:00')
  assert.equal(inZone('UTC', '2026-12-25T03:14:34.615Z'), '2026-12-25T03:14:34.615+00:00')
})

test('formatLocalIso output parses back to the same instant', () => {
  const date = new Date('2026-12-25T03:14:34.615Z')
  const text = formatLocalIso(date)
  assert.match(text, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/)
  assert.equal(new Date(text).getTime(), date.getTime())
})

test('formatLocalIso rejects an invalid date', () => {
  assert.throws(() => formatLocalIso(new Date('not a date')), /invalid Date/)
})
