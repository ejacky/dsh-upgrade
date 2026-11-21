/**
 * What the upstream has, compared with what is deployed.
 *
 * `check` and `update` must agree on "is there a newer tag", so the comparison lives here
 * rather than in either command. The `git fetch` is a side effect on the repository, not on
 * the upgrade state: the caller records `lastCheck`/`lastError`, because `update` needs a
 * fetched and a local verdict from the same pass.
 *
 * @module dsh-upgrade/engine/upstream
 */
import { fetchTags, listTags, tagAtHead } from './git.ts'
import { compareVersions, newestTag, parseTag } from './semver.ts'
import { activeSlot, slotExists, slotPath, SLOT_NAMES } from './slots.ts'
import { readState, statePathOf } from './state.ts'
import type { Config } from './config.ts'

/**
 * The repository the slots live in: the serving slot, else any existing slot.
 * @param config - resolved tool configuration.
 */
function repositoryOf(config: Config): string | undefined {
  const active = activeSlot(config)
  if (active !== undefined && slotExists(config, active)) return slotPath(config, active)
  for (const name of SLOT_NAMES) {
    if (slotExists(config, name)) return slotPath(config, name)
  }
  return undefined
}

/** One upstream inspection: the newest matching tag, and how far the check got. */
export interface UpstreamInspection {
  /** The tag the serving slot, or the last recorded deployment, carries. */
  readonly current: string | undefined
  /** The newest tag matching the configured pattern. */
  readonly latest: string | undefined
  /** Whether {@link latest} is strictly newer than {@link current}. */
  readonly newer: boolean
  /** Matching tags, as git lists them (newest first). */
  readonly tags: readonly string[]
  /** Why the fetch failed, when it did; the tags are then only as fresh as the last fetch. */
  readonly fetchError: string | undefined
  /** `false` when no slot checkout exists, so no tag can be read at all. */
  readonly hasRepo: boolean
}

/**
 * Compare the configured upstream with what is deployed.
 *
 * Reads only, apart from the `git fetch` itself: the caller records `lastCheck`/`lastError`,
 * because `update` needs a fetched and a local verdict for the same pass and neither may have
 * its bookkeeping overwritten by the other's.
 * @param config - resolved tool configuration.
 * @param fetch - whether to fetch tags before comparing.
 * @returns the inspection; `hasRepo` is `false` when there is no slot to read tags from.
 */
export function inspectUpstream(config: Config, fetch: boolean): UpstreamInspection {
  const repo = repositoryOf(config)
  if (repo === undefined) {
    return { current: undefined, latest: undefined, newer: false, tags: [], fetchError: undefined, hasRepo: false }
  }
  const state = readState(statePathOf(config))
  const fetched = fetch ? fetchTags(repo, config.upstream, config.gitProxy) : { ok: true, stdout: '', stderr: '' }
  const tags = listTags(repo, config.tagPattern)
  const active = activeSlot(config)
  const current = state.deployed?.tag ?? (active === undefined ? undefined : tagAtHead(slotPath(config, active)))
  const newest = newestTag(tags, config.tagPattern)
  const latest = newest?.tag
  const currentVersion = current === undefined ? undefined : parseTag(current, config.tagPattern)
  const newer = newest !== undefined && (currentVersion === undefined || compareVersions(newest, currentVersion) > 0)
  return {
    current,
    latest,
    newer,
    tags,
    fetchError: fetched.ok ? undefined : fetched.stderr.trim(),
    hasRepo: true,
  }
}

