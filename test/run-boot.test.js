import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { launch, launcher, NoBrowser, shutDown } from '../src/browser.js';
import { openBuild } from '../src/build.js';
import { blankness } from '../src/picture.js';
import { runSite } from '../src/run.js';
import { startServers } from '../src/serve.js';
import { servers } from './support/browsers.js';
import { makeBuild } from './support/helpers.js';

const size = { width: 960, height: 540 };
// Enough for Chrome to start and draw on a busy machine.
const BUSY_BUDGET = 20_000;

// Another host that takes requests and never answers them.
const hang = createServer(() => {});
let hangUrl;
before(async () => {
  await new Promise((done) => hang.listen(0, '127.0.0.1', done));
  hangUrl = `http://127.0.0.1:${hang.address().port}/never`;
});
after(() => {
  hang.closeAllConnections();
  hang.close();
});

const squares = `
  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = 960; canvas.height = 540;
  const pen = canvas.getContext('2d');
  pen.fillStyle = 'red'; pen.fillRect(0, 0, 400, 300);
  pen.fillStyle = 'blue'; pen.fillRect(400, 200, 300, 300);`;

const html = (script) => `<!doctype html><meta charset="utf-8"><body style="margin:0"><script>${script}</script>`;

async function run(files, options = {}, prepare = async () => {}) {
  const build = await openBuild(await makeBuild(files));
  const site = await startServers(build, size);
  const outDir = await makeBuild({});
  try {
    await prepare(build);
    return await timed(site, { ...size, timeoutMs: 20_000, gpu: false, mobile: false, outDir, ...options });
  } finally {
    await site.close();
    await build.close();
  }
}

/**
 * runSite, saying where the time went if it took more than its budget.
 * Time spent in the test's own onStage is not the run's, and is left out.
 */
async function timed(site, options) {
  const started = Date.now();
  const stages = [];
  let own = 0;
  const onStage = (name) => {
    const now = Date.now();
    stages.push(`${name} at ${now - started - own} ms`);
    options.onStage?.(name);
    own += Date.now() - now;
  };
  try {
    return await runSite(site, { ...options, onStage });
  } finally {
    const took = Date.now() - started - own;
    if (took > options.timeoutMs) {
      console.error(`Over budget: ${took} ms of ${options.timeoutMs}: ${stages.join(', ') || 'Chrome never started'}`);
    }
  }
}

const game = (script, options, prepare) => run({ 'index.html': html(script) }, options, prepare);

// What playing the game found is run-play.test.js's to check.
const PLAYED = new Set(['focus', 'keys', 'wheel', 'fullscreen', 'mobile']);
const ids = (result) => result.findings.filter((f) => !PLAYED.has(f.id)).map((f) => `${f.level}:${f.id}`);
const finding = (result, id) => {
  const found = result.findings.find((f) => f.id === id);
  assert.ok(found, `no ${id} among ${ids(result).join(', ')}`);
  return found;
};

/**
 * Every browser process on the machine. Only reads: nothing here ends a process.
 * Synchronous, so that a run cannot move on while it is being looked at.
 */
