/** Checks stay inside their time, their report and their temp folder, however big or cancelled. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launcher, NoBrowser } from '../src/browser.js';
import { openBuild } from '../src/build.js';
import { Cancelled, checkBuild } from '../src/check.js';
import { exitCode, formatJson, formatReport } from '../src/report.js';
import { runSite } from '../src/run.js';
import { staticChecks } from '../src/static-checks.js';
import { removeOld, tempRoot } from '../src/temp.js';
import { GOOD } from './support/builds.js';
import { makeBuild, makeZip } from './support/helpers.js';
import { nothing } from './support/stand-in.js';

const STAND_IN = fileURLToPath(new URL('./support/stand-in.js', import.meta.url));

const scratch = async () => (await readdir(tempRoot()).catch(() => [])).filter((name) => name.startsWith('zip-'));
const finding = (result, id) => result.findings.find((each) => each.id === id);
const never = () => assert.fail('a browser would have started');

// Unpacks to 150 MB, which takes far longer than the times used here.
let big;
before(async () => {
  big = await makeZip({ 'index.html': 'x', 'big.bin': Buffer.alloc(150_000_000), 'Art/a.png': 'a' }, { deflate: true });
});

test('unpacking stops at the deadline, in the middle of an entry, and still lists every file', async () => {
  const before_ = await scratch();
  const build = await openBuild(big, undefined, { deadline: Date.now() + 40 });
  assert.equal(build.outOfTime, true);
  assert.deepEqual([...build.files.keys()].sort(), ['Art/a.png', 'big.bin', 'index.html']);
  assert.equal(build.upload.find((file) => file.path === 'big.bin').size, 150_000_000);
  const written = await stat(build.files.get('big.bin').abs).then(
    (info) => info.size,
    () => 0,
  );
  assert.ok(written < 150_000_000, `${written} bytes were written`);
  await build.close();
  assert.deepEqual(await scratch(), before_);
});

test('cancelling during unpacking rejects and removes what was unpacked', async () => {
  const before_ = await scratch();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(openBuild(big, undefined, { signal: controller.signal }));
  assert.deepEqual(await scratch(), before_);
  await assert.rejects(checkBuild(big, { signal: AbortSignal.timeout(40), run: never }), Cancelled);
  assert.deepEqual(await scratch(), before_);
});

test('reading a folder stops at the deadline', async () => {
  const build = await openBuild(await makeBuild({ 'index.html': 'x', 'a.js': 'y' }), undefined, { deadline: 0 });
  assert.equal(build.outOfTime, true);
  assert.equal(build.unlisted, true);
});

test('out of time while unpacking: what is known is reported, the rest is SKIP', async () => {
  const result = await checkBuild(big, { timeoutMs: 600, run: never });
  assert.equal(finding(result, 'index').level, 'ok');
  assert.equal(finding(result, 'file-size').level, 'ok');
  for (const id of ['boot', 'focus', 'mobile']) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, /[Rr]aise the timeout/, id);
  }
});

test('out of time while reading a folder: nothing is called ok that was not seen', async () => {
  const root = await makeBuild({ 'index.html': 'x' });
  const result = await checkBuild(root, { timeoutMs: 0, run: never });
  for (const id of ['index', 'file-count', 'total-size', 'file-size', 'path-length', 'boot']) {
    assert.equal(finding(result, id).level, 'skip', id);
  }
});

test('a second Ctrl+C during unpacking leaves no temp files', async () => {
  const temp = await makeBuild({});
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  const code = await new Promise((done) => {
    execFile(process.execPath, [STAND_IN, 'cli', 'twice', big], { env, timeout: 30_000 }, (error) => {
      done(error?.code ?? 0);
    });
  });
  assert.equal(code, 130);
  assert.deepEqual(await readdir(join(temp, basename(tempRoot()))), []);
});

/** Starts a second check and says how long it waited for its turn. */
async function turnAfter(root) {
  const from = Date.now();
  let waited;
  await checkBuild(root, { run: async () => ((waited = Date.now() - from), nothing) });
  return waited;
}

test('a cancelled wait step ends at once, and the next call gets its turn', { timeout: 60_000 }, async () => {
  const root = await makeBuild(GOOD);
  const controller = new AbortController();
  const outDir = join(await makeBuild({}), 'out');
  const options = { outDir, signal: controller.signal, steps: [{ shot: 'here' }, { wait: 10_000 }] };
  const first = assert.rejects(checkBuild(root, options), Cancelled);
  while (!existsSync(join(outDir, 'here.jpg'))) await sleep(50);
  await sleep(500);
  const next = turnAfter(root);
  controller.abort();
  await first;
  const waited = await next;
  assert.ok(waited < 5000, `waited ${waited} ms`);
});

/** Puts something in front of starting Chrome until the test ends. */
function replaceStart(t, stand) {
  const real = launcher.start;
  launcher.start = (options) => stand(real, options);
  t.after(() => (launcher.start = real));
}

test('cancelled while Chrome is starting: the turn is kept until that browser is gone', async (t) => {
  replaceStart(t, async (real, options) => (await sleep(2000), real(options)));
  const root = await makeBuild(GOOD);
  const controller = new AbortController();
  let browser;
  const first = checkBuild(root, {
    signal: controller.signal,
    run: (site, options) =>
      runSite(site, {
        ...options,
        onLaunch(launched) {
          browser = launched;
          options.onLaunch(launched);
        },
      }),
  });
  await sleep(500);
  controller.abort();
  await assert.rejects(first, Cancelled);
  let seen;
  await checkBuild(root, { run: async () => ((seen = browser?.isConnected() ?? 'no browser yet'), nothing) });
  assert.equal(seen, false);
});

