/** Runs that cannot judge the game, or lose the page, and what the report says of them. */
import './support/browsers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exitCode } from '../src/report.js';
import { finding, levels, playFiles } from './support/play.js';

const CHECKS = ['boot', 'focus', 'keys', 'wheel', 'fullscreen', 'mobile'];

const squares = `
  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = 960; canvas.height = 540;
  const pen = canvas.getContext('2d');
  pen.fillStyle = 'red'; pen.fillRect(0, 0, 400, 300);
  addEventListener('keydown', (event) => event.preventDefault());`;

const play = (script, options) =>
  playFiles({ 'index.html': `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden"><script>${script}</script>` }, options);

// What Godot 4's web shell (misc/dist/html/full-size.html with engine/features.js) says, by console.error.
const GODOT = JSON.stringify(
  'Error\nThe following features required to run Godot projects on the Web are missing:\n' +
    'Cross-Origin Isolation - Check that the web server configuration sends the correct headers.\n' +
    'SharedArrayBuffer - Check that the web server configuration sends the correct headers.',
);

function assertNotJudged(result, checks = CHECKS) {
  for (const id of checks) {
    const { level, text } = finding(result, id);
    assert.equal(level, 'skip', `${id}: ${text}`);
    assert.match(text, /needs SharedArrayBuffer.*itch\.io has an option.*does not imitate/, id);
  }
  assert.equal(finding(result, 'hint-shared-array-buffer').level, 'warn');
  assert.deepEqual(result.findings.filter((f) => f.level === 'fail' || f.level === 'ok'), []);
}

test("a threaded Godot export's error screen is not judged", async () => {
  const result = await play(
    `const message = ${GODOT};
    console.error(message);
    document.body.appendChild(document.createElement('pre')).textContent = message;`,
    { mobile: true },
  );
  assertNotJudged(result);
});

test('a threaded Emscripten build that Chrome refuses is not failed', async () => {
  const result = await play(`${squares}
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    new Worker(URL.createObjectURL(new Blob(['']))).postMessage(memory);`);
  assertNotJudged(result, CHECKS.slice(0, -1));
  assert.equal(finding(result, 'page-error').level, 'warn');
});

test('the same said only after the game has drawn takes back what was checked', async () => {
  const result = await play(`${squares} canvas.addEventListener('click', () => console.error(${GODOT}));`, {
    mobile: true,
  });
  assertNotJudged(result);
});

test('a game that only warns about SharedArrayBuffer and works is checked in full', async () => {
  const result = await play(`${squares}
    console.warn('[Deprecation] SharedArrayBuffer will require cross-origin isolation as of M92.');`);
  assert.deepEqual(levels(result, 'boot', 'keys'), { boot: 'ok', keys: 'ok' });
  assert.equal(finding(result, 'hint-shared-array-buffer').level, 'warn');
});

// What games that carry on without it say.
const FALLBACKS = [
  'SharedArrayBuffer is not available, falling back to single-threaded mode',
  'Multithreading requires SharedArrayBuffer. Using single thread.',
  'Running without SharedArrayBuffer: audio may stutter',
  'Threads need cross-origin isolation; continuing without them',
];

test('a game that logs the lack as an error and works is checked in full', async () => {
  const result = await play(`${squares} for (const said of ${JSON.stringify(FALLBACKS)}) console.error(said);`, {
    mobile: true,
  });
  assert.deepEqual(levels(result, 'boot', 'focus', 'keys', 'mobile'), {
    // This canvas is wider than a phone, so the phone check, which ran, warns.
    boot: 'ok', focus: 'ok', keys: 'ok', mobile: 'warn',
  });
  assert.equal(finding(result, 'hint-shared-array-buffer').level, 'warn');
  assert.equal(exitCode(result), 0);
});

test('such a game with a real fault still fails', async () => {
  const result = await play(`${squares} console.error('${FALLBACKS[3]}'); setTimeout(() => { throw new Error('boom'); });`);
  assert.equal(finding(result, 'boot').level, 'ok');
  assert.equal(finding(result, 'page-error').level, 'fail');
  assert.equal(finding(result, 'hint-shared-array-buffer').level, 'warn');
  assert.equal(exitCode(result), 1);
});

