import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { NoBrowser, shutDown } from './browser.js';
import { openBuild } from './build.js';
import { runSite } from './run.js';
import { startServers } from './serve.js';
import { staticChecks } from './static-checks.js';
import { parseSteps } from './steps.js';
import { keepTemp, makeTemp, removeOld, removeTemp } from './temp.js';

/** @typedef {import('./build.js').Finding} Finding */
/**
 * @typedef {{name: string, findings: Finding[], shots: {name: string, file: string}[], log: string[],
 *   seconds: number, couldNotRun?: string}} Result
 *   couldNotRun: why the game could not be run at all, with what to do about it
 */

export const DEFAULTS = { width: 960, height: 540, timeoutMs: 50_000 };
// With less than this left of the budget, Chrome could not get anywhere.
const RUN_NEEDS_MS = 2000;
const CLOSE_MS = 5000;
// Of the budget, the most kept back from reading the build for making the report.
const REPORT_MS = 500;
// Node's timers take up to 2^31 ms, and some of them are set somewhat past the budget.
const MAX_BUDGET_MS = 2_000_000_000;

export class Cancelled extends Error {
  name = 'Cancelled';
  message = 'The check was cancelled.';
}

/** @param {unknown} text such as "960x540" */
export function parseSize(text) {
  const match = typeof text === 'string' && /^(\d{3,4})x(\d{3,4})$/.exec(text);
  const [width, height] = match ? [Number(match[1]), Number(match[2])] : [];
  if (![width, height].every((side) => side >= 100 && side <= 4000)) {
    throw new Error('The size must be WIDTHxHEIGHT, such as 960x540, from 100 to 4000 each way.');
  }
  return { width, height };
}

// One check at a time in this program: two browsers would slow each other past their budgets.
const waiting = [];
let busy = false;

/** Resolves when it is this call's turn; a cancelled call leaves the queue. */
function turn(signal) {
  return new Promise((done, fail) => {
    if (signal?.aborted) return fail(new Cancelled());
    if (!busy) {
      busy = true;
      return done();
    }
    const start = () => {
      signal?.removeEventListener('abort', leave);
      done();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(start), 1);
      fail(new Cancelled());
    };
    signal?.addEventListener('abort', leave, { once: true });
    waiting.push(start);
  });
}

function next() {
  const start = waiting.shift();
  if (start) start();
  else busy = false;
}

/**
 * Checks a build as itch.io would serve it. Calls take turns; the budget starts with the turn.
 * @param {string} path folder or ZIP
 * @param {{width?: number, height?: number, steps?: unknown[], timeoutMs?: number, gpu?: boolean,
 *   mobile?: boolean, outDir?: string, signal?: AbortSignal, run?: typeof runSite}} [options]
 *   outDir takes the pictures (a new folder under <temp>/blondie-webcheck by default); run stands in for
 *   runSite
 * @returns {Promise<Result>}
 */
export async function checkBuild(path, options = {}) {
  const settings = { ...DEFAULTS, ...options };
  // Whole from here on: some timers throw on a fraction.
  const asked = Number.isNaN(Number(settings.timeoutMs)) ? DEFAULTS.timeoutMs : Number(settings.timeoutMs);
  settings.timeoutMs = Math.round(Math.min(Math.max(asked, 0), MAX_BUDGET_MS));
  // Before the wait, so that a mistake is heard of at once.
  parseSteps(settings.steps, settings);
  await turn(settings.signal);
  // A run that was cancelled can outlast its call, and keeps the turn until it has ended.
  let running;
  try {
    return await checkNow(path, settings, (promise) => (running = promise));
  } finally {
    Promise.allSettled([running]).then(next);
  }
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new Cancelled();
}

