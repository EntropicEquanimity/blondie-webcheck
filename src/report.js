import { BRIEF_ITEMS, cut, shortList } from './findings.js';
import { LOG_LINES } from './watch.js';

/** @typedef {import('./check.js').Result} Result */

const ORDER = ['fail', 'warn', 'skip', 'ok'];
const LABELS = { fail: 'FAIL', warn: 'WARN', skip: 'SKIP', ok: 'ok' };
// Caps, so that one finding or a noisy game cannot crowd out the rest.
const TEXT_LENGTH = 800;
const JSON_TEXT_LENGTH = 20_000;
const NAME_LENGTH = 100;
const JSON_LOG_LINES = 50;

// Terminal escape sequences: titles and the like (OSC), colours and cursor moves (CSI), and the rest.
const ESCAPES = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n\r]{0,200}(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b./g;
// Control characters, line breaks, and the marks that reorder text on screen.
const CONTROLS = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

/** Text from a game, made safe to show: one line, with no escape codes. */
export const clean = (text) => String(text).replace(ESCAPES, '').replace(CONTROLS, ' ');

/** @param {Result} result @returns {0|1} */
export const exitCode = ({ findings }) => (findings.some((finding) => finding.level === 'fail') ? 1 : 0);

const textOf = (finding) => cut(clean(finding.brief ?? finding.text), TEXT_LENGTH);
const lineOf = (finding, text) => `${LABELS[finding.level]} ${clean(finding.id)}: ${text}`;

function cappedLog(log) {
  if (log.length <= JSON_LOG_LINES) return log;
  // A full record stopped taking lines, so there may have been more.
  const more = `${log.length - JSON_LOG_LINES}${log.length >= LOG_LINES ? ' or more' : ''} lines left out`;
  return [...log.slice(0, JSON_LOG_LINES), more];
}

/** @param {Result} result */
export function formatJson(result) {
  // Every item of a list is in text, so the shorter forms for the report are left out.
  const findings = result.findings.map(({ brief, list, ...finding }) => ({
    ...finding,
    text: cut(clean(finding.text), JSON_TEXT_LENGTH),
  }));
  const capped = { ...result, findings, log: cappedLog(result.log) };
  return JSON.stringify(capped, (key, value) => (typeof value === 'string' ? clean(value) : value));
}

function screenshots(shots) {
  if (!shots.length) return [];
  // One folder holds them all, so it is named once. Both separators: the path may be from Windows.
  const [, folder, separator] = /^(.*)([\\/])[^\\/]*$/.exec(shots[0].file) ?? [undefined, '.', '/'];
  const names = shots.map(({ file }) => file.slice(folder.length + separator.length));
  return [`Screenshots in ${clean(folder)}: ${names.map(clean).join(', ')}`];
}

const leftOut = (count, hint) => `more_available: ${count} more findings did not fit. ${hint}`;

/** Gives the room left to the lists, one name each in turn, those of FAILs first. */
function lengthen(lines, findings, room) {
  for (const level of ORDER) {
    const lists = findings.flatMap((finding, index) =>
      finding.level === level && finding.list ? [{ finding, index, count: BRIEF_ITEMS }] : [],
    );
    for (let grew = true; grew; ) {
      grew = false;
      for (const each of lists) {
        const { finding, index, count } = each;
        if (count >= finding.list.names.length) continue;
        const line = lineOf(finding, clean(shortList(finding.list, count + 1)));
        const added = line.length - lines[index].length;
        if (added > room) continue;
        lines[index] = line;
        room -= added;
        each.count++;
        grew = true;
      }
    }
  }
}

/**
 * The counts, then one line for each finding with the worst first, then where the pictures are.
 * Every finding first gets its short form, and room that is left goes to longer lists. Lines that do not fit
 * in maxChars are left out whole and counted.
 * @param {Result} result
 * @param {number} [maxChars]
 * @param {string} [hint] how this caller can get at what was left out
 * @returns {string}
 */
export function formatReport(result, maxChars = 6000, hint = 'Fix these and check again to see the rest.') {
  const counts = ORDER.map(
    (level) => `${result.findings.filter((finding) => finding.level === level).length} ${LABELS[level]}`,
  );
  const head = `${cut(clean(result.name), NAME_LENGTH)}: ${counts.join(', ')} in ${result.seconds} s`;
  const findings = ORDER.flatMap((level) => result.findings.filter((finding) => finding.level === level));
  const lines = findings.map((finding) => lineOf(finding, textOf(finding)));
  const tail = screenshots(result.shots);
  const whole = [head, ...lines, ...tail].join('\n');
  if (whole.length <= maxChars) {
    lengthen(lines, findings, maxChars - whole.length);
    return [head, ...lines, ...tail].join('\n');
  }
  let room = maxChars - [head, ...tail, leftOut(lines.length, hint)].join('\n').length;
  const kept = [];
  for (const line of lines) {
    if (line.length + 1 > room) continue;
    kept.push(line);
    room -= line.length + 1;
  }
  return [head, ...kept, ...tail, leftOut(lines.length - kept.length, hint)].join('\n');
}
