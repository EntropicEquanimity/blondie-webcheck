import { setTimeout as sleep } from 'node:timers/promises';
import { OutOfTime, within } from './browser.js';
import { cut, needsShared, some } from './findings.js';
import { gameFrame as frameOf } from './frame.js';
import { blankness } from './picture.js';
import { unityLoad } from './probe.js';

const QUIET_MS = 2000;
const POLL_MS = 250;
const PROBE_MS = 1000;
// The most a load that began after boot is waited for.
const LATE_LOAD_MS = 15_000;

const stillLoading = (id) => ({
  level: 'warn',
  id,
  text: 'Unity was still loading when the time for it ran out. Raise the timeout, or make the build smaller.',
});
const rejected = (id, error) => ({
  level: 'fail',
  id,
  text: `Unity could not load the game: ${cut(error.split('\n')[0], 200)}. Fix the build or its settings.`,
});

/** undefined when the page gives no answer in time. */
const askUnity = (page, ms) => within(unityLoad(page), ms).catch(() => undefined);

/**
 * A load that steps or a click may have started since boot is waited for. Reports what went wrong with
 * it, or with one that boot found unfinished.
 */
export async function unityLoaded(state) {
  if (state.unityFailed) return [];
  const { page } = state;
  let unity = await askUnity(page, state.left());
  if (unity?.state) state.isUnity = true;
  const limit = Date.now() + (state.unityReported ? 0 : Math.min(LATE_LOAD_MS, state.left() / 2));
  while (unity?.state === 'loading' && Date.now() < limit) {
    await sleep(POLL_MS);
    unity = await askUnity(page, state.left());
  }
  if (unity?.state) state.isUnity = true;
  if (unity?.state === 'failed') {
    state.unityFailed = true;
    return [rejected('unity', unity.error)];
  }
  if (unity?.state !== 'loading' || state.unityReported) return [];
  state.unityReported = true;
  return [stillLoading('unity')];
}

/** Why a check that is about to start would judge a loading bar; undefined when it would not. */
export async function unityUnfinished(state) {
  const unity = await askUnity(state.page, Math.min(PROBE_MS, state.left()));
  if (unity?.state === 'loading') return 'Unity was still loading.';
  if (unity?.state === 'failed') return 'Unity could not load the game.';
}

/** Waits until something is drawn and the network is quiet; at the limit, says how far the game got. */
export async function boot(load, limit, deadline) {
  const { page, seen, frameImage } = load;
  // Said here, so that a load reported as unfinished is not waited for and reported again.
  const unfinished = () => {
    load.unityReported = true;
    return stillLoading('boot');
  };
  const started = Date.now();
  const left = () => Math.max(0, limit - Date.now());
  const gameFrame = () => frameOf(page);
  const quiet = () => !seen.open.size && Date.now() - seen.busyAt >= QUIET_MS;
  // A frozen game can leave its last picture on screen, so drawing alone does not show it is alive.
  const responds = (ms) => within(gameFrame().evaluate('1'), ms).then(() => true, () => false);
  /** undefined when no picture can be taken in time. */
  const blankNow = async (ms) => {
    try {
      const seenNow = blankness(await frameImage({ type: 'png' }, ms));
      load.almostBlank = seenNow === 'almost';
      return seenNow === 'blank';
    } catch (error) {
      if (error instanceof OutOfTime || error.name === 'TimeoutError') return undefined;
      throw error;
    }
  };
  const booted = () => ({
    level: 'ok',
    id: 'boot',
    text: `The game loaded and drew something (${((Date.now() - started) / 1000).toFixed(1)} s).`,
  });

  while (left()) {
    // Nothing more is to be learnt from a game that has said it cannot run here.
    if (seen.needsShared) return { level: 'skip', id: 'boot', text: needsShared(seen.needsShared) };
    // Asked before the picture is taken, so that the picture is of the game Unity had finished.
    const unity = gameFrame() && (await askUnity(page, left()));
    if (unity?.state) load.isUnity = true;
    if (unity?.state === 'failed') return rejected('boot', unity.error);
    const ready = unity?.state !== 'loading';
    if (ready && (await blankNow(left())) === false && quiet() && (await responds(left()))) return booted();
    await sleep(Math.min(POLL_MS, left()));
  }

  const skip = (why) => ({ level: 'skip', id: 'boot', text: `${why} Raise the timeout if it only needs longer.` });
  if (!gameFrame()) return skip('There is no game frame on the page, so the game could not be checked.');
  const rest = () => Math.max(1, deadline - Date.now() - 100);
  if (!(await responds(Math.min(PROBE_MS, rest())))) return skip('The game stopped responding: its thread stayed busy.');
  const unity = await askUnity(page, rest());
  if (unity?.state) load.isUnity = true;
  if (unity?.state === 'failed') return rejected('boot', unity.error);
  if (unity?.state === 'loading') return unfinished();
  const blank = await blankNow(rest());
  if (blank === undefined) return skip('No picture of the game could be taken.');
  const waiting = [...seen.open].map((request) => cut(request.url().split('?')[0], 100));
  const list = some(waiting, 3);
  if (!quiet()) {
    if (blank) {
      return skip(`Still loading, nothing drawn yet. ${list ? `Waiting for: ${list}.` : 'The network never went quiet.'}`);
    }
    const why = list ? `Still loading: ${list}` : 'Requests kept coming';
    return { level: 'warn', id: 'boot', text: `Something is drawn, but the network never went quiet. ${why}` };
  }
  if (blank) return { level: 'fail', id: 'blank', text: 'The game shows a single colour: nothing was drawn.' };
  return booted();
}