function browserProcesses() {
  const options = { encoding: 'utf8', maxBuffer: 20_000_000, windowsHide: true };
  if (process.platform === 'win32') {
    const query = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' or Name='msedge.exe'" |
      ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }`;
    // The query itself has failed on a fully loaded machine, so it gets another go.
    for (let tries = 3; ; tries--) {
      try {
        return parse(execFileSync('powershell', ['-NoProfile', '-Command', query], options));
      } catch (error) {
        if (tries === 1) throw error;
      }
    }
  }
  return parse(execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], options));
}

const parse = (lines) =>
  lines.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : [];
  });

function png(width, height, odd) {
  const image = new PNG({ width, height });
  image.data.fill(255);
  for (let i = 0; i < odd; i++) image.data[i * 4] = 0;
  return PNG.sync.write(image);
}

test('blank means 99.99% of the pixels are one colour, almost blank 99.5%', () => {
  // At the smallest frame size 0.01% is one pixel, so one lit pixel is still blank.
  assert.equal(blankness(png(100, 100, 0)), 'blank');
  assert.equal(blankness(png(100, 100, 1)), 'blank');
  assert.equal(blankness(png(100, 100, 2)), 'almost');
  assert.equal(blankness(png(100, 100, 50)), 'almost');
  assert.equal(blankness(png(100, 100, 51)), 'drawn');
  assert.equal(blankness(png(100, 100, 5000)), 'drawn');
});

test("Chrome is started with its sandbox on, and draws with it", async () => {
  const browser = await launch({ gpu: false });
  try {
    // What this test's browser was started with, as the system was given it.
    const command = servers.at(-1).process().spawnargs;
    assert.ok(command.includes('--mute-audio'), command.join(' '));
    assert.ok(!command.includes('--no-sandbox'), command.join(' '));
    const page = await browser.newPage();
    await page.setContent(html(squares));
    assert.equal(blankness(await page.screenshot()), 'drawn');
  } finally {
    await shutDown(browser, 5000);
  }
});

// The messages are Playwright's and Chrome's; a sandbox cannot be made to fail on every system.
for (const [what, said] of [
  ['root', 'Target closed\nBrowser logs:\nRunning as root without --no-sandbox is not supported. See https://crbug.com/638180.'],
  ['no usable sandbox', 'Target closed\nBrowser logs:\n\nChromium sandboxing failed!\n===='],
]) {
  test(`a sandbox that cannot start (${what}) is said, not worked around`, async (t) => {
    const real = launcher.start;
    t.after(() => (launcher.start = real));
    const asked = [];
    launcher.start = (options) => {
      asked.push(options.chromiumSandbox);
      return Promise.reject(new Error(said));
    };
    await assert.rejects(launch(), (error) => {
      assert.ok(error instanceof NoBrowser);
      assert.match(error.message, /sandbox could not start.*not as root.*seccomp/s);
      assert.doesNotMatch(error.message, /Install one of them|\n/);
      return true;
    });
    assert.deepEqual(asked, [true, true]);
  });
}

test('the game is framed from another site, in its own process', async () => {
  const build = await openBuild(await makeBuild({ 'index.html': html(squares) }));
  const site = await startServers(build, size);
  const browser = await launch({ gpu: false });
  try {
    const page = await browser.newPage();
    await page.goto(site.pageUrl);
    const frame = page.frames()[1];
    assert.equal(frame.url(), site.gameUrl);
    // Only a frame in another process has a DevTools session of its own.
    const session = await page.context().newCDPSession(frame);
    const { frameTree } = await session.send('Page.getFrameTree');
    assert.equal(frameTree.frame.url, site.gameUrl);
  } finally {
    await shutDown(browser, 5000);
    await site.close();
    await build.close();
  }
});

test('good game boots', async () => {
  const result = await game(squares);
  assert.deepEqual(ids(result), ['ok:boot']);
  assert.deepEqual(result.shots.map((s) => s.name), ['start', 'fullscreen']);
  const { file } = result.shots[0];
  assert.match(file, /start\.jpg$/);
  assert.ok((await stat(file)).size > 1000);
});

test('Chrome decodes .gz and .br files from the local server', async () => {
  const result = await run({
    'index.html': `${html(squares)}<script src="a.js.gz"></script><script src="b.js.br"></script>`,
    'a.js.gz': gzipSync("console.log('gzip ran')"),
    'b.js.br': brotliCompressSync("console.log('brotli ran')"),
  });
  assert.deepEqual(ids(result), ['ok:boot']);
  assert.deepEqual(result.log, ['[log] gzip ran', '[log] brotli ran']);
});

test('blank', async () => {
  const result = await game("document.body.style.background = 'black'", { timeoutMs: BUSY_BUDGET });
  assert.deepEqual(ids(result), ['fail:blank']);
  assert.equal(result.shots.length, 1);
});

test('a dark title screen with one line of text is not blank, and is played', async () => {
  const result = await game(
    `document.body.style.background = 'black';
    const canvas = document.body.appendChild(document.createElement('canvas'));
    canvas.width = 960; canvas.height = 540;
    const pen = canvas.getContext('2d');
    pen.fillStyle = 'white'; pen.font = '24px sans-serif'; pen.textAlign = 'center';
    pen.fillText('Click to start', 480, 270);
    addEventListener('keydown', (event) => event.preventDefault());`,
    { timeoutMs: BUSY_BUDGET },
  );
  assert.deepEqual(ids(result), ['ok:boot', 'warn:blank']);
  assert.match(finding(result, 'blank').text, /almost one colour.*start screenshot/);
  for (const id of ['focus', 'keys', 'wheel', 'fullscreen']) {
    assert.notEqual(result.findings.find((f) => f.id === id).level, 'skip', id);
  }
});

test('page error and console error, repeats grouped', async () => {
  const result = await game(`${squares}
    for (let i = 0; i < 3; i++) console.error('x');
    for (let i = 0; i < 7; i++) console.error('other ' + i);
    console.log('y'.repeat(1000));
    for (let i = 0; i < 300; i++) console.log('line');
    throw new Error('boom');`);
  assert.equal(finding(result, 'page-error').level, 'fail');
  assert.match(finding(result, 'page-error').text, /boom/);
  const { level, text } = finding(result, 'console-error');
  assert.equal(level, 'warn');
  assert.match(text, /x \(x3\)/);
  assert.equal(text.match(/other \d/g).length, 7);
  assert.match(finding(result, 'console-error').brief, /^8 errors logged to the console: .*other 1; and 5 more$/);
  assert.equal(result.log.length, 200);
  assert.ok(result.log.every((line) => line.length <= 300));
});

test('wrong case and absolute paths, each reported once', async () => {
  const result = await run({
    'index.html': html(`${squares}
      for (const src of ['img/hero.png', '/img/Tile.png', '../up.png']) new Image().src = src;
      for (let i = 0; i < 7; i++) new Image().src = 'save' + i + '.png';`),
    'img/Hero.png': 'x',
    'img/Tile.png': 'x',
  });
  assert.deepEqual(ids(result), ['ok:boot', 'fail:path-case', 'fail:path-absolute', 'fail:path-outside', 'warn:path-missing']);
  assert.match(finding(result, 'path-case').text, /img\/hero\.png.*img\/Hero\.png/);
  assert.match(finding(result, 'path-absolute').text, /\/img\/Tile\.png.*img\/Tile\.png/);
  assert.match(finding(result, 'path-outside').text, /up\.png/);
  assert.equal(finding(result, 'path-missing').text.match(/save\d\.png/g).length, 7);
  assert.match(finding(result, 'path-missing').brief, /^7 files .*save\d\.png; and 4 more$/);
});

test('a failure of the checker is not blamed on the game', async () => {
  const result = await run(
    { 'index.html': html(`${squares} new Image().src = 'gone.png';`), 'gone.png': 'x' },
    {},
    (build) => rm(join(build.root, 'gone.png')),
  );
  assert.deepEqual(ids(result), ['ok:boot', 'skip:checker-error']);
  assert.match(finding(result, 'checker-error').text, /this tool.*gone\.png/i);
});

test('insecure and external requests', async (t) => {
  // Node 20.10, the oldest promised, has no URL.parse.
  const { parse: newer } = URL;
  URL.parse = undefined;
  t.after(() => (URL.parse = newer));
  const result = await game(`${squares}
    for (const src of ['http://example.invalid/a.js', 'https://cdn.invalid/a.js', 'https://cdn.invalid/b.js']) {
      document.body.appendChild(document.createElement('script')).src = src;
    }
    new WebSocket('ws://socket.invalid/');
    new WebSocket('wss://secure.invalid/');
    fetch('data:text/plain,hi');`);
  assert.deepEqual(ids(result), ['ok:boot', 'fail:insecure-request', 'warn:external-request']);
  const insecure = finding(result, 'insecure-request').text;
  assert.match(insecure, /example\.invalid/);
  assert.match(insecure, /socket\.invalid/);
  const external = finding(result, 'external-request').text;
  assert.equal(external.match(/cdn\.invalid/g).length, 1);
  assert.match(external, /secure\.invalid/);
});

test('SharedArrayBuffer and Unity errors come with advice', async () => {
  const result = await game(`${squares}
    console.error('Unable to parse Build/g.framework.js.br! This can happen if build compression was enabled');
    console.warn('HTTP Response Header "Content-Type" configured incorrectly on the server for file g.wasm');
    new SharedArrayBuffer(8);`);
  assert.match(finding(result, 'hint-shared-array-buffer').text, /SharedArrayBuffer support.*embed options/i);
  assert.match(finding(result, 'hint-unity-compression').text, /Decompression Fallback/);
  assert.match(finding(result, 'hint-wasm-type').text, /application\/wasm/);
});

test('dialogs, pop-ups and downloads do not get in the way', async () => {
  const result = await run({
    'index.html': html(`
      alert('hello');
      window.open('popup.html');
      const link = document.body.appendChild(document.createElement('a'));
      link.href = 'save.txt'; link.download = 'save.txt'; link.click();
      ${squares}`),
    'popup.html': html("console.log('popup')"),
    'save.txt': 'x',
  });
  assert.deepEqual(ids(result), ['ok:boot']);
  assert.ok(result.log.includes('[dialog] hello'));
});

test('something drawn while a request is still open', async () => {
  const result = await game(`${squares} fetch('${hangUrl}', { mode: 'no-cors' });`, { timeoutMs: 8000 });
  assert.equal(finding(result, 'boot').level, 'warn');
  assert.match(finding(result, 'boot').text, /still loading/i);
});

test('a game that polls is drawn but never quiet', async () => {
  const result = await game(`${squares} setInterval(() => fetch('index.html'), 500);`, { timeoutMs: 8000 });
  assert.deepEqual(ids(result), ['warn:boot']);
  assert.match(finding(result, 'boot').text, /never went quiet/);
});

test('still loading names three requests and counts the rest', async () => {
  const result = await game(`for (let i = 0; i < 5; i++) fetch('${hangUrl}' + i, { mode: 'no-cors' });`, {
    timeoutMs: 8000,
  });
  const { level, text } = finding(result, 'boot');
  assert.equal(level, 'skip');
  assert.equal(text.match(/\/never\d/g).length, 3);
  assert.match(text, /and 2 more/);
});

test('a page without a game frame says so', async () => {
  const bare = createServer((request, response) => response.end('<!doctype html>'));
  await new Promise((done) => bare.listen(0, '127.0.0.1', done));
  const build = await openBuild(await makeBuild({ 'index.html': html(squares) }));
  const site = await startServers(build, size);
  try {
    const result = await runSite(
      { ...site, pageUrl: `http://127.0.0.1:${bare.address().port}/` },
      { ...size, timeoutMs: 6000, outDir: await makeBuild({}) },
    );
    assert.deepEqual(ids(result), ['skip:boot']);
    assert.match(finding(result, 'boot').text, /no game frame/i);
    assert.doesNotMatch(finding(result, 'boot').text, /busy/);
  } finally {
    bare.closeAllConnections();
    bare.close();
    await site.close();
    await build.close();
  }
});