test('a cancelled call whose Chrome never starts cannot hold up the next', { timeout: 30_000 }, async (t) => {
  replaceStart(t, () => new Promise(() => {}));
  const root = await makeBuild(GOOD);
  const controller = new AbortController();
  const first = assert.rejects(checkBuild(root, { timeoutMs: 300_000, signal: controller.signal }), Cancelled);
  await sleep(500);
  const next = turnAfter(root);
  controller.abort();
  await first;
  const waited = await next;
  assert.ok(waited < 12_000, `waited ${waited} ms`);
});

const result = (findings, more) => ({ name: 'game', findings, shots: [], log: [], seconds: 1, ...more });

test('report: a long finding is cut, not dropped', () => {
  const long = { level: 'fail', id: 'path-case', text: `Wrong letter case: ${'x'.repeat(10_000)}` };
  const report = formatReport(result([long, { level: 'fail', id: 'b', text: 'short' }]));
  const line = report.split('\n')[1];
  assert.match(line, /^FAIL path-case: Wrong letter case: x+…$/);
  assert.ok(line.length < 830, `${line.length}`);
  assert.match(report, /\nFAIL b: short$/);
});

test('report: the advice on what was left out is the caller\'s', () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ level: 'warn', id: `n${i}`, text: 'x'.repeat(200) }));
  assert.doesNotMatch(formatReport(result(many)), /--json/);
  assert.match(formatReport(result(many), 6000, 'Use --json.'), /\nmore_available: \d+ [^\n]*Use --json\.$/);
});

test('--json: findings are cut and the log is capped, and says so', () => {
  const log = Array.from({ length: 200 }, (_, i) => `[log] ${i}`);
  const json = JSON.parse(formatJson(result([{ level: 'ok', id: 'a', text: 'y'.repeat(2000) }], { log })));
  assert.equal(json.findings[0].text.length, 2000);
  assert.equal(json.log.length, 51);
  assert.equal(json.log[49], '[log] 49');
  assert.match(json.log[50], /150 or more lines left out/);
});

test('report: an escape sequence with no end does not swallow the rest', () => {
  const text = 'before \u001b]0;title then the message';
  assert.match(formatReport(result([{ level: 'warn', id: 'a', text }])), /before .*then the message/);
});

test('long names are shortened in the middle, so that the message survives', () => {
  const paths = [1, 2, 3, 4].map((i) => `${'d/'.repeat(150)}file${i}.png`);
  const upload = paths.map((path) => ({ path, size: 300_000_000 }));
  const checks = staticChecks({ files: new Map(), upload });
  const text = (id) => checks.find((check) => check.id === id).brief;
  assert.match(text('path-length'), /^4 paths over 240 characters: d\/.*….*file1\.png, .*file3\.png, and 1 more$/);
  assert.match(text('file-size'), /file1\.png \(300000000 bytes\)/);
  for (const id of ['path-length', 'file-size']) assert.ok(text(id).length < 500, `${id}: ${text(id).length}`);
});

test('old temp folders of this tool are removed, and nothing else', async (t) => {
  const temp = await makeBuild({});
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp });
  const outside = await makeBuild({ 'keep.txt': 'x' });
  const eightDays = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  const make = async (name, old) => {
    const dir = join(tempRoot(), name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'file'), 'x');
    if (old) await utimes(dir, eightDays, eightDays);
    return dir;
  };
  await make('zip-AbC123', true);
  await make('run-AbC123', true);
  await make('zip-new123', false);
  await make('mine', true);
  await symlink(outside, join(tempRoot(), 'run-link12'), 'junction');
  await removeOld(Date.now() + 1);
  assert.deepEqual((await readdir(tempRoot())).sort(), ['mine', 'run-link12', 'zip-new123']);
  assert.ok(existsSync(join(outside, 'keep.txt')));
});

test('with no Chrome or Edge the static checks are reported, and the play checks are SKIP', async (t) => {
  replaceStart(t, () => Promise.reject(new Error('not installed')));
  const checked = await checkBuild(await makeBuild({ 'index.html': 'x' }));
  assert.equal(finding(checked, 'index').level, 'ok');
  assert.equal(finding(checked, 'boot').level, 'skip');
  assert.match(finding(checked, 'boot').text, /Install/);
  assert.match(checked.couldNotRun, /Chrome/);
  assert.equal(exitCode(checked), 0);
  await assert.rejects(runSite({ gameUrl: 'http://127.0.0.1:1/', pageUrl: 'http://localhost:1/' }, { outDir: await makeBuild({}) }), NoBrowser);
});

test('with no Chrome or Edge the command prints what it knows and ends with 2', async () => {
  const root = await makeBuild({ 'index.html': 'x' });
  const ran = await new Promise((done) => {
    const child = spawn(process.execPath, [STAND_IN, 'cli', 'nobrowser', root]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (stderr += data));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
  assert.equal(ran.code, 2, ran.stderr);
  assert.match(ran.stdout, /\nok index: /);
  assert.match(ran.stdout, /\nSKIP boot: Not run: .*Install/);
  assert.match(ran.stderr, /^blondie-webcheck: Could not start [^\n]*Install[^\n]*\n$/);
});
