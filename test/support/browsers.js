/**
 * Keeps track of every Chrome a test file starts, so that no test hands a live or still-starting one to
 * the next. Import it before anything keeps a copy of `launcher`.
 */
import { afterEach } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launcher } from '../../src/browser.js';

// The tool ends a browser itself; on a busy machine that can outlast the test.
const GRACE_MS = 30_000;
// More than any start here is delayed by.
const START_MS = 60_000;

const starting = [];
/** The browsers that have started, latest last. */
export const servers = [];

const tracked = (start) => (options) => {
  const promise = Promise.resolve(start(options));
  starting.push(promise);
  promise.then(
    (server) => servers.includes(server) || servers.push(server),
    () => {},
  );
  return promise;
};

// Whatever a test puts in front of starting Chrome is tracked from the outside.
let current = launcher.start;
Object.defineProperty(launcher, 'start', {
  enumerable: true,
  get: () => tracked(current),
  set: (start) => (current = start),
});

const alive = (server) => server.process().exitCode === null && server.process().signalCode === null;

async function gone(server, ms) {
  for (const until = Date.now() + ms; alive(server) && Date.now() < until; ) await sleep(100);
  return !alive(server);
}

/** Waits for every start under way and ends what is left with the real killer; a leftover is a failure. */
afterEach(async () => {
  const limit = sleep(START_MS, 'late', { ref: false });
  const settled = await Promise.race([Promise.allSettled(starting.splice(0)), limit]);
  if (settled === 'late') throw new Error('a Chrome was still starting a minute after its test');
  const left = [];
  for (const server of servers.splice(0)) {
    if (await gone(server, GRACE_MS)) continue;
    left.push(server.process().pid);
    // Playwright's own kill would stop this program while it ran taskkill.
    if (process.platform === 'win32') server.process().kill();
    else await server.kill();
    await gone(server, GRACE_MS);
  }
  if (left.length) throw new Error(`this test left Chrome running: ${left.join(', ')}`);
});
