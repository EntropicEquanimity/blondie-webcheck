import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Cancelled, checkBuild, parseSize } from '../src/check.js';
import { exitCode, formatReport } from '../src/report.js';
import { runSite } from '../src/run.js';
import { tempRoot } from '../src/temp.js';
import { GOOD, WRONG_CASE } from './support/builds.js';
import { makeBuild, makeZip } from './support/helpers.js';
import { nothing } from './support/stand-in.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const STAND_IN = fileURLToPath(new URL('./support/stand-in.js', import.meta.url));

const node = (args, env) =>
  new Promise((done) => {
    const options = { maxBuffer: 20_000_000, timeout: 90_000, env: { ...process.env, ...env } };
    execFile(process.execPath, args, options, (error, stdout, stderr) => {
      done({ code: error ? error.code : 0, stdout, stderr });
    });
  });
const run = (...args) => node([CLI, ...args]);

/** Every file and folder with its size and time, to show that a run wrote nothing. */
async function listing(root) {
  const names = (await readdir(root, { recursive: true })).sort();
  return Promise.all(
    ['.', ...names].map(async (name) => {
      const info = await stat(join(root, name));
      return [name, info.isFile() ? info.size : 'folder', info.mtimeMs];
    }),
  );
}

function assertOneLine(result, pattern) {
  assert.equal(result.code, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^blondie-webcheck: [^\n]+\n$/);
  assert.match(result.stderr, pattern);
}

test('exit codes: a good build is 0, and --json prints one object; the build is untouched', async (t) => {
  const root = await makeBuild(GOOD);
  const out = join(await makeBuild({}), 'pictures');
  const before = await listing(root);
  const result = await run(root, '--json', '--no-mobile', '--out', out);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.ok(report.findings.some((finding) => finding.id === 'boot' && finding.level === 'ok'), result.stdout);
  assert.ok(report.seconds > 0);
  assert.ok(report.shots.length && report.shots.every((shot) => existsSync(shot.file)));
  assert.deepEqual(await listing(root), before);
});

test('exit codes: a wrong-case build is 1, and the report says so', async () => {
  const result = await run(await makeBuild(WRONG_CASE), '--no-mobile');
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^[^\n]+: 1 FAIL, /);
  assert.match(result.stdout, /\nFAIL path-case: .*Hero\.png/);
  const folder = /\nScreenshots in (.*): start\.jpg/.exec(result.stdout)[1];
  await rm(folder, { recursive: true, force: true });
});

test('exit codes: what could not run is 2, with one line on stderr', async () => {
  const root = await makeBuild(GOOD);
  const steps = await makeBuild({ 'bad.json': '[{"wait": 1}, {"jump": 1}]', 'broken.json': '[', 'not.txt': 'x' });
  const cases = [
    [[join(root, 'missing')], /No such folder or file.*Give/],
    [[join(steps, 'not.txt')], /ZIP/],
    [[root, '--frobnicate'], /frobnicate.*--help/],
    [[root, root], /--help/],
    [[], /--help/],
    [[root, '--size', '99x540'], /--size.*960x540/],
    [[root, '--timeout', 'soon'], /--timeout/],
    [[root, '--steps', join(steps, 'none.json')], /steps file/],
    [[root, '--steps', join(steps, 'broken.json')], /steps file/],
    [[root, '--steps', join(steps, 'bad.json')], /Step 2/],
    [[root, '--out', join(root, 'shots')], /inside the build/],
    [[root, '--out', join(steps, 'not.txt')], /--out|folder/],
  ];
  const results = await Promise.all(cases.map(([args]) => run(...args)));
  results.forEach((result, index) => assertOneLine(result, cases[index][1]));
  assert.equal(existsSync(join(root, 'shots')), false);
});

test('--help and --version are 0', async () => {
  const help = await run('--help');
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--steps/);
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
  assert.deepEqual(await run('--version'), { code: 0, stdout: `${version}\n`, stderr: '' });
});

test('without index.html no browser is started, and the checks are SKIP with the reason', async () => {
  const root = await makeBuild({ 'game.html': 'x', 'a/index.html': 'x' });
  const result = await checkBuild(root, {
    steps: [{ wait: 1 }],
    run: () => assert.fail('a browser would have started'),
  });
  assert.equal(exitCode(result), 1);
  const skipped = result.findings.filter((finding) => finding.level === 'skip');
  assert.deepEqual(
    skipped.map((finding) => finding.id),
    ['boot', 'steps', 'focus', 'keys', 'wheel', 'fullscreen', 'mobile'],
  );
  assert.ok(skipped.every((finding) => /index\.html/.test(finding.text)));
  assert.deepEqual(result.shots, []);
});

test('a build over a limit is still played', async () => {
  const files = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`${i}.txt`, '']));
  const zip = await makeZip({ ...GOOD, ...files });
  const result = await checkBuild(zip, { run: async () => nothing });
  assert.equal(result.findings.find((finding) => finding.id === 'file-count').level, 'fail');
  assert.equal(result.findings.find((finding) => finding.id === 'boot').text, 'stand-in');
});

test('runs take turns, and waiting costs none of the budget', async () => {
  const root = await makeBuild(GOOD);
  const times = [];
  const options = {
    timeoutMs: 50_000,
    async run(site, { timeoutMs }) {
      const times_ = { start: Date.now(), timeoutMs };
      await sleep(3000);
      times.push({ ...times_, end: Date.now() });
      return nothing;
    },
  };
  const results = await Promise.all([checkBuild(root, options), checkBuild(root, options)]);
  assert.ok(times[1].start >= times[0].end, JSON.stringify(times));
  assert.ok(times[1].timeoutMs > 48_000 && times[1].timeoutMs <= 50_000, JSON.stringify(times));
  for (const result of results) assert.ok(result.seconds >= 2.9 && result.seconds < 5.9, `${result.seconds}`);
});

