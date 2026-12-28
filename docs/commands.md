# Commands

Every command accepts `--json` and `--config <path>`. Without `--config`, the configuration is
looked up through `$DSH_UPGRADE_CONFIG`, then the current directory, then the tool's own
directory.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | success |
| `2` | usage error (unknown command or argument, bad value) |
| `3` | needs a human (build in an administrator console, patch conflict, lock held) |
| `4` | environment or probe failure (no configuration, no checkout, missing tool) |
| `5` | reserved for a command that is part of the surface but not implemented |

`update` is the exception to "lock held": when a preparation already holds `state/layout.lock`
it reports `preparing` and exits `0`, because the click got the answer it needed.

## Configuration (`dsh-upgrade.json`)

| Field | Default | Meaning |
|---|---|---|
| `root` | required | directory holding the stable path and the slots |
| `stablePath` | `<root>/deepseek-harness` | link that serves one slot (junction on Windows, symlink elsewhere) |
| `slotsRoot` | `<root>/dsh-slots` | the two checkouts |
| `upstream` | the DSH repository | git URL to follow |
| `gitProxy` | `null` | proxy URL for upstream git (`fetch`, `clone`, `ls-remote`), e.g. `http://127.0.0.1:7897` |
| `tagPattern` | `dsh-v*` | which tags are releases |
| `webPort` | `3080` | port the serving app listens on |
| `smokePort` | `3099` | port a staged version is proven on |
| `manualBuild` | `false` | this machine only builds from an administrator console |
| `buildGateConcurrency` | `1` | gate parallelism for `pnpm run build` |
| `patchFiles` | `[]` | source patches applied to every staged slot |

`gitProxy` is how a launcher click gets a proxy: a `.desktop`/`.lnk` does not inherit variables
exported in an interactive shell, while `check`, `update`, and the watcher all read this one
configuration file. It applies only to upstream git commands on HTTP(S) remotes; setting it with
an SSH, `git://`, or local upstream is a configuration error and every command refuses to load.
It is not used by pnpm: a launcher-spawned `stage` only has the desktop session's
`http_proxy`/`https_proxy` (which may be absent), so run the stage from a shell with the proxy
when the registry also needs it. While it is set, the git child runs
without inherited proxy or `no_proxy` variables, so the shell cannot bypass it; a global
`http.<url>.proxy` and `url.<base>.insteadOf` still outrank this invocation. The URL is passed to
git on its command line: prefer a local proxy without credentials (git's error output is redacted
for the configured URL, but the process list is not). Unset it to return to git's own environment
and configuration.

## Layout and lifecycle

### `init [--root <dir>] [--upstream <url>] [--force]`
Creates the directories, the configuration, and an empty state file. `--force` rewrites an
existing configuration from defaults, which drops a hand-added `gitProxy`; add it back afterwards.

### `status`
Prints versions, slots, staged version, and the last error. `--json`: `{ok, configPath,
stablePath, activeSlot, deployed, staged, lastCheck, lastError, slots}`.

### `check [--no-fetch]`
Fetches tags and compares strictly by semver. `--json`: `{ok, current, latest, newer, candidate,
tags}`. A fetch failure emits the same object with `ok: false`, `newer: false`, `candidate: null`,
`error`, and `proxy: true` when `gitProxy` is configured, then exits `4`; no slot emits
`{ok: false, error, nextAction: "stage"}`. A
candidate is only ever a strictly newer version; a re-tagged or older release is never proposed.

### `stage [--tag <tag>] [--skip-build] [--skip-install] [--force] [--no-fetch] [--resume]`
Prepares the **spare** slot: checkout the tag, rescue uncommitted work, apply patches, install,
build, smoke-test on `smokePort` with an isolated `DSH_HOME`, then record it as staged.

- A prepared slot is reused only when nothing would change: no patch is configured **and** the
  state still records that version in that slot as staged.
- `--tag` must match `tagPattern` and be strictly newer than the deployed version; a
  non-newer tag exits `3` unless `--force` is given. `--force` also skips the reuse shortcut.
- `manualBuild` stops after install, drops the slot's stale build record, writes
  `state/build-request.json`, and exits `3`.
- `--resume` finishes that build: it verifies the slot is still at the requested tag, requires a
  build record newer than the request, runs the smoke test, records the slot, and deletes the
  request.
