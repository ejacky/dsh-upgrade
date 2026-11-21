/**
 * Thin, synchronous git access.
 *
 * The engine runs one git operation at a time and needs its exit status, never streaming
 * output, so a synchronous runner keeps the state machine linear and easy to reason about.
 *
 * @module dsh-upgrade/engine/git
 */
import { execFileSync } from 'node:child_process'

/** Upper bound for one git command; a stalled network fetch must fail, not hold the timer. */
const GIT_TIMEOUT_MS = Number(process.env['DSH_UPGRADE_GIT_TIMEOUT_MS'] ?? 10 * 60 * 1000)

/** Outcome of one git invocation. */
export interface GitResult {
  /** Whether git exited 0. */
  readonly ok: boolean
  /** Captured stdout. */
  readonly stdout: string
  /** Captured stderr, or the spawn error message. */
  readonly stderr: string
}

/** Variables git's HTTP transport consults for a proxy or a bypass. */
const PROXY_VARIABLES = /^(https?|all|no)_proxy$/i

/**
 * Build the argv for one git invocation.
 *
 * The proxy is passed as `-c http.proxy=<url>` before the subcommand, so it applies to this
 * invocation only and never to the operator's global git configuration.
 * @param args - arguments after the executable.
 * @param proxy - configured proxy URL, or `null` to leave git's own resolution alone.
 * @returns the argv to spawn.
 */
export function gitArgs(args: readonly string[], proxy: string | null): string[] {
  return proxy === null ? [...args] : ['-c', `http.proxy=${proxy}`, ...args]
}

/**
 * The environment for a proxied git invocation.
 *
 * `no_proxy` can bypass an explicit `http.proxy`; the other proxy variables are cleared for
 * determinism, because an ambient value would otherwise make a failure depend on the caller's
 * shell. Only git is affected; pnpm keeps the parent environment.
 * @returns a copy of the parent environment without proxy variables.
 */
function proxiedEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !PROXY_VARIABLES.test(key)) env[key] = value
  }
  return env
}

/**
 * Remove the configured proxy URL from text git produced.
 *
 * The URL may carry credentials, and git echoes it in some failures (an invalid proxy URL, for
 * example). Every failure path writes git's output into state, JSON, or a log, so the URL is
 * replaced at the source.
 * @param text - output to sanitize.
 * @param proxy - the configured proxy URL, or `null`.
 * @returns the text with the proxy URL replaced by `<gitProxy>`.
 */
export function redactProxy(text: string, proxy: string | null): string {
  if (proxy === null || text === '') return text
  const forms = new Set<string>([proxy])
  try {
    const url = new URL(proxy)
    forms.add(url.toString())
    forms.add(url.href)
    if (url.username !== '' || url.password !== '') {
      forms.add(`${url.username}:${url.password}@${url.host}`)
      forms.add(`${url.username}@${url.host}`)
    }
  } catch {
    // PROXY() rejected an unparseable value already; the raw form above is still redacted.
  }
  let redacted = text
  for (const form of forms) {
    if (form !== '') redacted = redacted.split(form).join('<gitProxy>')
  }
  return redacted
}

/**
 * Name a configured proxy when a fetch fails, so a dialog reader knows which knob to turn.
 * @param proxy - the configured proxy URL, or `null`.
 * @returns one parenthetical sentence, or the empty string.
 */
export function gitProxyHint(proxy: string | null): string {
  return proxy === null ? '' : ' (gitProxy is configured; unset it to try a direct connection)'
}

/**
 * Run git in a repository directory.
 *
 * Every call that may reach the network must pass the configured proxy; local commands leave it
 * `null` so they keep behaving exactly as they did before `gitProxy` existed.
 * @param args - arguments after the executable.
 * @param cwd - directory to run in.
 * @param proxy - configured proxy URL, or `null` to inherit git's environment and config.
 * @returns the captured result; never throws.
 */
export function git(args: readonly string[], cwd: string, proxy: string | null = null): GitResult {
  try {
    const stdout = execFileSync('git', gitArgs(args, proxy), {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
      ...proxy === null ? {} : { env: proxiedEnvironment() },
    })
    return { ok: true, stdout, stderr: '' }
  } catch (error) {
    const failure = error as { stdout?: unknown, stderr?: unknown, message?: string }
    const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
    const stderr = typeof failure.stderr === 'string' && failure.stderr !== '' ? failure.stderr : (failure.message ?? 'git failed')
    return { ok: false, stdout: redactProxy(stdout, proxy), stderr: redactProxy(stderr, proxy) }
  }
}

/**
 * Fetch upstream tags into the repository.
 * @param repo - any worktree of the repository.
 * @param upstream - the git URL to fetch from.
 * @param proxy - configured proxy URL, or `null`.
 */
export function fetchTags(repo: string, upstream: string, proxy: string | null): GitResult {
  return git(['fetch', '--tags', '--prune', '--quiet', upstream], repo, proxy)
}

/**
 * List tags, newest by semver where parseable (git's own order is lexicographic).
 * @param repo - any worktree of the repository.
 * @param pattern - optional glob passed to `git tag --list`.
 */
export function listTags(repo: string, pattern?: string): string[] {
  const result = git(pattern === undefined ? ['tag', '--list'] : ['tag', '--list', pattern], repo)
  if (!result.ok) return []
  return result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
}

/** Tags a remote listed, plus why the listing failed when it did. */
export interface RemoteTagList {
  /** Matching tags, in the order git printed them. */
  readonly tags: readonly string[]
  /** Why the listing failed, when it did; empty when git printed nothing. */
  readonly error?: string
}

/**
 * List tags on a remote without a local repository.
 * @param upstream - git URL.
 * @param cwd - directory to run git in.
 * @param proxy - configured proxy URL, or `null`.
 * @returns the tags and, on failure, the error that explains it.
 */
export function lsRemoteTags(upstream: string, cwd: string, proxy: string | null): RemoteTagList {
  const result = git(['ls-remote', '--tags', '--refs', upstream], cwd, proxy)
  if (!result.ok) return { tags: [], error: result.stderr.trim() }
  return {
    tags: result.stdout
      .split(/\r?\n/)
      .map(line => /refs\/tags\/(.+)$/.exec(line.trim())?.[1])
      .filter((tag): tag is string => tag !== undefined && tag !== ''),
  }
}

/**
 * Every tag that points at the checkout's HEAD.
 *
 * Several tags can name one commit (a re-tagged release, or a test fixture), so a caller
 * asking "is this tree at X" must look at the whole list, not at the first tag.
 * @param slotPath - the slot's directory.
 */
export function tagsAtHead(slotPath: string): string[] {
  const result = git(['tag', '--points-at', 'HEAD'], slotPath)
  if (!result.ok) return []
  return result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
}

/**
 * The tag a checkout points at, if any.
 * @param slotPath - the slot's directory.
 */
export function tagAtHead(slotPath: string): string | undefined {
  return tagsAtHead(slotPath)[0]
}

