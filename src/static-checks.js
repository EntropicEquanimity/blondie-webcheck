import { counted, listed } from './findings.js';

/** @typedef {import('./build.js').Build} Build */
/** @typedef {import('./build.js').Finding} Finding */

// itch.io's HTML5 limits, with 1 MB = 1,000,000 bytes.
const MAX_FILES = 1000;
const MAX_TOTAL = 500_000_000;
const MAX_FILE = 200_000_000;
const MAX_PATH = 240;

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

const list = (id, label, items, name) => listed('fail', id, label, items, { separator: ', ', name });

function noIndex(upload) {
  const found = upload
    .map((file) => file.path)
    .filter((path) => path.endsWith('/index.html') && !path.startsWith('__MACOSX/'));
  const text = 'No index.html at the top of the build (the name is case-sensitive)';
  return found.length
    ? list('index', `${text}. ${found.length} found deeper`, found)
    : { level: 'fail', id: 'index', text };
}

/** @param {Build} build @returns {Finding[]} */
export function staticChecks({ files, upload }) {
  const ok = (id, text) => ({ level: 'ok', id, text });
  const fail = (id, text) => ({ level: 'fail', id, text });
  const total = upload.reduce((sum, file) => sum + file.size, 0);
  const big = upload.filter((file) => file.size > MAX_FILE);
  const long = upload.map((file) => file.path).filter((path) => [...path].length > MAX_PATH);
  const sized = ({ path, size }, shorten) => `${shorten(path)} (${size} bytes)`;
  return [
    files.has('index.html') ? ok('index', 'index.html found') : noIndex(upload),
    upload.length <= MAX_FILES
      ? ok('file-count', `${upload.length} files`)
      : fail('file-count', `${upload.length} files; itch.io allows ${MAX_FILES}`),
    total <= MAX_TOTAL
      ? ok('total-size', `${mb(total)} in total`)
      : fail('total-size', `${mb(total)} in total (${total} bytes); itch.io allows ${mb(MAX_TOTAL)}`),
    big.length
      ? list('file-size', `${counted(big.length, 'file')} over itch.io's ${mb(MAX_FILE)} per file`, big, sized)
      : ok('file-size', `No file over ${mb(MAX_FILE)}`),
    long.length
      ? list('path-length', `${counted(long.length, 'path')} over ${MAX_PATH} characters`, long)
      : ok('path-length', `No path over ${MAX_PATH} characters`),
  ];
}
