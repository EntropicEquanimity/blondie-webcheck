/** @typedef {import('./build.js').Finding} Finding */

const LINE_LENGTH = 300;
const NAMED = 5;
// Of a listed finding, how many the report names.
export const BRIEF_ITEMS = 3;

export const HINTS = [
  {
    id: 'hint-shared-array-buffer',
    pattern: /SharedArrayBuffer/,
    advice: "The game needs SharedArrayBuffer: turn on SharedArrayBuffer support in itch.io's embed options.",
  },
  {
    id: 'hint-unity-compression',
    pattern: /Unable to parse \S+\.(br|gz)!|still (brotli|gzip)-compressed|(brotli|gzip)-compressed data without|compression was misconfigured/,
    advice:
      'Unity could not read its compressed files. Turn on Decompression Fallback in Player Settings, or build with compression disabled.',
  },
  {
    id: 'hint-wasm-type',
    pattern: /Incorrect response MIME type|"Content-Type" configured incorrectly|"Content-Encoding" HTTP header is incorr/,
    advice:
      'The .wasm file was not accepted as application/wasm. Upload the Unity build as exported, without renaming its files.',
  },
];

// Games that carry on without SharedArrayBuffer say so too, often as an error. So only what shows that the
// game stopped counts: an uncaught error about it, or in the console Godot 4's web shell giving up and
// Chrome refusing an Emscripten build's threads.
const ABOUT_SHARED = /SharedArrayBuffer|cross[- ]?origin[- ]?isolat/i;
const GAVE_UP = [
  /features required to run Godot projects[\s\S]*missing[\s\S]*(SharedArrayBuffer|Cross-Origin Isolation)/,
  /SharedArrayBuffer transfer requires/,
];

/** Whether an error is about SharedArrayBuffer or the isolation that gives it. */
export const aboutShared = (text) => ABOUT_SHARED.test(text);

/** Whether an error, `uncaught` or written to the console, shows that the game stopped for want of it. */
export const stoppedForShared = (text, uncaught) =>
  uncaught ? aboutShared(text) : GAVE_UP.some((pattern) => pattern.test(text));

/** Why a game that said so is not judged. */
export const needsShared = (said) =>
  `the game needs SharedArrayBuffer (it said: ${cut(said.replace(/\s+/g, ' '), 150)}). itch.io has an option for it, ` +
  'SharedArrayBuffer support, which this tool does not imitate.';

const MISSES = [
  ['case', 'fail', 'path-case', 'file', 'with the wrong letter case (itch.io file names are case-sensitive)'],
  ['absolute', 'fail', 'path-absolute', 'path', 'starting with / (these do not work on itch.io; make them relative)'],
  ['outside', 'fail', 'path-outside', 'path', 'climbing out of the game folder (these do not work on itch.io)'],
  ['missing', 'warn', 'path-missing', 'file', 'asked for but not in the build (fine if optional)'],
];

export const cut = (text, length = LINE_LENGTH) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

/** A long file name cut in the middle, so that the words round it survive; its end says the most. */
export const short = (name, length = 100) =>
  name.length > length ? `${name.slice(0, 40)}…${name.slice(41 - length)}` : name;

export const counted = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;

/** A list's first `count` names, long ones shortened, and how many more there are. */
export function shortList({ label, names, separator }, count = BRIEF_ITEMS) {
  const shown = names.slice(0, count);
  if (names.length > count) shown.push(`and ${names.length - count} more`);
  return `${label}: ${shown.join(separator)}`;
}

/**
 * A finding about several things, whose label starts with their count. `text` names every one of them;
 * `brief` the first few, with long names shortened; `list` lets the report name as many as it has room for.
 * @param {(item: any, shorten: (name: string) => string) => string} [name] one item, in words
 * @returns {Finding}
 */
export function listed(level, id, label, items, { separator = '; ', name = (item, shorten) => shorten(item) } = {}) {
  const all = items.map((item) => name(item, (whole) => whole));
  const list = { label, names: items.map((item) => name(item, short)), separator };
  return { level, id, text: `${label}: ${all.join(separator)}`, brief: shortList(list), list };
}

/** Names the first few and counts the rest. */
export function some(items, named = NAMED) {
  const rest = items.length - named;
  return items.slice(0, named).join('; ') + (rest > 0 ? `; and ${rest} more` : '');
}

/** @returns {Finding[]} */
export function errorFindings({ pageErrors, consoleErrors, hints }) {
  const findings = [];
  // Error messages are cut where they are recorded, and are not shortened again in the middle.
  const name = ([text, times]) => (times > 1 ? `${text} (x${times})` : text);
  const grouped = (level, id, noun, where, errors) => {
    if (errors.size) findings.push(listed(level, id, `${counted(errors.size, noun)}${where}`, [...errors], { name }));
  };
  // itch.io has an option for SharedArrayBuffer that is not imitated here, so an error for want of it is
  // no sure fault of the game.
  const errors = [...pageErrors];
  const own = new Map(errors.filter(([text]) => !aboutShared(text)));
  const shared = new Map(errors.filter(([text]) => aboutShared(text)));
  grouped('fail', 'page-error', 'uncaught error', '', own);
  grouped('warn', 'page-error', 'uncaught error', ' about SharedArrayBuffer', shared);
  grouped('warn', 'console-error', 'error', ' logged to the console', consoleErrors);
  for (const { id, advice } of hints) findings.push({ level: 'warn', id, text: advice });
  return findings;
}

/** @returns {Finding[]} */
export function requestFindings({ insecure, external }) {
  const findings = [];
  if (insecure.size) {
    const label = `${counted(insecure.size, 'host')} asked over insecure http or ws, which an https page like itch.io's blocks`;
    findings.push(listed('fail', 'insecure-request', label, [...insecure]));
  }
  if (external.size) {
    const label = `${counted(external.size, 'other host')} asked, which must be up and allow itch.io`;
    findings.push(listed('warn', 'external-request', label, [...external]));
  }
  return findings;
}

/** @returns {Finding[]} what the local servers saw */
export function siteFindings({ misses, errors }) {
  const findings = [];
  const name = ({ path, actual }, shorten) =>
    actual ? `${shorten(path)} (the file is ${shorten(actual)})` : shorten(path);
  for (const [kind, level, id, noun, rest] of MISSES) {
    const found = misses.filter((miss) => miss.kind === kind);
    if (found.length) findings.push(listed(level, id, `${counted(found.length, noun)} ${rest}`, found, { name }));
  }
  if (errors.length) {
    const label =
      `This tool's own server failed on ${counted(errors.length, 'request')}, so results may be incomplete. ` +
      'Not a fault in the game';
    const failed = ({ path, message }) => cut(`${path}: ${message}`, 200);
    findings.push(listed('skip', 'checker-error', label, errors, { name: failed }));
  }
  return findings;
}
