import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launch, OutOfTime, shutDown, within } from './browser.js';
import { watchDumps } from './dumps.js';
import { boot, unityLoaded, unityUnfinished } from './boot.js';
import { cut, errorFindings, needsShared, requestFindings, siteFindings } from './findings.js';
import { focus, keys, watchLeaving, wheel } from './play.js';
import { probeScript } from './probe.js';
import { fullscreen, mobile } from './sizes.js';
import { parseSteps, steps as playSteps } from './steps.js';
import { addNew, newRecord, watch } from './watch.js';

/** @typedef {import('./build.js').Finding} Finding */
/** @typedef {import('./serve.js').Site} Site */

// The end of the budget is kept for ending Chrome.
const CLOSE_MS = 1500;
// Left of the budget for timers running late and for putting the report together.
const RETURN_MS = 100;
const BOOT_SHARE = 0.6;
// What the last look at the game needs after boot's limit: a probe and a picture.
const VERDICT_MS = 2000;

/**
 * Makes the checks of these ids SKIP, for a game that stopped for want of SharedArrayBuffer. A failure
 * already found stays.
 */
function takeBack(findings, ids, said) {
  // Lines that are not always there go with the checks they belong to.
  const gone = ids.includes('boot') ? [...ids, 'blank', 'unity'] : ids;
  const kept = findings.filter((finding) => finding.level === 'fail' || !gone.includes(finding.id));
  const skipped = ids
    .filter((id) => !kept.some((finding) => finding.id === id || (id === 'boot' && finding.id === 'blank')))
    .map((id) => ({ level: 'skip', id, text: `${id === 'boot' ? 'Not checked' : 'Not run'}: ${needsShared(said)}` }));
  findings.splice(0, findings.length, ...kept, ...skipped);
}

/**
 * Plays the site in Chrome, one phase at a time, inside one time budget that ends with the browser gone.
 * @param {Site} site
 * @param {{width?: number, height?: number, timeoutMs?: number, gpu?: boolean, mobile?: boolean,
 *   steps?: unknown[], outDir: string, signal?: AbortSignal, onLaunch?: (browser: import('playwright-core').Browser) => void,
 *   onStage?: (name: 'launched'|'closing'|'closed') => void}} options
 * @returns {Promise<{findings: Finding[], shots: {name: string, file: string}[], log: string[]}>}
 */
