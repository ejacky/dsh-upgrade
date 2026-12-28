/**
 * Desktop dialogs for commands a launcher starts without a terminal.
 *
 * A `.desktop` entry runs with `Terminal=false`, so a command that needs consent or has to
 * report a conclusion has no other surface than a toolkit dialog. There is no dependency to
 * bundle: the first of zenity, kdialog, yad, or xmessage on `PATH` is used, and `undefined`
 * from a question means none is installed, which the caller must report rather than guess.
 * Windows uses the native `MessageBox` through PowerShell instead of a toolkit on `PATH`.
 *
 * @module dsh-upgrade/engine/dialog
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { join } from 'node:path'

/** Window title shared by every dialog, so one toolkit's window can be recognized. */
const DIALOG_TITLE = 'DeepSeek Harness'

/**
 * PowerShell that shows one native Windows `MessageBox` and reports the answer on stdout.
 *
 * The question has Yes/No buttons with No as the default (and closing the window means No);
 * informational messages have a single OK. The text travels in environment variables so it
 * cannot be parsed as PowerShell code.
 */
const WINDOWS_DIALOG_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
  "$isQuestion = $env:DSH_UPGRADE_DIALOG_KIND -eq 'question'",
  '$buttons = if ($isQuestion) { [System.Windows.Forms.MessageBoxButtons]::YesNo } else { [System.Windows.Forms.MessageBoxButtons]::OK }',
  '$icon = if ($isQuestion) { [System.Windows.Forms.MessageBoxIcon]::Question } else { [System.Windows.Forms.MessageBoxIcon]::Information }',
  '$default = if ($isQuestion) { [System.Windows.Forms.MessageBoxDefaultButton]::Button2 } else { [System.Windows.Forms.MessageBoxDefaultButton]::Button1 }',
  '$answer = [System.Windows.Forms.MessageBox]::Show($env:DSH_UPGRADE_DIALOG_MESSAGE, $env:DSH_UPGRADE_DIALOG_TITLE, $buttons, $icon, $default)',
  'if ($isQuestion) {',
  "  if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) { [Console]::Out.Write('yes') } else { [Console]::Out.Write('no') }",
  "} else { [Console]::Out.Write('ok') }",
].join('\n')

/**
 * The PowerShell program behind the Windows desktop dialogs.
 *
 * Kept as a named export so the script can be syntax-checked without showing a window.
 * @returns PowerShell source using the `DSH_UPGRADE_DIALOG_*` environment variables.
 */
export function windowsDialogScript(): string {
  return WINDOWS_DIALOG_SCRIPT
}

/**
 * Whether a graphical session is available to answer a dialog.
 * @returns `true` on Windows (where the native MessageBox is available), or when `DISPLAY` or
 *   `WAYLAND_DISPLAY` names a session on POSIX.
 */
export function hasDisplay(): boolean {
  if (process.platform === 'win32') return true
  const display = process.env['DISPLAY']
  const wayland = process.env['WAYLAND_DISPLAY']
  return (display !== undefined && display !== '') || (wayland !== undefined && wayland !== '')
}

/**
 * Show a Windows message box in a child PowerShell and read its answer.
 * @param kind - `question` for Yes/No (default No), `info` for a single OK.
 * @param message - sentence shown in the dialog.
 * @returns `yes`, `no`, or `ok`; `undefined` when no PowerShell could show the dialog.
 */
function windowsDialog(kind: 'question' | 'info', message: string): string | undefined {
  const env = {
    ...process.env,
    DSH_UPGRADE_DIALOG_KIND: kind,
    DSH_UPGRADE_DIALOG_MESSAGE: message,
    DSH_UPGRADE_DIALOG_TITLE: DIALOG_TITLE,
  }
  for (const host of ['pwsh', 'powershell.exe']) {
    const result = spawnSync(host, ['-NoProfile', '-NonInteractive', '-Sta', '-Command', WINDOWS_DIALOG_SCRIPT], {
      encoding: 'utf8',
      windowsHide: true,
      env,
    })
    if (result.error !== undefined || result.status !== 0) continue
    const answer = result.stdout.trim().toLowerCase()
    if (answer !== '') return answer
  }
  return undefined
}

/**
 * Find an executable on `PATH`.
 * @param name - executable name.
 * @returns its absolute path, or `undefined` when it is not there.
 */
export function findExecutable(name: string): string | undefined {
  const path = process.env['PATH']
  if (path === undefined) return undefined
  for (const directory of path.split(':')) {
    if (directory === '') continue
    const candidate = join(directory, name)
    try {
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // Not in this directory; keep looking.
    }
  }
  return undefined
}

/**
 * Ask a yes/no question in a desktop dialog.
 *
 * A POSIX launcher starts with no terminal, so this is the only way to honour "ask before
 * acting". The first toolkit present is used; `undefined` means none is installed and the
 * caller must refuse rather than guess.
 * @param question - the sentence shown to the person.
 * @returns `true` for yes, `false` for no, `undefined` when no dialog tool exists.
 */
export function guiQuestion(question: string): boolean | undefined {
  if (process.platform === 'win32') {
    const answer = windowsDialog('question', question)
    return answer === undefined ? undefined : answer === 'yes'
  }
  const dialogs: readonly { readonly file: string, readonly args: readonly string[] }[] = [
    { file: 'zenity', args: ['--question', `--title=${DIALOG_TITLE}`, `--text=${question}`] },
    { file: 'kdialog', args: ['--title', DIALOG_TITLE, '--yesno', question] },
    { file: 'yad', args: [`--title=${DIALOG_TITLE}`, `--text=${question}`, '--button=No:1', '--button=Yes:0'] },
    { file: 'xmessage', args: ['-center', '-title', DIALOG_TITLE, '-buttons', 'No:1,Yes:0', '-default', 'No', question] },
  ]
  for (const dialog of dialogs) {
    if (findExecutable(dialog.file) === undefined) continue
    const result = spawnSync(dialog.file, [...dialog.args], { stdio: 'ignore' })
    if (result.error === undefined) return result.status === 0
  }
  return undefined
}

/**
 * Report a conclusion in a desktop dialog.
 *
 * Unlike {@link guiQuestion} there is nothing to decide: the dialog only has to be seen, so a
 * dismissed window still counts as shown.
 * @param message - the sentence shown to the person.
 * @returns `true` when a toolkit displayed it, `false` when none is installed.
 */
export function guiInfo(message: string): boolean {
  if (process.platform === 'win32') return windowsDialog('info', message) === 'ok'
  const dialogs: readonly { readonly file: string, readonly args: readonly string[] }[] = [
    { file: 'zenity', args: ['--info', `--title=${DIALOG_TITLE}`, `--text=${message}`] },
    { file: 'kdialog', args: ['--title', DIALOG_TITLE, '--msgbox', message] },
    { file: 'yad', args: [`--title=${DIALOG_TITLE}`, `--text=${message}`, '--button=OK:0'] },
    { file: 'xmessage', args: ['-center', '-title', DIALOG_TITLE, '-buttons', 'OK:0', message] },
  ]
  for (const dialog of dialogs) {
    if (findExecutable(dialog.file) === undefined) continue
    const result = spawnSync(dialog.file, [...dialog.args], { stdio: 'ignore' })
    if (result.error === undefined) return true
  }
  return false
}
