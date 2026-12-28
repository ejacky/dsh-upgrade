/**
 * Windows desktop dialogs: the Yes/No question and the informational message.
 *
 * Showing a real modal message box would block CI, so these tests check the generated
 * PowerShell contract (buttons, default answer, output tokens) and that it parses cleanly.
 *
 * @module dsh-upgrade/tests/dialog
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { windowsDialogScript } from '../src/engine/dialog.ts'
import { skipUnlessWindows } from './helpers/platform.ts'

test('the Windows dialog asks Yes/No with No as the default and reports the answer', () => {
  const script = windowsDialogScript()
  for (const needle of [
    'System.Windows.Forms.MessageBox',
    'MessageBoxButtons]::YesNo',
    'MessageBoxButtons]::OK',
    'MessageBoxIcon]::Question',
    'MessageBoxIcon]::Information',
    'MessageBoxDefaultButton]::Button2',
    '$env:DSH_UPGRADE_DIALOG_MESSAGE',
    '$env:DSH_UPGRADE_DIALOG_TITLE',
    "Out.Write('yes')",
    "Out.Write('no')",
    "Out.Write('ok')",
  ]) {
    assert.ok(script.includes(needle), `the dialog script must contain ${needle}`)
  }
})

test('the Windows dialog script parses as PowerShell', (context) => {
  if (skipUnlessWindows(context, 'PowerShell is the Windows dialog host')) return
  const parser = [
    '$tokens = $null; $errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }',
  ].join('; ')
  const parsed = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', parser], {
    input: windowsDialogScript(),
    encoding: 'utf8',
  })
  assert.equal(parsed.error, undefined, String(parsed.error))
  assert.equal(parsed.status, 0, parsed.stderr)
})