- `--json` on success: `{ok, tag, slot, smoke, clientVersion, clientArtifacts,
  patches:{applied, alreadyApplied}, nextAction}`. The reuse shortcut emits
  `{ok, tag, slot, alreadyPrepared: true}`; `--resume` emits
  `{ok, resumed: true, tag, slot, smoke, nextAction}`.

### `update [--dry-run] [--no-fetch] [--no-start]`
The launcher's one-click path, and the only command that answers "is there anything to update?".
It never acts silently and never serves a version nobody clicked for.

- **A staged version is recorded** — switch to it through the same path as `apply --wait`, then
  report `switched to <tag>`. A graphical, non-interactive run asks first, because the switch
  restarts the server on `webPort` and drops running sessions; when no dialog toolkit exists it
  exits `3` instead of switching unasked.
- **Nothing is staged** — run `check`, then report exactly one conclusion:
  - `already up to date (<tag>)`, exit `0`;
  - a newer tag — start `stage --tag <tag>` **detached** (output in `logs/stage-<tag>.log`) and
    report `preparing`. A live `state/layout.lock` means one preparation already runs; that is
    reported with its pid instead of spawning a second stage;
  - the fetch failed — if a stage holds the lock, report its `pid` and `unverified` (exit `0`);
    otherwise compare against the tags already fetched, say `(unverified)`, and exit `4`.
    A failed fetch is never reported as "up to date".

`--json` emits one object: `{ok, outcome, ...}` where `outcome` is `current`, `switched`,
`preparing`, `cancelled`, `check-failed`, `usage`, or `environment`. `usage` exits `2`; a missing
configuration, an unreachable upstream (unless a preparation already holds the lock), or a switch
that failed exits `4`; a switch blocked by a held `state/layout.lock`, and a switch that needs
consent no dialog can ask for, exit `3`.
`preparing` with a live lock exits `0`: the click found a preparation already running. `preparing`
carries `tag` and, when a preparation is already running, its `pid`; after a failed fetch `tag` is
`null`, `latest` holds the newest local tag, and the object also carries `unverified: true`, the
`error`, and `proxy: true` when `gitProxy` is configured. `check-failed` adds `proxy: true` when
the failed fetch ran through a configured `gitProxy`. `--dry-run` prints the decision —
including, when it would prepare a tag, the exact argv — without spawning or switching.
`--no-fetch` compares local tags. `--no-start` is passed to the switch and leaves a running
server alone.

### `apply [--wait] [--no-start]`
Flips the stable-path link to the staged slot, stops the old server, starts the new one, and waits
for it to answer. A failed start restores **and restarts** the previous slot, so the service keeps
serving. The slot must still be checked out at the staged tag; otherwise `apply` exits `4` and
records nothing. `--no-start` flips the link and leaves the running server alone.

By default `apply` detaches the switch and returns immediately — exit `0` means *scheduled*.
`--json` (detached): `{ok, detached: true, tag, slot, nextAction: "status"}`. With `--wait`
`--json` reports the outcome: `{ok, tag, slot, started}` or `{ok: false, error, nextAction}`.

### `rollback [--no-start]`
Switches back to the previously deployed slot under the same link rules, in the foreground
under the layout lock. `--json` is the same object `apply --wait` emits.

### `toggle [--yes]` / `start` / `stop`
One-icon control. `toggle` starts when the port is free and stops when it is held; stopping asks
for consent on a terminal (20 s deadline, silence means "keep running"). A desktop launcher has
no terminal: both starting and stopping ask first — on Windows in a native Yes/No message box
(No is the default), on Linux in a dialog provided by the first of zenity, kdialog, yad, or
xmessage on `PATH`. Without a dialog provider it exits `3` and says so. `--yes` skips the
question. `stop` only reports success when the port is actually free.

### `doctor [--fix]`
Probes configuration, Node 24, git, pnpm, both ports, disk space, the stable path, slot
writability, and whether the installed harness sends the gateway's session header itself
(`provider-session-header`; a warning, because the fix is a newer release, not a local setting).
On Windows it also probes PowerShell 7, long paths, and the protection driver; elsewhere it
reports whether a systemd user session answers (also a warning). `--fix` changes one thing: `manualBuild`;
`--json` reports `fixed` (an array) only when the flag was given. On a platform without the
protection-driver probe it prints that there is nothing to fix. Exit `4` when a blocking probe
fails.