test('running out of time before the page opens is a boot skip', async () => {
  let browser;
  const result = await game(squares, {
    // Long, since the start of Chrome is not what is tested, and a busy machine takes seconds over it.
    timeoutMs: BUSY_BUDGET,
    // A browser too slow to give a context, which a real one cannot be made to be on demand.
    onLaunch: (launched) => {
      browser = launched;
      browser.newContext = () => new Promise(() => {});
    },
  });
  assert.ok(browser, `Chrome never started within ${BUSY_BUDGET / 1000} s`);
  assert.deepEqual(ids(result), ['skip:boot']);
  assert.match(finding(result, 'boot').text, /timeout/);
  // On a busy machine runSite returns on time and leaves Chrome still ending.
  for (let i = 0; i < 300 && browser.isConnected(); i++) await sleep(100);
  assert.equal(browser.isConnected(), false);
});

const realLauncher = { ...launcher };

/** Puts a step of the test's own around one of starting Chrome, until the test ends. */
function replaceLauncher(t, step, stand) {
  const inner = launcher[step];
  launcher[step] = (...args) => stand(inner, ...args);
  t.after(() => Object.assign(launcher, realLauncher));
}

const exited = (child) => child.exitCode !== null || child.signalCode !== null;

/** True once the browser's root process has exited. */
async function rootExits(server) {
  for (let i = 0; i < 300 && !exited(server.process()); i++) await sleep(100);
  return exited(server.process());
}