export async function runSite(site, options) {
  const { width = 960, height = 540, timeoutMs = 50_000, gpu = false, outDir, onLaunch, onStage } = options;
  const steps = parseSteps(options.steps, { width, height });
  const started = Date.now();
  const deadline = started + timeoutMs - CLOSE_MS;
  const left = () => Math.max(0, deadline - Date.now());
  const findings = [];
  const shots = [];
  const seen = newRecord(site);
  await mkdir(outDir, { recursive: true });
  // What follows boot, in order.
  const later = [
    ...(steps.length ? [['steps', playSteps]] : []),
    ['focus', focus],
    ['keys', keys],
    ['wheel', wheel],
    ['fullscreen', fullscreen],
    ...(options.mobile === false ? [] : [['mobile', mobile]]),
  ];

  const more = [];
  let browser;
  try {
    browser = await launch({ gpu, timeoutMs: Math.max(1, left()), signal: options.signal });
  } catch (error) {
    if (!(error instanceof OutOfTime)) throw error;
    const text = 'Not run: the time budget ran out while Chrome was starting. Raise the timeout.';
    const skipped = ['boot', ...later.map(([name]) => name)].map((id) => ({ level: 'skip', id, text }));
    return { findings: skipped, shots, log: seen.log };
  }
  // A browser that is closed under the run, by a cancel or a crash of its own, ends every wait at once. So
  // does a crash of a page: some calls on a crashed page never answer.
  const closed = new AbortController();
  const crashing = new AbortController();
  const dead = new Promise((_, fail) => {
    closed.signal.addEventListener('abort', () => fail(new Error('the browser closed')), { once: true });
    crashing.signal.addEventListener('abort', () => fail(new Error('the page crashed')), { once: true });
  });
  dead.catch(() => {});
  browser.once('disconnected', () => closed.abort());
  // A crash that Chrome does not report yet, on Linux.
  const stopWatchingDumps = watchDumps(browser, () => {
    seen.crashed = true;
    crashing.abort();
  });
  try {
    onStage?.('launched');
    onLaunch?.(browser);
    const state = {
      browser,
      closed: closed.signal,
      site,
      seen,
      /** What later loads of the game showed. */
      more,
      onCrash: () => crashing.abort(),
      steps,
      width,
      height,
      deadline,
      left,
      /** Set by boot. */
      page: undefined,
      /** A picture of the game frame only; with a clip, of that part of the outer page. */
      frameImage: (format, ms, page = state.page, clip) => {
        const options = { ...format, caret: 'initial', scale: 'css', timeout: Math.max(1, ms) };
        return within(clip ? page.screenshot({ ...options, clip }) : page.locator('#game').screenshot(options), ms);
      },
      async shot(name, page, clip) {
        const image = await state.frameImage({ type: 'jpeg', quality: 80 }, left(), page, clip);
        const file = join(outDir, `${name}.jpg`);
        await writeFile(file, image);
        shots.push({ name, file });
      },
    };

    const records = () => [seen, ...more];
    let crashed;
    let last = 'boot';
    /** Why nothing more can be checked, once a page has crashed; the first time, the crash is reported. */
    function crash(during) {
      if (!crashed && records().some((record) => record.crashed)) {
        crashed = 'the page crashed.';
        const text =
          `The page crashed ${during}, most often because it ran out of memory. Make the game need less ` +
          'memory (smaller textures and sounds, fewer things loaded at once).';
        findings.push({ level: 'fail', id: 'crash', text });
      }
      return crashed;
    }

    /** fn returns its findings, so that one abandoned for lack of time cannot add any later. */
    async function phase(name, fn) {
      const skip = (text) => {
        // Only a game known to be Unity gets a line about Unity, and only one.
        if (name === 'unity' && (!state.isUnity || findings.some((finding) => finding.id === 'unity'))) return;
        findings.push({ level: 'skip', id: name, text });
      };
      if (name !== 'unity') last = name;
      if (closed.signal.aborted) return skip('Not run: the browser closed.');
      if (!left()) return skip('Not run: the time budget ran out. Raise the timeout.');
      try {
        const found = await Promise.race([within(fn(), left()), dead]);
        // What was found on a page that died under the check says nothing about the game.
        if (!records().some((record) => record.crashed)) return findings.push(...found);
        skip(`Not run: the page crashed.`);
        crash(`during the ${last} check`);
      } catch (error) {
        if (records().some((record) => record.crashed)) {
          skip('Not run: the page crashed.');
          crash(`during the ${last} check`);
          return;
        }
        if (error instanceof OutOfTime || error.name === 'TimeoutError') skip('Ran out of time. Raise the timeout.');
        else skip(`This tool could not finish the check: ${cut(error.message.split('\n')[0])}`);
      }
    }

    await phase('boot', async () => {
      const context = await within(browser.newContext({ viewport: { width, height }, acceptDownloads: false }), left());
      state.page = await within(context.newPage(), left());
      seen.onCrash = state.onCrash;
      watch(context, state.page, seen);
      await within(context.addInitScript(probeScript), left());
      const address = `${site.pageUrl}?w=${width}&h=${height}`;
      await state.page.goto(address, { waitUntil: 'commit', timeout: Math.max(1, left()) });
      const limit = Math.min(started + timeoutMs * BOOT_SHARE, deadline - VERDICT_MS);
      const finding = await boot(state, limit, deadline);
      if (!state.almostBlank || finding.level === 'skip' || finding.level === 'fail') return [finding];
      const text =
        'The screen is almost one colour. That is fine for a dark title screen: look at the start screenshot.';
      return [finding, { level: 'warn', id: 'blank', text }];
    });
    // Only a picture for the report; a page that cannot give one has its finding already. A crashed page
    // whose dump is still being written would be waited for until the time ran out.
    if (!seen.crashed) await state.shot('start').catch(() => {});
    // A game that never got going, or drew nothing, cannot be played.
    const [booted] = findings;
    let blocked = booted.level === 'skip' || booted.level === 'fail' ? booted.text : undefined;
    if (!blocked) state.away = watchLeaving(state);
    for (const [name, play] of later) {
      // Everything is taken back below, so nothing more is tried.
      if (seen.needsShared) break;
      if (!crash(`after the ${last} check`) && !blocked && !state.blocked && (name === 'focus' || name === 'keys')) {
        await phase('unity', () => unityLoaded(state));
        blocked = findings.find((finding) => finding.id === 'unity' && finding.level === 'fail')?.text;
      }
      // Said even when no time is left, since the reason is not the time.
      const why = crash(`after the ${last} check`) ?? blocked ?? state.blocked ?? (await unityUnfinished(state));
      if (why) findings.push({ level: 'skip', id: name, text: `Not run: ${why}` });
      else await phase(name, () => play(state));
    }
    crash(`after the ${last} check`);
    // It may show only after some checks had passed on an error screen or a first picture. The phone's
    // load says nothing about the desktop's.
    const phone = more.find((record) => record.needsShared)?.needsShared;
    if (seen.needsShared) takeBack(findings, ['boot', ...later.map(([name]) => name)], seen.needsShared);
    else if (phone) takeBack(findings, ['mobile'], phone);
  } finally {
    stopWatchingDumps();
    try {
      onStage?.('closing');
    } finally {
      // Whatever a caller's callback does, the browser is ended.
      await shutDown(browser, Math.max(0, started + timeoutMs - RETURN_MS - Date.now()));
    }
    onStage?.('closed');
  }
  for (const record of more) addNew(seen, record);
  findings.push(...errorFindings(seen), ...requestFindings(seen), ...siteFindings(site));
  // A blank screen is what those may have caused, so they are read first.
  const blank = findings.findIndex((finding) => finding.id === 'blank');
  if (blank >= 0) findings.push(...findings.splice(blank, 1));
  return { findings, shots, log: seen.log };
}
