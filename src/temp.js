/**
 * The one folder this tool keeps unpacked builds and pictures in. What is still in use when the program
 * ends is removed then; what a killed program left is removed a week later.
 */
import { rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What the platform says. Tests stand in for it. uid is undefined on Windows. */
export const system = { uid: () => process.getuid?.(), lstat };

/** On a shared /tmp each user has a folder of their own. */
export function tempRoot() {
  const uid = system.uid();
  return join(tmpdir(), uid === undefined ? 'blondie-webcheck' : `blondie-webcheck-${uid}`);
}

/** False when someone else may have put the folder there: a link, a file, or another user's folder. */
async function usable(root) {
  const uid = system.uid();
  if (uid === undefined) return true;
  const info = await system.lstat(root);
  return info.isDirectory() && info.uid === uid;
}

// Only names that makeTemp gives are ever removed.
const OURS = /^(?:zip|run)-[A-Za-z0-9]{6}$/;
const KEEP_MS = 7 * 24 * 3600 * 1000;
const held = new Set();
const REMOVE = { recursive: true, force: true, maxRetries: 3 };

process.on('exit', () => {
  for (const dir of held) {
    try {
      rmSync(dir, REMOVE);
    } catch {
      // Removed by a later check, once it is old.
    }
  }
});

/**
 * A new folder in ours; where ours cannot be trusted, one straight in the temp folder, which removeOld
 * does not look at.
 * @param {'zip'|'run'} kind
 */
export async function makeTemp(kind) {
  const root = tempRoot();
  const made = await mkdir(root, { recursive: true, mode: 0o700 }).then(
    () => usable(root),
    () => false,
  );
  const dir = await mkdtemp(made ? join(root, `${kind}-`) : join(tmpdir(), `blondie-webcheck-${kind}-`));
  held.add(dir);
  return dir;
}

/** The folder holds something for the user, and stays when the program ends. */
export const keepTemp = (dir) => held.delete(dir);

export async function removeTemp(dir) {
  await rm(dir, REMOVE);
  held.delete(dir);
}

/** Removes folders of ours that are over a week old. Links are not followed, and errors are ignored. */
export async function removeOld(now = Date.now()) {
  try {
    const root = tempRoot();
    if (!(await lstat(root)).isDirectory() || !(await usable(root))) return;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !OURS.test(entry.name)) continue;
      const dir = join(root, entry.name);
      try {
        if (now - (await lstat(dir)).mtimeMs > KEEP_MS) await rm(dir, REMOVE);
      } catch {
        // In use, or gone already.
      }
    }
  } catch {
    // Nothing to remove.
  }
}
