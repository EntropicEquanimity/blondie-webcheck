import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const CHANNELS = ['chrome', 'msedge'];
// What Chrome, or Playwright for it, says when the sandbox is why it did not start.
const SANDBOX_FAILED = /Chromium sandboxing failed|No usable sandbox|Running as root without --no-sandbox|crbug\.com\/(357670|638180)/;
// Playwright ends a start that outlives its own limit with a call that stops this whole program, so
// its limit is set this far past ours.
const GRACE_MS = 30_000;
// How long a browser that is still starting is waited for once its caller has cancelled.
const CANCELLED_WAIT_MS = 5000;
// The most that is spent on deleting Chrome's profile folder, should it never go.
const PROFILE_MS = 10_000;
const PROFILE_FLAG = '--user-data-dir=';
// The live process behind each browser, so that only a process we hold is ever ended.
const servers = new WeakMap();
// Callers at the same time share one ending: two would trip over each other.
const endings = new WeakMap();
/** The two steps of starting a browser. Tests stand in for them. */
export const launcher = {
  start: (options) => chromium.launchServer(options),
  connect: (address, options) => chromium.connect(address, options),
};

/**
 * A headless, muted Chrome (or Edge) that keeps sites in separate processes, as a desktop one does.
 * Close it with shutDown: browser.close() only disconnects from it.
 * Rejects with OutOfTime at timeoutMs; a browser that turns up after that is ended.
 * @param {{gpu?: boolean, timeoutMs?: number, signal?: AbortSignal}} [options] a signal that fires
 *   shortens the wait
 * @returns {Promise<import('playwright-core').Browser>}
 */
export async function launch({ gpu = false, timeoutMs = 30_000, signal } = {}) {
  const args = ['--mute-audio', '--site-per-process'];
  if (!gpu) args.push('--use-angle=swiftshader', '--enable-unsafe-swiftshader');
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(0, deadline - Date.now());
  const timeout = timeoutMs + GRACE_MS;
  const failures = [];
  let sandbox = false;
  // A program that listens for these itself closes what it started. Left to Playwright, they would end
  // the program before its temp files were removed.
  const signals = { handleSIGINT: !process.listenerCount('SIGINT'), handleSIGTERM: !process.listenerCount('SIGTERM') };
  for (const channel of CHANNELS) {
    // Playwright turns the sandbox off unless asked, and the game's code is not this tool's.
    const options = { channel, args, chromiumSandbox: true, headless: true, host: '127.0.0.1', timeout };
    const starting = launcher.start({ ...options, ...signals });
    let server;
    try {
      server = await within(starting, left(), signal);
    } catch (error) {
      if (error instanceof OutOfTime) {
        // Still coming: end it when it arrives. Should the program exit first, Playwright does.
        starting.then(end).catch(() => {});
        throw error;
      }
      sandbox ||= SANDBOX_FAILED.test(error.message);
      failures.push(`${channel}: ${error.message.split('\n')[0]}`);
      continue;
    }
    try {
      const browser = await within(launcher.connect(server.wsEndpoint(), { timeout }), left(), signal);
      servers.set(browser, server);
      return browser;
    } catch (error) {
      // A connection that comes late closes with the server.
      end(server).catch(() => {});
      throw error;
    }
  }
  const why = sandbox
    ? "Chrome's sandbox could not start, and this tool does not run a game without it. Run it as a normal user, " +
      'not as root; in Docker also with a seccomp profile that allows user namespaces (https://playwright.dev/docs/docker).'
    : 'Could not start Google Chrome (chrome) or Microsoft Edge (msedge). Install one of them.';
  throw new NoBrowser(`${why} ${failures.join('; ')}`);
}

export class OutOfTime extends Error {}

/** Neither Chrome nor Edge could be started. */
export class NoBrowser extends Error {}

/**
 * Calls into a page whose thread is blocked never answer, so each one is raced. Once `cancelled` fires,
 * at most CANCELLED_WAIT_MS more is waited.
 */
export function within(promise, ms, cancelled) {
  let timer;
  let shorten;
  const late = new Promise((_, fail) => {
    const give = () => fail(new OutOfTime());
    timer = setTimeout(give, ms);
    shorten = () => {
      clearTimeout(timer);
      timer = setTimeout(give, Math.min(ms, CANCELLED_WAIT_MS));
    };
    if (cancelled?.aborted) shorten();
    else cancelled?.addEventListener('abort', shorten, { once: true });
  });
  return Promise.race([promise, late]).finally(() => {
    clearTimeout(timer);
    cancelled?.removeEventListener('abort', shorten);
  });
}

/**
 * Ends a browser from launch(), with everything it started, and deletes its profile folder, waiting at
 * most ms for both.
 * It is ended rather than asked to close: a browser that closes can leave a busy renderer behind, which
 * nothing can safely reach afterwards. Its profile is thrown away anyway.
 */
export async function shutDown(browser, ms) {
  const gone = browser.isConnected() && new Promise((done) => browser.once('disconnected', done));
  const server = servers.get(browser);
  if (server && !endings.has(server)) endings.set(server, end(server));
  // Given up on, it is forgotten, so that a later call tries again.
  await within(Promise.all([endings.get(server), gone]), ms).catch(() => {});
  endings.delete(server);
}

/** The ending starts before the first await, so it happens however little time the caller has. */
async function end(server) {
  const root = server.process();
  const alive = root.exitCode === null && root.signalCode === null;
  // Playwright ends the process group, and resolves when the profile folder is gone too.
  if (process.platform !== 'win32') return alive ? server.kill() : undefined;
  // Everything a sandboxed Chrome started ends with its main process. Playwright would run taskkill
  // instead, and stop this whole program until that returned.
  if (alive) root.kill();
  // Playwright deletes the profile folder too, but waits longer each time a file is still held, up to half
  // a minute in all, and a program that ends before it is done leaves the folder.
  const profile = root.spawnargs.find((arg) => arg.startsWith(PROFILE_FLAG))?.slice(PROFILE_FLAG.length);
  const until = Date.now() + PROFILE_MS;
  while (profile && existsSync(profile) && Date.now() < until) {
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    await sleep(50);
  }
}
