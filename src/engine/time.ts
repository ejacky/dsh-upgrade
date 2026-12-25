/**
 * Local-time formatting for the lines this tool writes for people.
 *
 * Watcher and log-listing timestamps carry the machine's numeric UTC offset (`+08:00`,
 * `-04:00`) so a reader sees both the local wall time and the exact instant. State files and
 * JSON payloads stay on UTC `Z`: programs consume those, and their format is a compatibility
 * promise.
 *
 * @module dsh-upgrade/engine/time
 */

/**
 * Render an instant as ISO 8601 in the process's local time zone, with its numeric offset.
 *
 * The offset is taken for that date (not for today), so daylight-saving zones get the offset
 * that was actually in force at the instant. UTC renders as `+00:00`, not `Z`, so every line
 * written by a machine has the same `±HH:MM` shape.
 * @param date - instant to render; defaults to now.
 * @returns local ISO 8601 text such as `2026-12-25T11:14:34.615+08:00`.
 * @throws when `date` is invalid.
 */
export function formatLocalIso(date: Date = new Date()): string {
  if (Number.isNaN(date.getTime())) throw new RangeError('formatLocalIso: invalid Date')
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset < 0 ? '-' : '+'
  const magnitude = Math.abs(offset)
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(magnitude / 60))}:${pad(magnitude % 60)}`
}
