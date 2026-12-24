import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chmod, readdir, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuildError, openBuild } from '../src/build.js';
import { staticChecks } from '../src/static-checks.js';
import { tempRoot } from '../src/temp.js';
import { makeBuild, makeZip } from './support/helpers.js';

async function open(t, path, limits) {
  const build = await openBuild(path, limits);
  t.after(() => build.close());
  return build;
}

const keys = (build) => [...build.files.keys()].sort();
const finding = (findings, id) => findings.find((f) => f.id === id);
const extractDirs = async () =>
  (await readdir(tempRoot()).catch(() => [])).filter((n) => n.startsWith('zip-'));

test('folder: keys keep exact case and use /', async (t) => {
  const root = await makeBuild({ 'index.html': '<p>', 'Art/Hero.png': 'png' });
  const build = await open(t, root);
  assert.deepEqual(keys(build), ['Art/Hero.png', 'index.html']);
  assert.equal(build.files.get('Art/Hero.png').size, 3);
  assert.equal(await readFile(build.files.get('Art/Hero.png').abs, 'utf8'), 'png');
  assert.deepEqual(build.notes, []);
});

test('no index.html is a fail', async (t) => {
  const build = await open(t, await makeBuild({ 'game.js': '', 'Index.html': '' }));
  assert.equal(finding(staticChecks(build), 'index').level, 'fail');
});

test('a build with index.html passes every static check', async (t) => {
  const build = await open(t, await makeBuild({ 'index.html': '<p>' }));
  assert.deepEqual(
    staticChecks(build).map((f) => [f.id, f.level]),
    ['index', 'file-count', 'total-size', 'file-size', 'path-length'].map((id) => [id, 'ok']),
  );
});

