import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import yauzl from 'yauzl';
import { counted, listed, short } from './findings.js';
import { makeTemp, removeTemp } from './temp.js';

/**
 * @typedef {{level: 'fail'|'warn'|'ok'|'skip', id: string, text: string, brief?: string,
 *   list?: {label: string, names: string[], separator: string}}} Finding
 *   brief and list: the shorter forms for the report, where text lists many things
 */
/** @typedef {Map<string, {abs: string, size: number}>} Files */
/** @typedef {{path: string, size: number}[]} Upload every file as uploaded, with its full path */
/**
 * @typedef {{name: string, root: string, files: Files, upload: Upload, notes: Finding[],
 *   outOfTime?: boolean, unlisted?: boolean, close(): Promise<void>}} Build
 *   outOfTime: the deadline passed while it was read, so it cannot be played;
 *   unlisted: not even all of its files were seen
 */

export class BuildError extends Error {
  name = 'BuildError';
}

const EXTRACT_LIMITS = { bytes: 2_000_000_000, entries: 20_000 };
const UTF8 = new TextDecoder('utf-8', { fatal: true });
// Files an operating system adds on its own, which do not stop a folder being a wrapper.
const JUNK = /(^|\/)(__MACOSX\/|(\.DS_Store|Thumbs\.db)$)/;

/**
 * @param {string} path folder or ZIP
 * @param {Partial<typeof EXTRACT_LIMITS>} [limits]
 * @param {{signal?: AbortSignal, deadline?: number}} [stop] a signal that fires rejects with its reason;
 *   at the deadline (as Date.now() counts) what is known so far is returned, marked outOfTime
 * @returns {Promise<Build>}
 */
export async function openBuild(path, limits, { signal, deadline = Infinity } = {}) {
  signal?.throwIfAborted();
  const full = resolve(path);
  const info = await stat(full).catch((error) => {
    if (error.code === 'ENOENT') throw new BuildError(`No such folder or file: ${path}`);
    throw new BuildError(`Could not open ${path}: ${reason(error)}`, { cause: error });
  });
  const notes = [];
  if (info.isDirectory()) {
    let unlisted = false;
    const late = () => {
      signal?.throwIfAborted();
      unlisted ||= Date.now() >= deadline;
      return unlisted;
    };
    const files = await readFolder(full, notes, late).catch((error) => {
      signal?.throwIfAborted();
      const where = (error.path && relative(full, error.path)) || basename(full);
      throw new BuildError(`Could not read ${where}: ${reason(error)}`, { cause: error });
    });
    const upload = [...files].map(([key, { size }]) => ({ path: key, size }));
    const flags = unlisted ? { outOfTime: true, unlisted } : {};
    return { ...build(basename(full), full, { files, upload }, notes, async () => {}), ...flags };
  }
  if (extname(full).toLowerCase() !== '.zip') {
    throw new BuildError(`${basename(full)} is not a folder or a ZIP. itch.io only unpacks ZIP archives.`);
  }
  const temp = await makeTemp('zip');
  const close = () => removeTemp(temp);
  try {
    const caps = { ...EXTRACT_LIMITS, ...limits };
    const { outOfTime, ...contents } = await extractZip(full, temp, caps, notes, { signal, deadline });
    const flags = outOfTime ? { outOfTime } : {};
    return { ...build(basename(full), join(temp, 'files'), contents, notes, close), ...flags };
  } catch (error) {
    await close();
    signal?.throwIfAborted();
    if (error instanceof BuildError) throw error;
    throw new BuildError(`Could not read ${basename(full)}: ${error.message}`, { cause: error });
  }
}

const reason = (error) => (['EACCES', 'EPERM'].includes(error.code) ? 'permission denied' : error.message);

/** Unwraps the folder that the whole upload sits in, so that it becomes the root. */
function build(name, root, { files, upload }, notes, close) {
  const prefix = wrapperFolder([...files.keys()]);
  if (!prefix) return { name, root, files, upload, notes, close };
  const inside = new Map();
  for (const [key, file] of files) {
    if (key.startsWith(prefix)) inside.set(key.slice(prefix.length), file);
  }
  notes.unshift({
    level: 'warn',
    id: 'index-folder',
    text: `index.html is not at the top; using the folder ${short(prefix)} as the root.`,
  });
  return { name, root: join(root, prefix), files: inside, upload, notes, close };
}

/** The folder (or folder in a folder) holding everything, index.html included; else ''. */
function wrapperFolder(paths) {
  const real = paths.filter((path) => !JUNK.test(path));
  let prefix = '';
  while (!real.includes(`${prefix}index.html`)) {
    const tops = new Set(
      real.map((path) => {
        const rest = path.slice(prefix.length);
        return rest.includes('/') ? rest.slice(0, rest.indexOf('/') + 1) : '';
      }),
    );
    const [top] = tops;
    if (tops.size !== 1 || !top) return '';
    prefix += top;
  }
  return prefix;
}

