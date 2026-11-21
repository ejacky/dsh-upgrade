/**
 * Asynchronous CLI invocation and sanitized environments for tests.
 *
 * A test that hosts a recording HTTP proxy cannot use `spawnSync`: the blocked test process
 * could never answer the child that is waiting for that proxy.
 *
 * @module dsh-upgrade/tests/helpers/cli
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'

/** The real entry point, resolved from this helper's directory. */
export const cliPath = join(import.meta.dirname, '..', '..', 'src', 'cli.ts')

/** What one CLI run produced. */
export interface CliResult {
  /** Exit code, or `-1` when the child could not start. */
  readonly status: number
  /** Captured stdout. */
  readonly stdout: string
  /** Captured stderr. */
  readonly stderr: string
}

/**
 * Run the CLI without blocking the test process.
 * @param args - CLI arguments.
 * @param cwd - fixture root.
 * @param env - the complete environment for the child.
 * @returns the exit code and captured streams.
 */
export async function runAsync(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<CliResult> {
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
  const kill = setTimeout(() => { child.kill('SIGKILL') }, 60_000)
  try {
    const status = await new Promise<number>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code: number | null) => resolve(code ?? -1))
    })
    return {
      status,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }
  } finally {
    clearTimeout(kill)
  }
}

/**
 * The parent's environment without proxy, bypass, or inherited config overrides.
 *
 * `DSH_UPGRADE_CONFIG` is removed on purpose: a developer shell that exports it would otherwise
 * point a fixture at the real machine configuration.
 * @param extra - variables the test needs on top.
 * @returns an environment that cannot reach a real proxy or the real layout by inheritance.
 */
export function proxyFreeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^(https?|all|no)_proxy$/i.test(key)) continue
    if (key === 'DSH_UPGRADE_CONFIG') continue
    env[key] = value
  }
  return { ...env, ...extra }
}
