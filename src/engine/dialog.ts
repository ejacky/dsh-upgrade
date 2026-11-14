/**
 * Desktop dialogs for commands a launcher starts without a terminal.
 *
 * A `.desktop` entry runs with `Terminal=false`, so a command that needs consent or has to
 * report a conclusion has no other surface than a toolkit dialog. There is no dependency to
 * bundle: the first of zenity, kdialog, yad, or xmessage on `PATH` is used, and `undefined`
 * from a question means none is installed, which the caller must report rather than guess.
 *
 * @module dsh-upgrade/engine/dialog
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { join } from 'node:path'

/** Window title shared by every dialog, so one toolkit's window can be recognized. */
const DIALOG_TITLE = 'DeepSeek Harness'

/**
 * Whether a graphical session is available to answer a dialog.
 * @returns `true` when `DISPLAY` or `WAYLAND_DISPLAY` names a session.
 */
export function hasDisplay(): boolean {
  const display = process.env['DISPLAY']
  const wayland = process.env['WAYLAND_DISPLAY']
  return (display !== undefined && display !== '') || (wayland !== undefined && wayland !== '')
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