async function readFolder(root, notes, late) {
  const files = new Map();
  const realRoot = await realpath(root);
  const skipped = [];

  async function walk(dir, prefix, ancestors) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (late()) return;
      const abs = join(dir, entry.name);
      const key = prefix + entry.name;
      let real = join(ancestors.at(-1), entry.name);
      if (entry.isSymbolicLink()) {
        real = await realpath(abs).catch((error) => {
          if (error.code === 'ENOENT' || error.code === 'ELOOP') return null;
          throw error;
        });
        if (!real || !(real === realRoot || real.startsWith(join(realRoot, sep)))) {
          skipped.push(key);
          continue;
        }
      }
      const info = await stat(abs);
      if (info.isFile()) files.set(key, { abs, size: info.size });
      else if (info.isDirectory() && !ancestors.includes(real)) {
        await walk(abs, `${key}/`, [...ancestors, real]);
      }
    }
  }

  await walk(root, '', [realRoot]);
  if (skipped.length) {
    const label = `Skipped ${counted(skipped.length, 'broken or outside-pointing link')}`;
    notes.push(listed('warn', 'links', label, skipped, { separator: ', ' }));
  }
  return files;
}

/** ZIP names are often UTF-8 without the flag that says so (macOS does this). */
function entryName(entry) {
  let flags = entry.generalPurposeBitFlag;
  try {
    UTF8.decode(entry.fileName);
    flags |= 0x800;
  } catch {
    // Not UTF-8: yauzl falls back to CP437.
  }
  const name = yauzl.getFileNameLowLevel(flags, entry.fileName, entry.extraFields, false);
  const problem = yauzl.validateFileName(name);
  if (problem) throw new BuildError(`Unsafe ZIP entry (${problem})`);
  return name;
}

/** After the deadline entries are only listed, at the sizes their headers give. */
async function extractZip(path, temp, limits, notes, { signal, deadline }) {
  const signals = signal ? [signal] : [];
  // Stops the unpacking in the middle of a large entry.
  if (deadline !== Infinity) signals.push(AbortSignal.timeout(Math.max(0, deadline - Date.now())));
  const stop = AbortSignal.any(signals);
  let outOfTime = false;
  const zip = await promisify(yauzl.open)(path, {
    lazyEntries: true,
    autoClose: false,
    decodeStrings: false,
    // The counter below is the cap, and records real sizes whatever the headers claim.
    validateEntrySizes: false,
  });
  const openStream = promisify(zip.openReadStream.bind(zip));
  const files = new Map();
  const upload = [];
  const duplicates = new Set();
  const tooBig = () => new BuildError(`ZIP unpacks to more than ${limits.bytes} bytes`);
  let total = 0;
  let count = 0;

  /** Writes one entry out; says where, and whether all of it arrived. */
  async function unpack(entry, key) {
    let size = 0;
    const counter = new Transform({
      transform(chunk, _, done) {
        size += chunk.length;
        total += chunk.length;
        done(total > limits.bytes ? tooBig() : null, chunk);
      },
    });
    const source = await openStream(entry);
    const { abs, handle } = await createTarget(temp, key, count);
    try {
      await pipeline(source, counter, createWriteStream(abs, { fd: handle }), { signal: stop });
    } catch (error) {
      signal?.throwIfAborted();
      if (!stop.aborted) throw error;
      outOfTime = true;
      return { abs, size: entry.uncompressedSize };
    }
    if (size !== entry.uncompressedSize) {
      throw new BuildError(`damaged ZIP: ${key} is not the size its header says`);
    }
    return { abs, size };
  }

  async function extract(entry) {
    signal?.throwIfAborted();
    if (++count > limits.entries) throw new BuildError(`ZIP has more than ${limits.entries} entries`);
    const name = entryName(entry);
    if (name.endsWith('/')) return;
    const key = posix.normalize(name);
    if (total + entry.uncompressedSize > limits.bytes) throw tooBig();
    outOfTime ||= Date.now() >= deadline;
    const { abs, size } = outOfTime ? { size: entry.uncompressedSize } : await unpack(entry, key);
    if (files.has(key)) duplicates.add(key);
    files.set(key, { abs, size });
    upload.push({ path: key, size });
  }

  try {
    await new Promise((done, fail) => {
      zip.on('error', fail);
      zip.on('end', done);
      zip.on('entry', (entry) => extract(entry).then(() => zip.readEntry(), fail));
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  if (duplicates.size) {
    const label = `${counted(duplicates.size, 'path')} more than once in the ZIP (the last one is used)`;
    notes.push(listed('warn', 'duplicate-names', label, [...duplicates], { separator: ', ' }));
  }
  return { files, upload, outOfTime };
}

/**
 * Keeps the entry's own path where the disk allows it. Names that differ only in case,
 * or that the disk cannot hold, go to a numbered file instead; the file table keeps the real name.
 */
async function createTarget(temp, key, number) {
  const own = join(temp, 'files', key);
  const spare = join(temp, 'other', String(number));
  // On Windows a colon would write a hidden stream instead of a file.
  if (!(process.platform === 'win32' && key.includes(':'))) {
    try {
      await mkdir(dirname(own), { recursive: true });
      return { abs: own, handle: await open(own, 'wx') };
    } catch {
      // fall through to the numbered file
    }
  }
  await mkdir(dirname(spare), { recursive: true });
  return { abs: spare, handle: await open(spare, 'wx') };
}