### `patch list|verify|add|remove`
- `list [--manifest <path>]` — the catalog merged with `patchFiles`, with notes for a missing
  file, an obsolete patch, or a catalogued patch that is not applied.
- `verify [--all] [--slot a|b] [--manifest <path>]` — checks each patch against a real checkout in
  both directions: `applies`, `applied` (the tree already carries it), `conflict`, `missing`.
  Exit `3` when a *configured* patch needs a human.
- `add <name> | --file <path>` / `remove <name> | --file <path>` — edits only `patchFiles` in the
  raw configuration (unknown keys and path spellings survive, the write is atomic), and compares
  real paths so `.`-segments, short names, and letter case cannot duplicate an entry.

### `shortcuts [--install|--remove]`
Launchers for start/stop and update. On Windows they are hidden `wscript` wrappers written as
UTF-16LE so non-ASCII paths survive (the `.cmd` copies stay ASCII) plus desktop `.lnk` files
carrying the DSH `.ico` icon (copied to `bin\dsh-upgrade.ico`) and a description; on
Linux they are `.desktop` entries in `$XDG_DATA_HOME/applications` (default
`~/.local/share/applications`) with `Icon=` names backed by SVGs installed under
`$XDG_DATA_HOME/icons/hicolor/scalable/apps`. The start/stop entry runs `toggle` without
`--yes`, so it asks before acting. The update entry runs `update` on Linux, so a click always
reports a conclusion; on Windows it stays `apply --wait` and the tray reports the check. There is
no tray entry on Linux because there is no tray.

### `tray [--dry-run]`
Runs the PowerShell 7 tray companion (Windows). `--dry-run` prints the exact command, which is
the fastest way to see why a launcher does nothing; it is a Windows-only path. On Linux `tray`
exits `3` and points at `shortcuts` and `toggle`: the capability is absent, and a companion that
silently does nothing would be worse.

### `task install|remove|status|run [--interval <min>] [--s4u] [--dry-run] [--name <task>]`
The watcher. `install` registers a periodic job (default `DshUpstreamUpgrade`, every 20 minutes,
minimum 5); `status` reports what is registered; `run` performs one pass: `check`, then `stage`
when a newer tag exists. It never applies.

- **Windows** — a hidden `wscript` wrapper in Task Scheduler. `status` reads the cmdlet objects
  rather than localized `schtasks` text. `--s4u` runs whether or not the account is logged on.
- **Linux** — `$XDG_CONFIG_HOME/systemd/user/<name>.{service,timer}` (default
  `~/.config/systemd/user`), enabled with `systemctl --user enable --now`. `status --json`
  reports `installed`, `state`, `subState`, `lastRun`/`nextRun` (ISO 8601), `lastResult` (the
  service's exit status, `null` before the first run), `logonType: "systemd-user"`,
  `intervalMinutes`, and `unit` (the timer's path). `--s4u` is rejected with exit `2`;
  `--dry-run --json` returns `serviceUnitText`, `timerUnitText`, `unit`, `environment`, and
  `registration` without writing anything. The unit pins the installing shell's `PATH` and any
  proxy variables (`http_proxy`, `https_proxy`, `all_proxy`, `no_proxy`, upper or lower case), so
  pnpm and git behave the way they did in that shell. A configured `gitProxy` needs no unit
  environment and applies to upstream git; the pinned variables still cover pnpm. In text mode
  `install` warns when neither a pinned proxy nor `gitProxy` exists, and separately when `gitProxy`
  covers git but pnpm has no proxy in that shell (`--json` has no warning field).
- Both platforms write `logs/watch.log`, one line per pass; each line starts with the pass
  instant in local time with its numeric UTC offset (e.g. `2026-12-25T11:14:34.615+08:00`).

### `log [--tail <n>] [--file <name|path>] [--list]`
Prints the tail of a log file (default: the newest, 40 lines) or lists what exists.
`--list` shows modification times in local time with their numeric UTC offset; its `--json`
payload keeps `modified` as UTC ISO 8601 (`Z`), as do the timestamps in the state file.

### `version`
Prints the tool version; `--version` does the same.
