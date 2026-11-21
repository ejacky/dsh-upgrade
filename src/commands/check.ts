/**
 * `check`: is there a newer upstream release tag?
 *
 * Fetches tags into the repository that backs the slots, picks the newest tag matching the
 * configured pattern, and compares it with what is deployed. Strictly newer only: a
 * re-tagged or older release is never proposed.
 *
 * @module dsh-upgrade/commands/check
 */
import { existsSync } from 'node:fs'
import { loadConfig, resolveConfigPath } from '../engine/config.ts'
import { gitProxyHint } from '../engine/git.ts'
import { statePathOf, updateState } from '../engine/state.ts'
import { inspectUpstream } from '../engine/upstream.ts'
import type { RunOptions } from '../cli.ts'

/** `check` flags. */
interface CheckFlags {
  readonly fetch: boolean
}

/**
 * Parse `check` arguments.
 * @param args - arguments after the command name.
 */
function parseFlags(args: readonly string[]): CheckFlags {
  let fetch = true
  for (const argument of args) {
    if (argument === '--no-fetch') { fetch = false; continue }
    throw new Error(`unknown argument "${argument}"`)
  }
  return { fetch }
}

/**
 * Run `check`.
 * @param args - arguments after the command name.
 * @param options - global options.
 * @returns `0` when the check ran (a newer version may or may not exist), `4` when it could not.
 */
export function runCheck(args: readonly string[], options: RunOptions): number {
  let flags: CheckFlags
  try {
    flags = parseFlags(args)
  } catch (error) {
    process.stderr.write(`dsh-upgrade check: ${(error as Error).message}\n`)
    return 2
  }

  const configPath = resolveConfigPath(options.configPath, options.cwd, options.toolRoot)
  if (!existsSync(configPath)) {
    process.stderr.write(`dsh-upgrade check: ${configPath} not found (run "dsh-upgrade init")\n`)
    return 4
  }
  const config = loadConfig(configPath)
  const statePath = statePathOf(config)
  const now = new Date().toISOString()
  const inspection = inspectUpstream(config, flags.fetch)

  if (!inspection.hasRepo) {
    const message = `no slot checkout under ${config.slotsRoot} (run "dsh-upgrade stage")`
    updateState(statePath, current => ({ ...current, lastCheck: now, lastError: message }))
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message, nextAction: 'stage' })}\n`)
    } else {
      process.stderr.write(`dsh-upgrade check: ${message}\n`)
    }
    return 4
  }

  const { current, latest, newer, tags, fetchError } = inspection
  updateState(statePath, state => ({
    ...state,
    lastCheck: now,
    lastError: fetchError === undefined ? null : `fetch failed: ${fetchError}${gitProxyHint(config.gitProxy)}`,
  }))

  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      ok: fetchError === undefined,
      current: current ?? null,
      latest: latest ?? null,
      newer: fetchError === undefined ? newer : false,
      candidate: fetchError === undefined && newer ? latest ?? null : null,
      tags,
      ...fetchError === undefined ? {} : { error: fetchError },
      ...fetchError === undefined || config.gitProxy === null ? {} : { proxy: true },
    })}\n`)
  } else if (fetchError !== undefined) {
    process.stderr.write(`dsh-upgrade check: could not fetch ${config.upstream}${gitProxyHint(config.gitProxy)}\n  ${fetchError}\n`)
    process.stdout.write(`  local newest ${latest ?? '(none)'}  current ${current ?? '(none)'}\n`)
  } else {
    const verdict = latest === undefined
      ? 'no matching tag'
      : current === undefined
        ? 'no deployed version yet'
        : newer ? 'newer version available' : 'already current'
    process.stdout.write([
      `dsh-upgrade check`,
      `  upstream  ${config.upstream}`,
      `  current   ${current ?? '(none)'}`,
      `  newest    ${latest ?? '(none)'}`,
      `  verdict   ${verdict}`,
      ...(newer && latest !== undefined ? [`  next      dsh-upgrade stage`] : []),
    ].join('\n') + '\n')
  }
  return fetchError === undefined ? 0 : 4
}
