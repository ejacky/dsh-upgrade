/**
 * `update`: the conclusion a launcher has to show.
 *
 * A `.desktop` entry runs without a terminal, so `apply --wait` with nothing staged used to
 * exit 3 into a closed stderr: the click looked dead, and "already current", "the watcher has
 * not prepared anything yet" and "the fetch failed" were indistinguishable. This command
 * answers the question the click asks — serve what is staged, else say what the upstream has,
 * and prepare a newer tag in the background — and it can say it in a desktop dialog.
 *
 * The switch itself is {@link switchToStagedSlot}: this module only decides what to tell the
 * person and which action to take. It never applies a version nobody clicked for.
 *
 * @module dsh-upgrade/commands/update
 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, resolveConfigPath, type Config } from '../engine/config.ts'
import { guiInfo, guiQuestion, hasDisplay } from '../engine/dialog.ts'
import { cliEntryPath } from '../engine/entry.ts'
import { gitProxyHint } from '../engine/git.ts'
import { lockHolder } from '../engine/lock.ts'
import { readState, statePathOf, updateState, type SlotRecord } from '../engine/state.ts'
import { switchToStagedSlot } from '../engine/switch.ts'
import { inspectUpstream } from '../engine/upstream.ts'
import type { RunOptions } from '../cli.ts'

/** `update` flags. */
interface UpdateFlags {
  /** Report the decision and the command it would run, without acting. */
  readonly dryRun: boolean
  /** Compare against the tags already fetched instead of asking the upstream. */
  readonly fetch: boolean
  /** Flip the link without touching the running server. */
  readonly noStart: boolean
}

/** What `update` concluded; the JSON contract promises these values. */
type UpdateOutcome = 'switched' | 'current' | 'preparing' | 'cancelled' | 'check-failed' | 'usage' | 'environment'

/** The sentence used when a dialog is needed and none can be shown. */
const NO_DIALOG = 'no dialog tool found (install zenity, kdialog, yad, or xmessage)'

/**
 * Parse `update` arguments.
 * @param args - arguments after the command name.
 * @returns the parsed flags.
 * @throws when an argument is not one this command knows.
 */
function parseFlags(args: readonly string[]): UpdateFlags {
  let dryRun = false
  let fetch = true
  let noStart = false
  for (const argument of args) {
    if (argument === '--dry-run') { dryRun = true; continue }
    if (argument === '--no-fetch') { fetch = false; continue }
    if (argument === '--no-start') { noStart = true; continue }
    throw new Error(`unknown argument "${argument}"`)
  }
  return { dryRun, fetch, noStart }
}

/**
 * Whether this run may show a desktop dialog.
 *
 * A terminal can read the sentence, so it gets text rather than a window; a launcher has
 * neither a terminal nor a reader for stderr, so it needs the dialog.
 * @param options - global options.
 * @returns `true` when the run is graphical, non-interactive, and not asked for JSON.
 */
function mayDialog(options: RunOptions): boolean {
  return !options.json && process.stdout.isTTY !== true && hasDisplay()
}

/**
 * Report one conclusion, in JSON or in one sentence, and return its exit code.
 * @param options - global options.
 * @param code - the exit code this conclusion carries.
 * @param outcome - the machine-readable result.
 * @param fields - members added to the JSON object.
 * @param message - the sentence for a person.
 * @returns {@link code}.
 */
function conclude(
  options: RunOptions,
  code: number,
  outcome: UpdateOutcome,
  fields: Readonly<Record<string, unknown>>,
  message: string,
): number {
  if (options.json) {
    const nextAction = code === 0 ? undefined : outcome === 'usage' ? 'retry' : 'human'
    process.stdout.write(`${JSON.stringify({
      ok: code === 0,
      outcome,
      ...fields,
      ...nextAction === undefined ? {} : { nextAction },
    })}\n`)
    return code
  }
  const stream = code === 0 ? process.stdout : process.stderr
  stream.write(`${message}\n`)
  if (code !== 2 && mayDialog(options)) guiInfo(message)
  return code
}

