/**
 * The layout switch: flip the stable path, stop the old server, prove the new one answers.
 *
 * `apply`, its detached worker, `rollback`, and `update` all need this and none of them may
 * implement it a second time: the rollback on a failed start and the one-writer lock are
 * invariants, not conveniences. The commands decide *whether* to switch; this module decides
 * *how*, and records the result in the upgrade state.
 *
 * @module dsh-upgrade/engine/switch
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from './config.ts'
import { waitPortFree } from './host.ts'
import { setLink } from './link.ts'
import { acquireLock } from './lock.ts'
import { startService, stopService, waitForService } from './service.ts'
import { activeSlot, slotPath, type SlotName } from './slots.ts'
import { updateState, statePathOf, withDeployed, type SlotRecord } from './state.ts'
import { tagsAtHead } from './git.ts'
import { newestTag } from './semver.ts'

/**
 * Perform one switch, rolling back when the new slot does not answer.
 * @param config - resolved tool configuration.
 * @param target - slot to serve.
 * @param tag - tag expected in that slot.
 * @param noStart - flip the link without touching the server (tests, or a stopped machine).
 */
async function switchTo(
  config: Parameters<typeof waitForService>[0],
  target: SlotName,
  tag: string,
  noStart: boolean,
): Promise<SwitchOutcome> {
  const previous = activeSlot(config)
  const previousTag = previous === undefined ? undefined : newestTag(tagsAtHead(slotPath(config, previous)), config.tagPattern)?.tag
  const directory = slotPath(config, target)
  // The slot may have been re-checked-out since it was staged; switching to it would record a
  // version that is not there.
  if (!tagsAtHead(directory).includes(tag)) {
    return { ok: false, slot: target, tag, error: `slot ${target} is no longer at ${tag}; run "dsh-upgrade stage" again` }
  }
  try {
    setLink(config.stablePath, directory)
  } catch (error) {
    return { ok: false, slot: target, tag, error: (error as Error).message }
  }
  // `--no-start` flips the link and leaves the running server alone: stopping it would leave
  // the machine with nothing serving while reporting success.
  if (noStart) return { ok: true, slot: target, tag }

  stopService(config.webPort)
  await waitPortFree(config.webPort)

  let started
  try {
    started = startService(config, directory)
  } catch (error) {
    // The old server is already stopped: restore the previous slot *and* start it again,
    // otherwise a failed switch would leave the machine serving nothing.
    if (previous !== undefined) {
      setLink(config.stablePath, slotPath(config, previous))
      try {
        const restarted = startService(config, slotPath(config, previous))
        await waitForService(config, restarted.logPath, restarted.pid)
      } catch {
        // Reported below; the operator can start the old version by hand.
      }
    }
    return { ok: false, slot: target, tag, error: (error as Error).message }
  }
  const ready = await waitForService(config, started.logPath, started.pid)
  if (ready) return { ok: true, slot: target, tag }

  // Roll back: the previous slot becomes the stable path again and is restarted.
  stopService(config.webPort)
  await waitPortFree(config.webPort)
  if (previous !== undefined) {
    setLink(config.stablePath, slotPath(config, previous))
    try {
      const restarted = startService(config, slotPath(config, previous))
      await waitForService(config, restarted.logPath, restarted.pid)
    } catch {
      // Leaving the old slot in place is still better than serving nothing new; the caller
      // reports the failure and the operator can start it by hand.
    }
  }
  return {
    ok: false,
    slot: target,
    tag,
    error: `new version did not answer on ${config.webPort}${previous === undefined ? '' : `; rolled back to slot ${previous}${previousTag === undefined ? '' : ` (${previousTag})`}`}`,
  }
}

/** The outcome of one switch attempt. */
interface SwitchOutcome {
  readonly ok: boolean
  readonly slot: SlotName
  readonly tag: string
  readonly error?: string
}

/**
 * Read the client build metadata the serving slot carries.
 *
 * `stage` records the frontend version it built; `status` reports it for whatever is serving,
 * and a malformed record only costs those display fields.
 * @param config - resolved tool configuration.
 * @param slot - the slot whose record to read.
 * @returns the fields worth keeping, empty when the slot has no record.
 */
function clientFieldsOf(config: Config, slot: SlotName): { readonly clientVersion?: string, readonly clientArtifacts?: number } {
  const buildRecord = join(slotPath(config, slot), '.dsh-build', 'client-build-environment.json')
  if (!existsSync(buildRecord)) return {}
  try {
    const parsed = JSON.parse(readFileSync(buildRecord, 'utf8')) as {
      environment?: { DSH_CLIENT_VERSION?: unknown }
      artifacts?: { fileCount?: unknown }
    }
    const version = parsed.environment?.DSH_CLIENT_VERSION
    const count = parsed.artifacts?.fileCount
    return {
      ...typeof version === 'string' ? { clientVersion: version } : {},
      ...typeof count === 'number' ? { clientArtifacts: count } : {},
    }
  } catch {
    return {}
  }
}

/** What one attempt at serving a staged slot concluded. */
export type SwitchAttempt =
  | { readonly kind: 'busy' }
  | {
    readonly kind: 'switched'
    readonly tag: string
    readonly slot: SlotName
    readonly client: { readonly clientVersion?: string, readonly clientArtifacts?: number }
  }
  | { readonly kind: 'failed', readonly tag: string, readonly slot: SlotName, readonly error: string }

/**
 * Serve a staged slot, recording the result, under the layout lock.
 *
 * This is the one implementation of "switch versions": `apply`, its detached worker, and
 * `update` all call it, so the lock, the rollback, and the state record cannot drift apart
 * between callers.
 * @param config - resolved tool configuration.
 * @param slot - the slot to serve.
 * @param tag - the tag that slot is expected to carry.
 * @param noStart - flip the link without touching the server.
 * @returns the outcome; `busy` means another layout action holds the lock.
 */
export async function switchToStagedSlot(
  config: Config,
  slot: SlotName,
  tag: string,
  noStart: boolean,
): Promise<SwitchAttempt> {
  const lock = acquireLock(join(config.root, 'state', 'layout.lock'))
  if (lock === undefined) return { kind: 'busy' }
  try {
    const outcome = await switchTo(config, slot, tag, noStart)
    if (!outcome.ok) {
      const error = outcome.error ?? 'switch failed'
      updateState(statePathOf(config), current => ({ ...current, lastError: error }))
      return { kind: 'failed', tag, slot, error }
    }
    const client = clientFieldsOf(config, slot)
    const record: SlotRecord = { tag, slot, at: new Date().toISOString(), ...client }
    updateState(statePathOf(config), current => withDeployed(current, record))
    return { kind: 'switched', tag, slot, client }
  } finally {
    lock.release()
  }
}