async function checkNow(path, options, hold) {
  const started = Date.now();
  const { signal, timeoutMs } = options;
  await removeOld();
  const deadline = started + timeoutMs - Math.round(Math.min(REPORT_MS, timeoutMs / 10));
  const build = await openBuild(path, undefined, { signal, deadline }).catch((error) => {
    throwIfCancelled(signal);
    throw error;
  });
  try {
    throwIfCancelled(signal);
    if (options.outDir) await keepOutside(options.outDir, path);
    const checks = build.unlisted ? seenOnly(staticChecks(build)) : staticChecks(build);
    const played = build.outOfTime ? notRun(options, READING_TOOK_IT) : await play(build, options, started, hold);
    const { findings, ...rest } = played;
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    return { name: build.name, findings: [...checks, ...build.notes, ...findings], ...rest, seconds };
  } finally {
    await build.close();
  }
}

const READING_TOOK_IT = 'the time budget ran out while the build was being read. Raise the timeout.';

/** With files still unseen, only a limit already broken or an index.html already found can be told. */
const seenOnly = (checks) =>
  checks.map((check) => {
    if (check.level === (check.id === 'index' ? 'ok' : 'fail')) return check;
    const text = 'Not checked: the time ran out while the folder was being read. Raise the timeout.';
    return { level: 'skip', id: check.id, text };
  });

const notRun = (options, why) => {
  const ids = [
    'boot',
    ...(options.steps?.length ? ['steps'] : []),
    ...['focus', 'keys', 'wheel', 'fullscreen'],
    ...(options.mobile === false ? [] : ['mobile']),
  ];
  return { findings: ids.map((id) => ({ level: 'skip', id, text: `Not run: ${why}` })), shots: [], log: [] };
};

async function play(build, options, started, hold) {
  const { width, height, timeoutMs, gpu, mobile, steps, signal, run = runSite } = options;
  if (!build.files.has('index.html')) return notRun(options, 'there is no index.html to open.');
  const site = await startServers(build, { width, height });
  let outDir;
  let shots = [];
  try {
    throwIfCancelled(signal);
    const left = timeoutMs - (Date.now() - started);
    if (left < RUN_NEEDS_MS) return notRun(options, READING_TOOK_IT);
    if (options.outDir) {
      outDir = resolve(options.outDir);
      await mkdir(outDir, { recursive: true }).catch((error) => {
        throw new Error(`Cannot use ${options.outDir} as the folder for --out: ${error.message}`);
      });
    } else {
      outDir = await makeTemp('run');
    }
    const settings = { width, height, timeoutMs: left, gpu, mobile, steps, outDir, signal };
    const result = await cancellable(signal, hold, (onLaunch) => run(site, { ...settings, onLaunch }));
    shots = result.shots;
    return result;
  } catch (error) {
    if (!(error instanceof NoBrowser)) throw error;
    return { ...notRun(options, error.message), couldNotRun: error.message };
  } finally {
    await site.close();
    // A folder made here that holds no picture is of no use to anyone.
    if (outDir && !options.outDir) await (shots.length ? keepTemp(outDir) : removeTemp(outDir));
  }
}

/**
 * Starts a run and, when the signal fires, ends its browser and gives up on it at once. A browser still
 * starting then is ended as it arrives.
 */
async function cancellable(signal, hold, start) {
  let browser;
  let giveUp;
  const cancelled = new Promise((_, fail) => (giveUp = fail));
  const end = () => shutDown(browser, CLOSE_MS);
  const abort = async () => {
    if (browser) await end();
    giveUp(new Cancelled());
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    throwIfCancelled(signal);
    const running = start((launched) => {
      browser = launched;
      if (signal?.aborted) end();
    });
    hold(running);
    const result = await Promise.race([running, cancelled]);
    throwIfCancelled(signal);
    return result;
  } catch (error) {
    throwIfCancelled(signal);
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

/** Where a path really is, links followed, however much of it does not exist yet. */
async function real(path) {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await real(parent), basename(path));
  }
}

/** Nothing is ever written into the build folder. */
async function keepOutside(outDir, path) {
  if (!(await stat(path)).isDirectory()) return;
  const between = relative(await real(resolve(path)), await real(resolve(outDir)));
  if (between !== '..' && !between.startsWith(`..${sep}`) && !isAbsolute(between)) {
    throw new Error(`The --out folder is inside the build folder, which is never written to. Choose one outside it.`);
  }
}