/**
 * Decide whether to switch now, when the click itself is the consent.
 *
 * Only a graphical, non-interactive run asks: a terminal already showed the command, and a
 * scripted `--json` run has no one to answer. `undefined` means the question could not be
 * asked, and the caller must refuse rather than switch without consent.
 * @param options - global options.
 * @returns `true` to switch, `false` when the person declined, `undefined` when no dialog exists.
 */
function confirmed(options: RunOptions): boolean | undefined {
  if (!mayDialog(options)) return true
  return guiQuestion('Switching now restarts the server on :3080 and drops running sessions. Continue?')
}

/**
 * Serve the staged slot, after the consent the surface allows.
 * @param staged - the recorded staged version.
 * @param config - resolved tool configuration.
 * @param flags - parsed flags.
 * @param options - global options.
 * @returns the process exit code.
 */
async function serve(
  staged: SlotRecord,
  config: Config,
  flags: UpdateFlags,
  options: RunOptions,
): Promise<number> {
  if (flags.dryRun) {
    return conclude(options, 0, 'switched', {
      tag: staged.tag,
      slot: staged.slot,
      dryRun: true,
      command: ['apply', '--wait'],
    }, `would switch to ${staged.tag} in slot ${staged.slot}`)
  }
  const consent = confirmed(options)
  if (consent === undefined) {
    return conclude(options, 3, 'environment', { error: NO_DIALOG }, `dsh-upgrade update: ${NO_DIALOG}`)
  }
  if (!consent) return conclude(options, 0, 'cancelled', {}, 'cancelled; nothing changed')
  const attempt = await switchToStagedSlot(config, staged.slot, staged.tag, flags.noStart)
  if (attempt.kind === 'busy') {
    return conclude(options, 3, 'environment',
      { error: 'another layout action is running' },
      'dsh-upgrade update: another layout action is running')
  }
  if (attempt.kind === 'failed') {
    return conclude(options, 4, 'environment', { error: attempt.error }, `dsh-upgrade update: ${attempt.error}`)
  }
  return conclude(options, 0, 'switched',
    { tag: attempt.tag, slot: attempt.slot, nextAction: 'status' },
    `switched to ${attempt.tag} in slot ${attempt.slot}`)
}

/**
 * Start preparing the newest tag in the background, or explain why that cannot happen.
 *
 * The stage is detached because it takes 15–30 minutes; its output goes to
 * `logs/stage-<tag>.log`. A live `layout.lock` means a preparation is already running, and
 * spawning a second one would only fail on that lock.
 * @param latest - the tag to prepare.
 * @param config - resolved tool configuration.
 * @param configPath - absolute configuration path, passed to the child.
 * @param flags - parsed flags.
 * @param options - global options.
 * @returns the process exit code.
 */
function prepare(
  latest: string,
  config: Config,
  configPath: string,
  flags: UpdateFlags,
  options: RunOptions,
): number {
  const holder = lockHolder(join(config.root, 'state', 'layout.lock'))
  if (holder !== undefined) {
    return conclude(options, 0, 'preparing',
      { tag: latest, pid: holder.pid },
      `preparation already running (pid ${holder.pid}; see ${join(config.root, 'state', 'layout.lock')})`)
  }
  const argv = [
    cliEntryPath(), 'stage', '--tag', latest, '--config', configPath,
    ...flags.fetch ? [] : ['--no-fetch'],
  ]
  if (flags.dryRun) {
    return conclude(options, 0, 'preparing',
      { tag: latest, dryRun: true, command: argv.slice(1) },
      `would prepare ${latest} in the background`)
  }
  const logPath = join(config.root, 'logs', `stage-${latest}.log`)
  mkdirSync(join(config.root, 'logs'), { recursive: true })
  const fd = openSync(logPath, 'a')
  try {
    const child = spawn(process.execPath, argv, {
      cwd: options.cwd, stdio: ['ignore', fd, fd], detached: true, windowsHide: true,
    })
    child.unref()
  } finally {
    closeSync(fd)
  }
  return conclude(options, 0, 'preparing',
    { tag: latest, log: logPath },
    `found ${latest}; preparing in the background. Click Update again when it finishes.`)
}