test('on Windows, Chrome is ended by ending its main process', {
  skip: process.platform !== 'win32' && 'elsewhere Playwright ends the process group',
}, async (t) => {
  let server;
  replaceLauncher(t, 'start', async (real, options) => (server = await real(options)));
  const browser = await launch({ gpu: false });
  assert.equal(exited(server.process()), false);
  await shutDown(browser, 15_000);
  assert.equal(browser.isConnected(), false);
  assert.equal(await rootExits(server), true, 'the browser process is still running');
  // Set only on a process ended through Node's handle to it, not by another program.
  assert.equal(server.process().signalCode, 'SIGTERM');
});

// The command ends as soon as it has its report, and whatever is still being deleted then stays.
test("Chrome's profile folder is gone when shutDown returns", async (t) => {
  let server;
  replaceLauncher(t, 'start', async (real, options) => (server = await real(options)));
  const left = [];
  for (let i = 0; i < 6; i++) {
    const browser = await launch({ gpu: false });
    const page = await browser.newPage();
    await page.setContent(html(squares));
    const flag = '--user-data-dir=';
    const profile = server.process().spawnargs.find((arg) => arg.startsWith(flag)).slice(flag.length);
    assert.equal(existsSync(profile), true);
    await shutDown(browser, 15_000);
    if (existsSync(profile)) left.push(profile);
  }
  assert.deepEqual(left, []);
});

