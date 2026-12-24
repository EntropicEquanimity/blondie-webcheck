// Temporary: how often a phone load starts on the wrong screen, at first and after each kind of reload.
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { launch, shutDown } from '../src/browser.js';
import { openBuild } from '../src/build.js';
import { probeScript, reports } from '../src/probe.js';
import { startServers } from '../src/serve.js';
import { makeBuild } from '../test/support/helpers.js';

const build = await openBuild(await makeBuild({ 'index.html': '<!doctype html><body><canvas></canvas><script></script>' }));
const site = await startServers(build, { width: 960, height: 540 });
const good = (s) => s?.density === 3 && s.sized?.density === 3 && s.sized.width === 844;
const now = (page) =>
  page.frames()[1].evaluate(() => innerWidth === 844 && devicePixelRatio === 3).catch(() => false);
const startOf = async (page) => {
  let start;
  for (let i = 0; i < 200 && !(start = (await reports(page))[0]?.start)?.sized; i++) await sleep(25);
  return start;
};
const until = async (page) => {
  for (let i = 0; i < 400; i++) {
    if (await now(page)) return true;
    await sleep(25);
  }
  return false;
};
const reload = {
  'iframe src again': (page) => page.evaluate(() => (document.getElementById('game').src += '')),
  'location.reload in the frame': (page) => page.frames()[1].evaluate(() => setTimeout(() => location.reload())),
  'two animation frames, then src again': async (page) => {
    await page.frames()[1].evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.evaluate(() => (document.getElementById('game').src += ''));
  },
  'new iframe element': (page) =>
    page.evaluate(() => {
      const old = document.getElementById('game');
      old.replaceWith(old.cloneNode());
    }),
};

for (const busy of [0, 4]) {
  const workers = Array.from({ length: busy }, () => new Worker('for(;;);', { eval: true }));
  for (const [name, again] of Object.entries(reload)) {
    const browser = await launch();
    const count = { loads: 0, firstWrong: 0, neverRight: 0, reloads: 0, reloadWrong: 0 };
    const seen = {};
    const began = Date.now();
    while (count.loads < 25 && Date.now() - began < 60_000) {
      const context = await browser.newContext({ viewport: { width: 844, height: 390 }, hasTouch: true, deviceScaleFactor: 3, isMobile: true });
      await context.addInitScript(probeScript);
      const page = await context.newPage();
      await page.goto(`${site.pageUrl}?w=2532&h=1170`, { waitUntil: 'commit' });
      count.loads++;
      const first = await startOf(page);
      if (!good(first)) count.firstWrong++;
      if (!(await until(page))) count.neverRight++;
      else {
        // Twice, right and wrong first loads alike.
        for (let i = 0; i < 2; i++) {
          const moved = page.waitForEvent('framenavigated', { predicate: (f) => f !== page.mainFrame(), timeout: 10_000 });
          await again(page);
          await moved;
          const start = await startOf(page);
          count.reloads++;
          if (!good(start)) {
            count.reloadWrong++;
            const key = `${good(first) ? 'after a right' : 'after a wrong'} first load: ${JSON.stringify(start)} right later=${await until(page)}`;
            seen[key] = (seen[key] ?? 0) + 1;
          }
        }
      }
      await context.close();
    }
    console.log(`busy=${busy} ${name}:`, JSON.stringify(count), JSON.stringify(seen));
    await shutDown(browser, 5000);
  }
  for (const worker of workers) await worker.terminate();
}
await site.close();
await build.close();
process.exit(0);