test('evidence that comes late takes back no failure', async () => {
  const result = await play(`${squares}
    setTimeout(() => { throw new Error('boom'); });
    canvas.addEventListener('mousedown', (event) => event.preventDefault());
    canvas.addEventListener('click', () => console.error(${GODOT}));`);
  assert.equal(finding(result, 'focus').level, 'fail');
  for (const id of ['boot', 'keys', 'wheel', 'fullscreen']) assert.equal(finding(result, id).level, 'skip', id);
  const errors = result.findings.filter((f) => f.id === 'page-error');
  assert.deepEqual(errors.map((f) => f.level), ['fail']);
  assert.match(errors[0].text, /boom/);
});

test('only the uncaught errors about SharedArrayBuffer are warnings', async () => {
  const result = await play(`${squares}
    setTimeout(() => { throw new Error('boom'); });
    setTimeout(() => { throw new ReferenceError('SharedArrayBuffer is not defined'); });`);
  assert.equal(finding(result, 'boot').level, 'skip');
  const errors = result.findings.filter((f) => f.id === 'page-error');
  assert.deepEqual(errors.map((f) => f.level), ['fail', 'warn']);
  assert.match(errors[0].text, /boom/);
  assert.doesNotMatch(errors[0].text, /SharedArrayBuffer/);
  assert.match(errors[1].text, /SharedArrayBuffer is not defined/);
});

test('evidence from the phone load alone takes back only the phone check', async () => {
  const result = await play(`${squares} setTimeout(() => { if (innerWidth === 844) console.error(${GODOT}); }, 300);`, {
    mobile: true,
  });
  assert.deepEqual(levels(result, 'boot', 'focus', 'keys', 'mobile'), {
    boot: 'ok', focus: 'ok', keys: 'ok', mobile: 'skip',
  });
  assert.match(finding(result, 'mobile').text, /needs SharedArrayBuffer/);
});

/**
 * When the game logs 'crash me', ends the process of its frame only, as running out of memory would.
 * Only a hook on the browser can reach the page.
 */
function crashOnRequest(browser) {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await newContext(options);
    context.on('console', async (message) => {
      if (message.text() !== 'crash me') return;
      const session = await context.newCDPSession(message.page().frames()[1]);
      session.send('Page.crash').catch(() => {});
    });
    return context;
  };
}

function assertCrashed(result, during, skipped) {
  const { level, text } = finding(result, 'crash');
  assert.equal(level, 'fail');
  assert.match(text, new RegExp(`crashed during the ${during} check`));
  assert.match(text, /memory/);
  for (const id of skipped) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, /page crashed/, id);
  }
  assert.doesNotMatch(result.findings.map((f) => f.text).join(' '), /tool could not finish/);
}

for (const [during, script, skipped] of [
  ['boot', "setTimeout(() => console.log('crash me'), 300);", CHECKS],
  ['focus', "canvas.addEventListener('click', () => console.log('crash me'));", CHECKS.slice(1)],
  ['mobile', "if (innerWidth !== 960 && innerWidth !== 1920) setTimeout(() => console.log('crash me'), 300);", ['mobile']],
]) {
  test(`a game whose page crashes during ${during} is failed for it`, async () => {
    const result = await play(`${squares} ${script}`, { mobile: true, onLaunch: crashOnRequest });
    assertCrashed(result, during, skipped);
    if (during !== 'boot') assert.equal(finding(result, 'boot').level, 'ok');
    assert.equal(result.findings.filter((f) => f.id === 'crash').length, 1);
  });
}

// A wait longer than the budget leaves nothing for the checks after it.
const OUT_OF_TIME = { timeoutMs: 10_000, steps: [{ wait: 10_000 }] };

test('a game that is not Unity gets no unity line when time runs out', async () => {
  const result = await play(squares, OUT_OF_TIME);
  assert.equal(finding(result, 'keys').level, 'skip');
  assert.deepEqual(result.findings.filter((f) => f.id === 'unity'), []);
});

test('a Unity game gets at most one unity line when time runs out', async () => {
  const result = await playFiles(
    {
      'loader.js': 'function createUnityInstance() { return new Promise(() => {}); }',
      'index.html': `<!doctype html><meta charset="utf-8"><body style="margin:0"><script>${squares}</script>
        <script src="loader.js"></script><script>
        canvas.addEventListener('pointerdown', () => createUnityInstance());</script>`,
    },
    { timeoutMs: 10_000, steps: [{ click: [1, 1] }, { wait: 10_000 }] },
  );
  assert.equal(result.findings.filter((f) => f.id === 'unity').length, 1);
});