for (const step of ['start', 'connect']) {
  test(`a Chrome too slow to ${step} does not hold up the report, and is ended`, async (t) => {
    const budget = 6000;
    let server;
    let late;
    replaceLauncher(t, 'start', async (real, options) => (server = await real(options)));
    replaceLauncher(t, step, (real, ...args) => {
      late = sleep(budget + 1000).then(() => real(...args));
      return late;
    });
    const build = await openBuild(await makeBuild({ 'index.html': html(squares) }));
    const site = await startServers(build, size);
    try {
      const started = Date.now();
      const result = await timed(site, { ...size, timeoutMs: budget, outDir: await makeBuild({}) });
      const took = Date.now() - started;
      assert.ok(took <= budget, `took ${took} ms`);
      assert.deepEqual(ids(result), ['skip:boot']);
      assert.match(finding(result, 'boot').text, /Chrome was starting/);
      await late.catch(() => {});
      assert.ok(server, 'Chrome never started');
      assert.equal(await rootExits(server), true, 'the late browser is still running');
    } finally {
      await site.close();
      await build.close();
    }
  });
}

for (const hook of ['onLaunch', 'onStage']) {
  test(`an ${hook} that throws still ends Chrome`, async (t) => {
    let server;
    replaceLauncher(t, 'start', async (real, options) => (server = await real(options)));
    const boom = (name) => {
      if (hook === 'onLaunch' || name === 'closing') throw new Error('boom');
    };
    await assert.rejects(game(squares, { [hook]: boom }), /boom/);
    assert.equal(await rootExits(server), true, 'the browser process is still running');
  });
}

/**
 * Runs a game and proves that nothing of its browser is left: it looks for processes carrying
 * this run's profile folder, taken from the process of the browser this run started.
 */
async function runAndCheckClosed(script) {
  let browser;
  let root;
  let profile;
  let renderers = 0;
  let looking = 0;
  // The last moment before the run ends the browser, with the game still running.
  const onStage = (name) => {
    if (name !== 'closing') return;
    const from = Date.now();
    const all = browserProcesses();
    profile = all
      .find((p) => p.pid === root)
      ?.command.match(/--user-data-dir=("[^"]+"|\S+)/)[1]
      .replaceAll('"', '');
    renderers = all.filter((p) => p.command.includes(profile) && p.command.includes('--type=renderer')).length;
    looking = Date.now() - from;
  };
  const started = Date.now();
  const onLaunch = (launched) => {
    browser = launched;
    root = servers.at(-1).process().pid;
  };
  const result = await game(script, { timeoutMs: BUSY_BUDGET, onLaunch, onStage });
  const took = Date.now() - started - looking;
  assert.ok(took < BUSY_BUDGET + 2000, `took ${took} ms`);
  assert.ok(renderers >= 2, `saw ${renderers} renderers: the page's and the game's were expected`);
  // On a busy machine runSite returns on time and leaves Chrome still ending.
  const until = Date.now() + 30_000;
  while (browser.isConnected() && Date.now() < until) await sleep(100);
  assert.equal(browser.isConnected(), false);
  let left = browserProcesses().filter((p) => p.command.includes(profile));
  while (left.length && Date.now() < until) {
    await sleep(500);
    left = browserProcesses().filter((p) => p.command.includes(profile));
  }
  assert.deepEqual(left.map((p) => p.pid), [], 'processes are still running');
  while (existsSync(profile) && Date.now() < until) await sleep(100);
  assert.equal(existsSync(profile), false, `the profile folder was left behind: ${profile}`);
  return result;
}

test('never finishes', async () => {
  const result = await runAndCheckClosed(`fetch('${hangUrl}', { mode: 'no-cors' });`);
  const { level, text } = finding(result, 'boot');
  assert.equal(level, 'skip');
  assert.match(text, /\/never/);
  assert.match(text, /timeout/);
});

for (const [name, script] of [
  ['at once', 'while (true) {}'],
  ['after drawing', `${squares} setTimeout(() => { while (true) {} }, 300);`],
]) {
  test(`a game that blocks its thread ${name}`, async () => {
    const result = await runAndCheckClosed(script);
    const { level, text } = finding(result, 'boot');
    assert.equal(level, 'skip');
    assert.match(text, /stopped responding/);
    assert.match(text, /timeout/);
  });
}

test('a budget too small for anything still ends in a report', async () => {
  const result = await game(squares, { timeoutMs: 1600 });
  assert.equal(finding(result, 'boot').level, 'skip');
});

test('a blank screen is listed after what may have caused it', async () => {
  const result = await run({ 'index.html': '<!doctype html><script src="/app.js"></script>', 'app.js': 'x' });
  const order = result.findings.map((f) => f.id);
  assert.ok(order.indexOf('path-absolute') >= 0 && order.indexOf('blank') > order.indexOf('path-absolute'), `${order}`);
});