test('a cancelled call leaves the queue, or ends its run and removes what it made', async () => {
  const zip = await makeZip(GOOD);
  const first = new AbortController();
  const second = new AbortController();
  let outDir;
  let release;
  const held = new Promise((done) => (release = done));
  let runs = 0;
  const options = {
    async run(site, run_) {
      runs++;
      outDir = run_.outDir;
      await held;
      return nothing;
    },
  };
  const running = checkBuild(zip, { ...options, signal: first.signal });
  const waiting = checkBuild(zip, { ...options, signal: second.signal });
  second.abort();
  await assert.rejects(waiting, Cancelled);
  while (!outDir) await sleep(20);
  first.abort();
  await assert.rejects(running, Cancelled);
  assert.equal(existsSync(outDir), false);
  release();
  await checkBuild(zip, { run: async () => nothing });
  assert.equal(runs, 1);
});

test('Ctrl+C ends the command with 130 and removes its temp files', async () => {
  const temp = await makeBuild({});
  const zip = await makeZip(GOOD);
  const env = { TEMP: temp, TMP: temp, TMPDIR: temp };
  const result = await node([STAND_IN, 'cli', 'interrupted', zip], env);
  assert.equal(result.code, 130, result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.startsWith(temp), result.stderr);
  // Chrome's own leftovers are Playwright's to remove; these are this tool's.
  assert.deepEqual(await readdir(join(temp, basename(tempRoot()))), []);
});

test('cancelling a run under way ends its browser', async () => {
  const controller = new AbortController();
  let browser;
  let outDir;
  const checking = checkBuild(await makeBuild(GOOD), {
    signal: controller.signal,
    run: (site, options) => {
      outDir = options.outDir;
      return runSite(site, {
        ...options,
        onLaunch(launched) {
          browser = launched;
          options.onLaunch(launched);
          setTimeout(() => controller.abort(), 1000);
        },
      });
    },
  });
  await assert.rejects(checking, Cancelled);
  assert.equal(browser.isConnected(), false);
  assert.equal(existsSync(outDir), false);
});

test('the command writes a long report into a pipe whole, and then exits', async () => {
  const root = await makeBuild(GOOD);
  const result = await node([STAND_IN, 'cli', 'many', root, '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).findings.filter((finding) => finding.level === 'warn').length, 5000);
});

const result = (findings, shots = []) => ({ name: 'game', findings, shots, log: [], seconds: 4.2 });
const finding = (level, id, text = 'text') => ({ level, id, text });

test('report: counts first, then by level, then the pictures', () => {
  const report = formatReport(
    result(
      [finding('ok', 'a'), finding('skip', 'b'), finding('warn', 'c'), finding('fail', 'd')],
      [
        { name: 'start', file: '/tmp/out/start.jpg' },
        { name: 'mobile', file: '/tmp/out/mobile.jpg' },
      ],
    ),
  );
  assert.equal(
    report,
    [
      'game: 1 FAIL, 1 WARN, 1 SKIP, 1 ok in 4.2 s',
      'FAIL d: text',
      'WARN c: text',
      'SKIP b: text',
      'ok a: text',
      'Screenshots in /tmp/out: start.jpg, mobile.jpg',
    ].join('\n'),
  );
});

test('report cap: 500 findings stay under 6,000 characters and keep every FAIL that fits', () => {
  const shots = [{ name: 'start', file: 'C:\\out\\start.jpg' }];
  const many = Array.from({ length: 500 }, (_, i) => finding(i % 10 ? 'warn' : 'fail', `n${i}`, 'x'.repeat(50)));
  const report = formatReport(result(many, shots));
  const lines = report.split('\n');
  assert.ok(report.length <= 6000, `${report.length}`);
  assert.equal(lines.filter((line) => line.startsWith('FAIL ')).length, 50);
  assert.ok(lines.slice(1, -2).every((line) => /^(FAIL|WARN) n\d+: x{50}$/.test(line)));
  assert.equal(lines.at(-2), 'Screenshots in C:\\out: start.jpg');
  assert.equal(Number(/^more_available: (\d+) /.exec(lines.at(-1))[1]), 500 - (lines.length - 3));

  const fails = formatReport(result(many.map((each) => ({ ...each, level: 'fail', text: 'y'.repeat(400) })), shots));
  assert.ok(fails.length <= 6000);
  assert.match(fails, /\nScreenshots in C:\\out: start\.jpg\nmore_available: /);
});

test('report: text from a game stays on its line and carries no escape codes', () => {
  const nasty = 'a\nFAIL fake: b\r\u001b[31mred\u001b[0m\u001b]0;title\u0007\u0000\u009b2J\u2028c\u202e';
  const report = formatReport({ ...result([finding('warn', 'console-error', nasty)]), name: 'g\n\u001b[2Jame' });
  assert.equal(report, 'g ame: 0 FAIL, 1 WARN, 0 SKIP, 0 ok in 4.2 s\nWARN console-error: a FAIL fake: b red c ');
});

test('size is WIDTHxHEIGHT, from 100 to 4000', () => {
  assert.deepEqual(parseSize('960x540'), { width: 960, height: 540 });
  assert.deepEqual(parseSize('100x4000'), { width: 100, height: 4000 });
  for (const bad of ['99x540', '960x4001', '960', '960x540x1', '-960x540', 'x', 960]) {
    assert.throws(() => parseSize(bad), /960x540/, `${bad}`);
  }
});
