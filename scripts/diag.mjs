// Temporary: what makes a phone load's game frame start on the phone's screen.
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { probeScript, reports } from '../src/probe.js';

let delay = 0;
const serve = (host, body) =>
  new Promise((done) => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      response.flushHeaders();
      setTimeout(() => response.end(body()), host === 'localhost' ? delay : 0);
    });
    server.listen(0, '127.0.0.1', () => done({ server, url: `http://${host}:${server.address().port}/` }));
  });
const game = await serve('localhost', () => '<!doctype html><body><canvas></canvas><script></script>');
const outer = await serve('127.0.0.1', () =>
  `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;height:3000px}iframe{display:block;border:0}</style><iframe id="game" src="${game.url}" width="2532" height="1170"></iframe>`);
const good = (s) => s?.density === 3 && s.sized?.density === 3 && s.sized.width === 844;
const startOf = async (page) => {
  let start;
  for (let i = 0; i < 200 && !(start = (await reports(page))[0]?.start)?.sized; i++) await sleep(25);
  return start;
};

const variants = [
  ['as now', [], 0],
  ['RenderDocument off', ['--disable-features=RenderDocument'], 0],
  ['body 100 ms late', [], 100],
  ['body 500 ms late', [], 500],
  ['forced scale factor', ['--force-device-scale-factor=3'], 0],
];
for (const [name, extra, late] of variants) {
  delay = late;
  const args = ['--mute-audio', '--site-per-process', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', ...extra];
  const browser = await chromium.launch({ channel: 'chrome', args, chromiumSandbox: true });
  const count = { loads: 0, firstWrong: 0, reloads: 0, reloadWrong: 0 };
  const seen = {};
  const began = Date.now();
  const note = (which, start) => {
    if (good(start)) return false;
    const key = `${which} ${JSON.stringify(start)}`;
    seen[key] = (seen[key] ?? 0) + 1;
    return true;
  };
  while (count.loads < 30 && Date.now() - began < 90_000) {
    const context = await browser.newContext({ viewport: { width: 844, height: 390 }, hasTouch: true, deviceScaleFactor: 3, isMobile: true });
    await context.addInitScript(probeScript);
    const page = await context.newPage();
    await page.goto(outer.url, { waitUntil: 'commit' });
    count.loads++;
    if (note('first', await startOf(page))) count.firstWrong++;
    await sleep(500);
    const moved = page.waitForEvent('framenavigated', { predicate: (f) => f !== page.mainFrame(), timeout: 10_000 });
    await page.evaluate(() => (document.getElementById('game').src += ''));
    await moved;
    count.reloads++;
    if (note('reload', await startOf(page))) count.reloadWrong++;
    await context.close();
  }
  console.log(`${name}:`, JSON.stringify(count), JSON.stringify(seen));
  await browser.close();
}
process.exit(0);
