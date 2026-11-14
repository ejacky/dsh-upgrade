/**
 * `apply` / `rollback`: switch which slot serves, with automatic rollback.
 *
 * The switch stops the server, so it can never run inside the process it replaces: the
 * foreground command validates, takes the lock, spawns a detached worker, and returns. The
 * worker stops the server, flips the link, starts the new slot, waits for it, and flips
 * back when it does not answer.
 *
 * @module dsh-upgrade/commands/apply
 */
import { spawn } from 'node:child_process'
import { existsSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, resolveConfigPath, type Config } from '../engine/config.ts'
import { describeLink } from '../engine/link.ts'
import { switchToStagedSlot } from '../engine/switch.ts'
import { slotExists, slotPath, spareSlot, type SlotName } from '../engine/slots.ts'
import { readState, statePathOf } from '../engine/state.ts'
import { cliEntryPath } from '../engine/entry.ts'
import { tagsAtHead } from '../engine/git.ts'
import { newestTag } from '../engine/semver.ts'
import type { RunOptions } from '../cli.ts'

/** `apply` flags. */
interface ApplyFlags {
  readonly wait: boolean
  readonly execute: boolean
  readonly slot?: SlotName
  readonly tag?: string
  readonly noStart: boolean
}

/**
 * Parse `apply` arguments.
 * @param args - arguments after the command name.
 */
function parseFlags(args: readonly string[]): ApplyFlags {
  let wait = false
  let execute = false
  let slot: SlotName | undefined
  let tag: string | undefined
  let noStart = false
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--wait') { wait = true; continue }
    if (argument === '--execute') { execute = true; continue }
    if (argument === '--no-start') { noStart = true; continue }
    if (argument === '--slot' || argument === '--tag') {
      const value = args[index + 1]
      if (value === undefined) throw new Error(`${argument} needs a value`)
      if (argument === '--slot') {
        if (value !== 'a' && value !== 'b') throw new Error('--slot must be a or b')
        slot = value
      } else {
        tag = value
      }
      index += 1
      continue
    }
    throw new Error(`unknown argument "${argument}"`)
  }
  return { wait, execute, ...slot === undefined ? {} : { slot }, ...tag === undefined ? {} : { tag }, noStart }
}

/**
 * Render one switch attempt for `apply` itself (the detached worker, or `--wait`).
 * @param config - resolved tool configuration.
 * @param target - slot to serve.
 * @param tag - tag to record.
 * @param noStart - skip starting a server.
 * @param json - emit the machine-readable result instead of a sentence.
 * @returns the process exit code.
 */
async function executeSwitch(
  config: Config,
  target: SlotName,
  tag: string,
  noStart: boolean,
  json: boolean,
): Promise<number> {
  const attempt = await switchToStagedSlot(config, target, tag, noStart)
  if (attempt.kind === 'busy') {
    process.stderr.write('dsh-upgrade apply: another layout action is running\n')
    return 3
  }
  if (attempt.kind === 'failed') {
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: attempt.error, nextAction: 'retry' })}\n`)
    } else {
      process.stderr.write(`dsh-upgrade apply: ${attempt.error}\n`)
    }
    return 4
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: true, tag, slot: target, started: !noStart })}\n`)
  else process.stdout.write(`serving ${tag} from slot ${target}\n`)
  return 0
}

/**
 * Run `apply`.
 * @param args - arguments after the command name.
 * @param options - global options.
 * @returns the process exit code.
 */
