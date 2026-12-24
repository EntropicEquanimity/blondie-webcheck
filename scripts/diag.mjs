// Temporary: what Chrome reports when a game's renderer process dies on Linux.
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, shutDown, within } from '../src/browser.js';

const read = (path) => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return undefined;
  }
};
console.log('core_pattern:', read('/proc/sys/kernel/core_pattern'));

const serve = (host, body) =>
  new Promise((done) => {
    const server = createServer((q, a) => a.writeHead(200, { 'content-type': 'text/html' }).end(body()));
    server.listen(0, '127.0.0.1', () => done({ server, url: `http://${host}:${server.address().port}/` }));
  });
const game = await serve('localhost', () => '<canvas></canvas><script>const t=Date.now();while(Date.now()-t<1500);</script>');
const outer = await serve('127.0.0.1', () => `<iframe id="game" src="${game.url}"></iframe>`);

const state = (pid) => {
  const status = read(`/proc/${pid}/status`);
  if (!status) return 'gone';
  const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1];
  return `${field('State')} CoreDumping=${field('CoreDumping')} Threads=${field('Threads')} VmRSS=${field('VmRSS')}`;
};
const handlers = () =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map((pid) => read(`/proc/${pid}/comm`))
    .filter((comm) => /core|apport|crash/i.test(comm ?? ''))
    .join(' ');

const methods = {
  'Page.crash': ({ frame }) => frame.send('Page.crash'),
  'chrome://crash': ({ frame }) => frame.send('Page.navigate', { url: 'chrome://crash' }),
  SIGKILL: ({ pid }) => process.kill(pid, 'SIGKILL'),
  SIGSEGV: ({ pid }) => process.kill(pid, 'SIGSEGV'),
  'heap out of memory': ({ child }) => child.evaluate(() => setTimeout(() => {
    const kept = [];
    for (;;) kept.push(new Array(1e6).fill(0.5));
  })),
};

for (const [name, crash] of Object.entries(methods)) {
  console.log(`=== ${name}`);
  const browser = await launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  let started;
  const log = (...what) => started && console.log(`+${((Date.now() - started) / 1000).toFixed(2)}s`, ...what);
  page.on('crash', () => log('playwright: page crash'));
  page.on('framedetached', () => log('playwright: framedetached'));
  await page.goto(outer.url);
  await sleep(1000);
  const child = page.frames()[1];
  const browserSession = await browser.newBrowserCDPSession();
  const sessions = {
    browser: browserSession,
    page: await context.newCDPSession(page),
    frame: await context.newCDPSession(child),
  };
  for (const [who, session] of Object.entries(sessions)) {
    const emit = session.emit.bind(session);
    session.emit = (event, ...args) => {
      if (typeof event === 'string') log(`${who} event: ${event} ${JSON.stringify(args[0])?.slice(0, 200)}`);
      return emit(event, ...args);
    };
  }
  await browserSession.send('Target.setDiscoverTargets', { discover: true });
  await sessions.page.send('Inspector.enable');
  await sessions.frame.send('Inspector.enable');
  const { processInfo } = await browserSession.send('SystemInfo.getProcessInfo');
  const [{ id: pid }] = processInfo.filter((p) => p.type === 'renderer').sort((a, b) => b.cpuTime - a.cpuTime);
  console.log('game renderer:', state(pid));
  started = Date.now();
  Promise.resolve(crash({ frame: sessions.frame, pid, child })).then(
    () => log('method: returned'),
    (error) => log('method: failed', error.message.split('\n')[0]),
  );
  let last;
  const limit = name.startsWith('heap') ? 90_000 : 45_000;
  while (Date.now() - started < limit) {
    const now = `${state(pid)} | handlers: ${handlers()}`;
    if (now.replace(/VmRSS=.*?\|/, '') !== last) log('proc:', now);
    last = now.replace(/VmRSS=.*?\|/, '');
    if (now.startsWith('gone') && Date.now() - started > 8000) break;
    await sleep(500);
  }
  const answer = await within(child.evaluate('1'), 2000).then(() => 'answers', (e) => e.message.split('\n')[0] || 'no answer');
  log('frame now:', answer, '| proc:', state(pid));
  await shutDown(browser, 10_000);
}
game.server.close();
outer.server.close();
process.exit(0);