test('zip with one top folder', async (t) => {
  const zip = await makeZip({ 'Game/index.html': '<p>', 'Game/a.js': '1' });
  const build = await open(t, zip);
  assert.deepEqual(keys(build), ['a.js', 'index.html']);
  assert.equal(build.name, 'game.zip');
  assert.equal(build.notes[0].level, 'warn');
  assert.match(build.notes[0].text, /Game\//);
  assert.equal(await readFile(join(build.root, 'index.html'), 'utf8'), '<p>');
});

test('wrapper inside a wrapper, with OS junk beside it, is still unwrapped', async (t) => {
  const zip = await makeZip({
    'a/b/index.html': '',
    'a/b/x.js': '1',
    'a/.DS_Store': 'j',
    'Thumbs.db': 'j',
    '__MACOSX/a/._index.html': 'j',
  });
  const build = await open(t, zip);
  assert.deepEqual(keys(build), ['index.html', 'x.js']);
  assert.match(build.notes[0].text, /a\/b\//);
});

test('anything beside the wrapper folder leaves the root alone', async (t) => {
  for (const extra of ['readme.txt', 'docs/a.txt', 'Game2/index.html']) {
    const build = await open(t, await makeBuild({ 'Game/index.html': '', [extra]: '' }));
    assert.ok(build.files.has('Game/index.html'), extra);
    assert.deepEqual(build.notes, []);
    const index = finding(staticChecks(build), 'index');
    assert.equal(index.level, 'fail');
    assert.match(index.text, /Game\/index\.html/);
  }
});

test('a folder that only holds index.html deeper down is not unwrapped', async (t) => {
  const build = await open(t, await makeBuild({ 'a/readme.txt': '', 'a/b/index.html': '' }));
  assert.ok(build.files.has('a/b/index.html'));
  assert.match(finding(staticChecks(build), 'index').text, /a\/b\/index\.html/);
});

test('upload lists every file with its full path, and limits use it', async (t) => {
  const long = `Game/${'p'.repeat(236)}`;
  const zip = await makeZip({ 'Game/index.html': '12', [long]: '', '__MACOSX/x': '123' });
  const build = await open(t, zip);
  assert.deepEqual(
    build.upload.map((f) => [f.path, f.size]).sort(),
    [['Game/index.html', 2], [long, 0], ['__MACOSX/x', 3]].sort(),
  );
  const checks = staticChecks(build);
  assert.equal(finding(checks, 'file-count').text, '3 files');
  assert.equal(finding(checks, 'path-length').level, 'fail');
});

test('zip entries with the same path are both counted and the last one wins', async (t) => {
  const build = await open(t, await makeZip({ 'index.html': '', 'Art/a.png': '1', 'Art\\a.png': '22' }));
  assert.equal(build.upload.length, 3);
  assert.equal(await readFile(build.files.get('Art/a.png').abs, 'utf8'), '22');
  const note = build.notes.find((n) => n.id === 'duplicate-names');
  assert.equal(note.level, 'warn');
  assert.match(note.text, /Art\/a\.png/);
});

test('compressed zip entries are unpacked', async (t) => {
  const text = 'abc'.repeat(1000);
  const build = await open(t, await makeZip({ 'index.html': text }, { deflate: true }));
  assert.equal(await readFile(build.files.get('index.html').abs, 'utf8'), text);
  assert.equal(build.upload[0].size, 3000);
});

test('the cap stops an entry that understates its size', async () => {
  const before = await extractDirs();
  const zip = await makeZip({ 'index.html': 'a'.repeat(100_000) }, { deflate: true, declaredSize: 1 });
  await assert.rejects(openBuild(zip, { bytes: 1000 }), /more than 1000 bytes/);
  assert.deepEqual(await extractDirs(), before);
});

test('an entry whose size differs from its header is a damaged ZIP', async () => {
  const before = await extractDirs();
  for (const options of [{ declaredSize: 1 }, { declaredSize: 500 }, { declaredSize: 1, deflate: true }]) {
    const zip = await makeZip({ 'index.html': 'a'.repeat(100) }, options);
    await assert.rejects(openBuild(zip), { name: 'BuildError', message: /damaged ZIP/ }, JSON.stringify(options));
  }
  assert.deepEqual(await extractDirs(), before);
});

test('an unreadable folder is a BuildError', async (t) => {
  const root = await makeBuild({ 'index.html': '', 'locked/a.txt': '' });
  const locked = join(root, 'locked');
  const windows = process.platform === 'win32';
  // *S-1-1-0 is Everyone, whatever the system language.
  if (windows) execFileSync('icacls', [locked, '/deny', '*S-1-1-0:(RD)'], { stdio: 'ignore' });
  else await chmod(locked, 0);
  t.after(async () => {
    if (windows) execFileSync('icacls', [locked, '/remove:d', '*S-1-1-0'], { stdio: 'ignore' });
    else await chmod(locked, 0o755);
  });
  if (await readdir(locked).then(() => true, () => false)) return t.skip('this user can read anything');
  await assert.rejects(openBuild(root), (e) => e instanceof BuildError && /locked.*permission/i.test(e.message));
});

test('a path that cannot be looked up is not reported as missing', async () => {
  await assert.rejects(
    openBuild('bad\0name'),
    (e) => e instanceof BuildError && /Could not open/.test(e.message) && !/No such/.test(e.message),
  );
});

test('odd names survive folder and ZIP', async (t) => {
  const files = { 'index.html': '', '美術/a b%.png': 'x' };
  for (const path of [
    await makeBuild(files),
    await makeZip(files),
    await makeZip(files, { utf8Flag: false }),
  ]) {
    const build = await open(t, path);
    assert.deepEqual(keys(build), ['index.html', '美術/a b%.png']);
    assert.equal(await readFile(build.files.get('美術/a b%.png').abs, 'utf8'), 'x');
  }
});

test('zip names differing only in case both survive', async (t) => {
  const build = await open(t, await makeZip({ 'index.html': '', 'a.png': '1', 'A.png': '22' }));
  assert.equal(await readFile(build.files.get('a.png').abs, 'utf8'), '1');
  assert.equal(await readFile(build.files.get('A.png').abs, 'utf8'), '22');
});

test('unsafe zip: entries that escape are rejected and leave nothing behind', async () => {
  const before = await extractDirs();
  // Two levels up from the extraction folder is the temp folder, which clean-up leaves alone.
  const evil = `webcheck-evil-${process.pid}.txt`;
  for (const name of [`../../${evil}`, `..\\..\\${evil}`, `/${evil}`, `C:/${evil}`]) {
    const zip = await makeZip({ 'index.html': '', [name]: 'bad' });
    await assert.rejects(openBuild(zip), BuildError, name);
  }
  assert.equal(existsSync(join(tmpdir(), evil)), false);
  assert.deepEqual(await extractDirs(), before);
});

test('unsafe zip: backslashes become /', async (t) => {
  const build = await open(t, await makeZip({ 'index.html': '', 'Art\\a.png': 'x' }));
  assert.deepEqual(keys(build), ['Art/a.png', 'index.html']);
});

test('close deletes the extracted files', async () => {
  const build = await openBuild(await makeZip({ 'index.html': 'x' }));
  const { abs } = build.files.get('index.html');
  await build.close();
  assert.equal(existsSync(abs), false);
});

test('extraction stops past the size or entry cap', async () => {
  const before = await extractDirs();
  const zip = await makeZip({ 'index.html': '12345', 'a.js': '12345' });
  await assert.rejects(openBuild(zip, { bytes: 9 }), BuildError);
  await assert.rejects(openBuild(zip, { entries: 1 }), BuildError);
  assert.deepEqual(await extractDirs(), before);
});

test('links that leave the folder are skipped', async (t) => {
  const outside = await makeBuild({ 'secret.txt': 's' });
  const root = await makeBuild({ 'index.html': '', 'art/a.png': '' });
  await symlink(outside, join(root, 'out'), 'junction');
  await symlink(join(root, 'art'), join(root, 'alias'), 'junction');
  await symlink(root, join(root, 'art', 'loop'), 'junction');
  const build = await open(t, root);
  assert.deepEqual(keys(build), ['alias/a.png', 'art/a.png', 'index.html']);
  assert.ok(build.notes.some((n) => n.level === 'warn' && n.text.includes('out')));
});

test('limits', () => {
  const check = (upload, id) => finding(staticChecks({ files: new Map(), upload }), id).level;
  const file = (path, size = 1) => ({ path, size });
  const many = (n) => Array.from({ length: n }, (_, i) => file(`f${i}`));
  assert.equal(check(many(1000), 'file-count'), 'ok');
  assert.equal(check(many(1001), 'file-count'), 'fail');
  const total = (last) => [file('a', 200e6), file('b', 200e6), file('c', last)];
  assert.equal(check(total(100e6), 'total-size'), 'ok');
  assert.equal(check(total(100e6 + 1), 'total-size'), 'fail');
  assert.equal(check([file('a', 200_000_000)], 'file-size'), 'ok');
  assert.equal(check([file('a', 200_000_001)], 'file-size'), 'fail');
  assert.equal(check([file('p'.repeat(240))], 'path-length'), 'ok');
  assert.equal(check([file('p'.repeat(241))], 'path-length'), 'fail');
});

test('other archives, missing paths and broken ZIPs are BuildErrors', async () => {
  const root = await makeBuild({ 'game.rar': 'Rar!', 'broken.zip': 'not a zip' });
  await assert.rejects(openBuild(join(root, 'game.rar')), (e) => e instanceof BuildError && /ZIP/.test(e.message));
  await assert.rejects(openBuild(join(root, 'broken.zip')), BuildError);
  await assert.rejects(openBuild(join(root, 'nothing')), BuildError);
});