export async function runApply(args: readonly string[], options: RunOptions): Promise<number> {
  let flags: ApplyFlags
  try {
    flags = parseFlags(args)
  } catch (error) {
    process.stderr.write(`dsh-upgrade apply: ${(error as Error).message}\n`)
    return 2
  }
  const configPath = resolveConfigPath(options.configPath, options.cwd, options.toolRoot)
  if (!existsSync(configPath)) {
    return applyFailure(`dsh-upgrade apply: ${configPath} not found (run "dsh-upgrade init")`, 4, options)
  }
  const config = loadConfig(configPath)

  if (flags.execute) {
    if (flags.slot === undefined || flags.tag === undefined) return 2
    // The worker writes to a log file, where a sentence reads better than JSON.
    return await executeSwitch(config, flags.slot, flags.tag, flags.noStart, false)
  }

  const state = readState(statePathOf(config))
  const staged = state.staged
  if (staged === null) {
    return applyFailure('dsh-upgrade apply: nothing staged (run "dsh-upgrade stage")', 3, options)
  }
  const link = describeLink(config.stablePath)
  if (link.kind === 'directory') {
    return applyFailure(`dsh-upgrade apply: ${config.stablePath} is a real directory; refusing to replace it`, 3, options)
  }
  if (!slotExists(config, staged.slot)) {
    return applyFailure(`dsh-upgrade apply: slot ${staged.slot} has no checkout`, 4, options)
  }

  if (!flags.wait) {
    // Detached: the switch stops the server, so it must outlive this invocation.
    const fd = openSync(join(config.root, 'logs', `apply-${staged.tag}.log`), 'a')
    try {
      const child = spawn(process.execPath, [
        cliEntryPath(), 'apply', '--execute', '--slot', staged.slot, '--tag', staged.tag,
        ...flags.noStart ? ['--no-start'] : [],
        ...options.configPath === undefined ? [] : ['--config', options.configPath],
      ], { cwd: options.cwd, stdio: ['ignore', fd, fd], detached: true, windowsHide: true })
      child.unref()
    } finally {
      closeSync(fd)
    }
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, detached: true, tag: staged.tag, slot: staged.slot, nextAction: 'status' })}\n`)
    } else {
      process.stdout.write(`switching to ${staged.tag} in the background; watch ${join(config.root, 'logs')}\n`)
    }
    return 0
  }

  return await executeSwitch(config, staged.slot, staged.tag, flags.noStart, options.json)
}

/**
 * Report a failure before the switch starts.
 * @param message - the sentence for a human.
 * @param code - exit code.
 * @param options - global options.
 */
function applyFailure(message: string, code: number, options: RunOptions): number {
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message.replace(/^dsh-upgrade apply: /, ''), nextAction: 'retry' })}\n`)
  } else {
    process.stderr.write(`${message}\n`)
  }
  return code
}

/**
 * Run `rollback`: serve the slot that is not currently serving.
 * @param args - arguments after the command name.
 * @param options - global options.
 * @returns the process exit code.
 */
export async function runRollback(args: readonly string[], options: RunOptions): Promise<number> {
  let noStart = false
  for (const argument of args) {
    if (argument === '--no-start') { noStart = true; continue }
    process.stderr.write(`dsh-upgrade rollback: unknown argument "${argument}"\n`)
    return 2
  }
  const configPath = resolveConfigPath(options.configPath, options.cwd, options.toolRoot)
  if (!existsSync(configPath)) return rollbackFailure(`${configPath} not found (run "dsh-upgrade init")`, 4, options)
  const config = loadConfig(configPath)
  const target = spareSlot(config)
  if (!slotExists(config, target)) return rollbackFailure(`slot ${target} has no checkout`, 4, options)
  // Several tags can point at one commit; the newest matching one is the version that slot holds.
  const tag = newestTag(tagsAtHead(slotPath(config, target)), config.tagPattern)?.tag
  if (tag === undefined) return rollbackFailure(`slot ${target} is not at a tag matching ${config.tagPattern}`, 4, options)

  const attempt = await switchToStagedSlot(config, target, tag, noStart)
  if (attempt.kind === 'busy') return rollbackFailure('another layout action is running', 3, options)
  if (attempt.kind === 'failed') return rollbackFailure(attempt.error, 4, options)
  if (options.json) process.stdout.write(`${JSON.stringify({ ok: true, tag, slot: target, started: !noStart })}\n`)
  else process.stdout.write(`serving ${tag} from slot ${target}\n`)
  return 0
}

/**
 * Report a failure before the rollback starts.
 * @param message - what went wrong.
 * @param code - exit code.
 * @param options - global options.
 */
function rollbackFailure(message: string, code: number, options: RunOptions): number {
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: `rollback: ${message}`, nextAction: 'retry' })}\n`)
  } else {
    process.stderr.write(`dsh-upgrade rollback: ${message}\n`)
  }
  return code
}