/**
 * Inspect the upstream and conclude, when nothing is staged.
 * @param config - resolved tool configuration.
 * @param configPath - absolute configuration path, passed to the child.
 * @param flags - parsed flags.
 * @param options - global options.
 * @returns the process exit code.
 */
function inspect(config: Config, configPath: string, flags: UpdateFlags, options: RunOptions): number {
  const statePath = statePathOf(config)
  const now = new Date().toISOString()
  const inspection = inspectUpstream(config, flags.fetch)

  if (!inspection.hasRepo) {
    const message = `no slot checkout under ${config.slotsRoot} (run "dsh-upgrade stage")`
    updateState(statePath, current => ({ ...current, lastCheck: now, lastError: message }))
    return conclude(options, 4, 'environment', { error: message }, `dsh-upgrade update: ${message}`)
  }

  if (inspection.fetchError !== undefined) {
    // The launcher has no proxy environment of its own; `gitProxy` is the configured fallback
    // for exactly that case. A failed fetch still has a useful local answer, but it must never
    // be reported as "up to date".
    const local = inspectUpstream(config, false)
    updateState(statePath, current => ({
      ...current,
      lastCheck: now,
      lastError: `fetch failed: ${inspection.fetchError}${gitProxyHint(config.gitProxy)}`,
    }))
    // A stage that already holds the lock is the conclusion the click needs. Reporting the
    // transient fetch failure instead made a running preparation look like a dead button.
    const lockPath = join(config.root, 'state', 'layout.lock')
    const holder = lockHolder(lockPath)
    if (holder !== undefined) {
      return conclude(options, 0, 'preparing', {
        // The holder's tag is not observable from the lock file, so `tag` stays empty and the
        // newest local tag is reported separately as an unverified hint.
        tag: null,
        latest: local.latest ?? null,
        pid: holder.pid,
        unverified: true,
        error: inspection.fetchError,
        ...config.gitProxy === null ? {} : { proxy: true },
      }, `preparation already running (pid ${holder.pid}; see ${lockPath}); the fetch failed, so the tag list is unverified${gitProxyHint(config.gitProxy)}`)
    }
    const seen = local.newer ? `newer ${local.latest ?? '(none)'}` : local.latest ?? local.current ?? '(none)'
    const message = `cannot reach ${config.upstream}${gitProxyHint(config.gitProxy)}; local tags show ${seen} (unverified)`
    return conclude(options, 4, 'check-failed', {
      error: inspection.fetchError,
      upstream: config.upstream,
      latest: local.latest ?? null,
      current: local.current ?? null,
      unverified: true,
      ...config.gitProxy === null ? {} : { proxy: true },
    }, `dsh-upgrade update: ${message}`)
  }

  updateState(statePath, current => ({ ...current, lastCheck: now, lastError: null }))

  if (!inspection.newer) {
    const tag = inspection.current ?? inspection.latest
    return conclude(options, 0, 'current',
      { tag: tag ?? null },
      `already up to date${tag === undefined ? '' : ` (${tag})`}`)
  }
  const latest = inspection.latest
  if (latest === undefined) {
    const message = `no tag matching ${config.tagPattern} upstream`
    return conclude(options, 4, 'environment', { error: message }, `dsh-upgrade update: ${message}`)
  }
  return prepare(latest, config, configPath, flags, options)
}

/**
 * Run `update`.
 * @param args - arguments after the command name.
 * @param options - global options.
 * @returns the process exit code.
 */
export async function runUpdate(args: readonly string[], options: RunOptions): Promise<number> {
  let flags: UpdateFlags
  try {
    flags = parseFlags(args)
  } catch (error) {
    const message = (error as Error).message
    return conclude(options, 2, 'usage', { error: message }, `dsh-upgrade update: ${message}`)
  }
  const configPath = resolveConfigPath(options.configPath, options.cwd, options.toolRoot)
  if (!existsSync(configPath)) {
    const message = `${configPath} not found (run "dsh-upgrade init")`
    return conclude(options, 4, 'environment', { error: message }, `dsh-upgrade update: ${message}`)
  }
  const config = loadConfig(configPath)
  const staged = readState(statePathOf(config)).staged
  return staged === null
    ? inspect(config, configPath, flags, options)
    : await serve(staged, config, flags, options)
}
