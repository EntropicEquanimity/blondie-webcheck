import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, shutDown } from '../src/browser.js';
import { openBuild } from '../src/build.js';
import { gameFrame } from '../src/frame.js';
import { watchLeaving } from '../src/play.js';
import { startServers } from '../src/serve.js';
import { makeBuild } from './support/helpers.js';
import { finding, levels, playFiles, size } from './support/play.js';

/** A game that fills any window and has nothing to scroll, unless `head` says otherwise. */
const filling = (script, head = '<body style="margin:0;overflow:hidden">', options) =>
  playFiles({
    'index.html': `<!doctype html><meta charset="utf-8">${head}
<canvas width="960" height="540" style="position:fixed;inset:0;width:100%;height:100%"></canvas>
<script>
  const canvas = document.querySelector('canvas');
  const pen = canvas.getContext('2d');
  pen.fillStyle = 'red'; pen.fillRect(0, 0, 400, 300);
  ${script}
</script>`,
  }, options);

const keep = "addEventListener('keydown', (e) => e.preventDefault());";

test('a game whose own frame scrolls under the keys and wheel', async () => {
  // The default body margin, round a canvas of the frame's size.
  const result = await playFiles({
    'index.html': `<!doctype html><canvas width="960" height="540"></canvas><script>
      document.querySelector('canvas').getContext('2d').fillRect(0, 0, 400, 300);
      addEventListener('keydown', () => {});
    </script>`,
  });
  assert.deepEqual(levels(result, 'keys', 'wheel'), { keys: 'fail', wheel: 'warn' });
  assert.match(finding(result, 'keys').text, /ArrowUp; ArrowDown; ArrowLeft; ArrowRight scroll/);
});

test('keys that scroll nothing here but are not prevented are a warn', async () => {
  // Space is the one key whose scroll Chrome does not pass from a frame on to the page.
  const result = await filling("addEventListener('keydown', (e) => e.code !== 'Space' && e.preventDefault());");
  const { level, text } = finding(result, 'keys');
  assert.equal(level, 'warn');
  assert.match(text, /preventDefault\(\): Space\. .*may scroll the page in some browsers/);
});

test('a key prevented on keypress counts as prevented', async () => {
  const result = await filling(`
    addEventListener('keydown', (e) => e.code !== 'Space' && e.preventDefault());
    addEventListener('keypress', (e) => e.preventDefault());`);
  assert.equal(finding(result, 'keys').level, 'ok');
});

test('keys typed into a form field are not warned about', async () => {
  const result = await filling(`
    const field = document.body.appendChild(document.createElement('input'));
    field.style.cssText = 'position:fixed;inset:0;opacity:0.5';
    addEventListener('click', () => field.focus());
    addEventListener('keydown', () => {});`);
  assert.equal(finding(result, 'keys').level, 'ok');
});

test('a key that does not reach the game is a fail, and a click that keeps focus away', async () => {
  const result = await filling(`${keep} addEventListener('click', () => setInterval(() => parent.focus(), 1));`);
  const { level, text } = finding(result, 'keys');
  assert.equal(level, 'fail');
  assert.match(text, /Space.*never reached the game/);
  // Where the keys went is what scrolled the page, not the game's handling of them.
  assert.doesNotMatch(text, /scroll/);
});

test('a press that keeps focus away gets advice that works with preventDefault', async () => {
  const result = await filling(
    "for (const type of ['pointerdown', 'mousedown']) canvas.addEventListener(type, (e) => e.preventDefault());",
  );
  assert.deepEqual(levels(result, 'focus', 'keys'), { focus: 'fail', keys: 'warn' });
  assert.match(finding(result, 'focus').text, /If you must prevent it, call window\.focus\(\) there\./);
  assert.match(finding(result, 'keys').text, /mouse-only/);
});

test('fullscreen from a click is left before anything is measured', async () => {
  const result = await filling(`${keep}
    canvas.addEventListener('click', () => document.documentElement.requestFullscreen(), { once: true });
    document.addEventListener('fullscreenchange', () => console.log('full ' + Boolean(document.fullscreenElement)));`);
  assert.deepEqual(result.log, ['[log] full true', '[log] full false']);
  assert.deepEqual(levels(result, 'focus', 'keys', 'fullscreen'), { focus: 'ok', keys: 'ok', fullscreen: 'ok' });
});

test('a pointer lock that cannot be left skips keys, wheel and sizes', async () => {
  const result = await filling(`
    canvas.addEventListener('click', () => {
      canvas.requestPointerLock();
      document.exitPointerLock = () => {};
    }, { once: true });`);
  for (const id of ['keys', 'wheel', 'fullscreen']) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, /pointer lock/, id);
  }
});

test('a click that takes the frame elsewhere is said, and nothing after it is checked', async () => {
  const result = await filling("canvas.addEventListener('click', () => (location.href = 'about:blank'));");
  assert.equal(finding(result, 'focus').level, 'warn');
  assert.match(finding(result, 'focus').text, /about:blank/);
  for (const id of ['keys', 'wheel', 'fullscreen']) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, /left the game/, id);
  }
});

test('a pop-up does not make focus fail', async () => {
  const result = await filling(`${keep} canvas.addEventListener('click', () => window.open('index.html'));`);
  assert.deepEqual(levels(result, 'focus', 'keys'), { focus: 'ok', keys: 'ok' });
});

test('a game that scrolls itself on a key it prevents is not told to prevent it', async () => {
  const result = await filling(
    "addEventListener('keydown', (e) => { e.preventDefault(); scrollBy(0, 40); });",
    '<body style="margin:0;height:2000px">',
  );
  const { level, text } = finding(result, 'keys');
  assert.equal(level, 'warn');
  assert.match(text, /game scrolls itself/);
  assert.doesNotMatch(text, /Call preventDefault/);
});

test('steps that leave the game are named, not the click of the focus check', async () => {
  const result = await filling("canvas.addEventListener('click', () => (location.href = 'about:blank'));", undefined, {
    steps: [{ click: [500, 300] }],
  });
  const { level, text } = finding(result, 'focus');
  assert.equal(level, 'warn');
  assert.match(text, /^The steps .*about:blank/);
  assert.equal(finding(result, 'keys').level, 'skip');
  assert.match(finding(result, 'keys').text, /left the game/);
});

test('a download or an empty answer does not count as leaving the game, a real or slow address does', async (t) => {
  const other = createServer((request, response) => {
    if (request.url === '/file') {
      response.writeHead(200, { 'content-disposition': 'attachment; filename="a.txt"' }).end('a');
    } else if (request.url === '/nothing') response.writeHead(204).end();
    else if (request.url === '/page') response.writeHead(200, { 'content-type': 'text/html' }).end('there');
    // Anything else is never answered.
  });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const build = await openBuild(await makeBuild({ 'index.html': '<p>game</p>' }));
  const site = await startServers(build, size);
  const browser = await launch();
  t.after(async () => {
    await shutDown(browser, 5000);
    other.closeAllConnections();
    other.close();
    await site.close();
    await build.close();
  });
  const context = await browser.newContext({ acceptDownloads: false });
  const elsewhere = `http://127.0.0.1:${other.address().port}`;
  const open = async () => {
    const page = await context.newPage();
    await page.goto(site.pageUrl);
    return { page, away: watchLeaving({ page, site }) };
  };
  const go = async (page, path) => {
    const asked = page.waitForRequest(elsewhere + path);
    await gameFrame(page).evaluate((url) => (location.href = url), elsewhere + path);
    await asked;
  };

  const stays = await open();
  for (const path of ['/file', '/nothing']) {
    await go(stays.page, path);
    await sleep(1000);
    assert.equal(stays.away(), undefined, path);
  }
  await go(stays.page, '/slow');
  assert.equal(stays.away(), `${elsewhere}/slow`);

  const leaves = await open();
  await go(leaves.page, '/page');
  await gameFrame(leaves.page).waitForURL(`${elsewhere}/page`);
  assert.equal(leaves.away(), `${elsewhere}/page`);
  // Coming back does not undo it.
  await gameFrame(leaves.page).goto(site.gameUrl);
  assert.equal(leaves.away(), `${elsewhere}/page`);
});
