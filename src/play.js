import { setTimeout as sleep } from 'node:timers/promises';
import { clickGame, focusGame, frames, gameFrame, leaveModes } from './frame.js';
import { cut, some } from './findings.js';
import { reports } from './probe.js';

const KEYS = ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
// Where the page is put, so that it can scroll up as well as down with the game still in view.
const SCROLL_FROM = 100;
// How long a press has to move the page.
const MOVE_MS = 600;
const STEP_MS = 50;
const WHEEL_PIXELS = 200;
// For what a click starts, a navigation too, to show.
const CLICK_MS = 500;

/** Puts a document in the middle of what it can scroll, or at `down`; says where it was and is now. */
function place(down) {
  const element = document.scrollingElement ?? document.documentElement;
  const was = [scrollX, scrollY];
  const left = Math.floor((element.scrollWidth - element.clientWidth) / 2);
  const top = down ?? Math.floor((element.scrollHeight - element.clientHeight) / 2);
  scrollTo({ left, top, behavior: 'instant' });
  return { was, now: [scrollX, scrollY] };
}

/**
 * Does act with the outer page and every frame in it part way scrolled, says whether any of them
 * moved, and puts them back.
 */
async function moves(page, act) {
  const all = frames(page.mainFrame());
  const each = (fn, argument) =>
    Promise.all(all.map((frame, index) => frame.evaluate(fn, argument(index)).catch(() => null)));
  const placed = await each(place, (index) => (index ? null : SCROLL_FROM));
  const at = async () => JSON.stringify(await each(() => [scrollX, scrollY], () => null));
  const from = JSON.stringify(placed.map((document) => document && document.now));
  await act();
  let now = await at();
  for (let waited = 0; now === from && waited < MOVE_MS; waited += STEP_MS) {
    await sleep(STEP_MS);
    now = await at();
  }
  const moved = now !== from;
  // A smooth scroll still under way would carry into the next look.
  for (let last; moved && now !== last; ) {
    last = now;
    await sleep(100);
    now = await at();
  }
  await each(
    (was) => was && scrollTo({ left: was[0], top: was[1], behavior: 'instant' }),
    (index) => placed[index]?.was,
  );
  return moved;
}

/**
 * Watches for the game's frame, or the page round it, going somewhere that is not the game.
 * @returns {() => string|undefined} where to, once it has
 */
export function watchLeaving({ page, site }) {
  const home = new URL('.', site.gameUrl).href;
  const outer = page.url();
  const game = gameFrame(page);
  const watched = (frame) => frame === game || frame === page.mainFrame();
  const away = (url) => !url.startsWith(home);
  // A slow address is asked for long before the frame shows it, so requests still under way count.
  // One that ends without the frame moving, as a download or an empty answer does, leaves no trace.
  const underWay = new Set();
  const lastAsked = new Map();
  let left;
  page.on('request', (request) => {
    const frame = request.isNavigationRequest() && request.frame();
    if (!frame || !watched(frame) || !away(request.url())) return;
    underWay.add(request);
    lastAsked.set(frame, request.url());
  });
  const ended = (request) => underWay.delete(request);
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);
  page.on('framenavigated', (frame) => {
    if (!watched(frame) || !away(frame.url())) return;
    // Chrome's own error page stands for the address that could not be reached.
    left ??= (frame.url().startsWith('chrome-error:') && lastAsked.get(frame)) || frame.url();
  });
  return () => {
    const now = page.url() === outer ? game.url() : page.url();
    const [waiting] = underWay;
    return left ?? (now.startsWith(home) ? waiting?.url() : now);
  };
}

export async function focus(state) {
  const { page } = state;
  const report = (level, text) => [{ level, id: 'focus', text }];
  const before = state.away();
  if (before) {
    const by = state.steps.length ? 'The steps took the game' : 'The game went by itself';
    state.blocked = state.steps.length ? 'the steps left the game.' : 'the game left the game by itself.';
    return report(
      'warn',
      `${by} to ${cut(before, 100)}, so focus and what follows could not be checked. ` +
        (state.steps.length ? 'Change the steps to stay in the game.' : 'The player needs to stay in the game.'),
    );
  }
  // Away from the game first, so that it is the click that is tested.
  await page.evaluate(() => {
    document.getElementById('game').blur();
    window.focus();
  });
  await clickGame(page);
  await sleep(CLICK_MS);
  const away = state.away();
  if (away) {
    state.blocked = 'a click on the game left the game.';
    return report(
      'warn',
      `A click in the middle of the game leaves it for ${cut(away, 100)}, so the player loses the game. ` +
        'Open links in a new tab.',
    );
  }
  const inside = await gameFrame(page).evaluate(() => document.hasFocus());
  state.focused = inside && (await page.evaluate(() => document.activeElement?.id === 'game'));
  if (state.focused) return report('ok', 'A click on the game gives it keyboard focus.');
  return report(
    'fail',
    'A click on the game does not give it keyboard focus, so keys do nothing for the player. ' +
      'Do not call preventDefault on pointerdown or mousedown. If you must prevent it, call window.focus() there.',
  );
}

export async function keys(state) {
  const { page } = state;
  const report = (level, text) => [{ level, id: 'keys', text }];
  const held = await leaveModes(page);
  if (held) return report('skip', held);
  const lost = [];
  const scrolling = [];
  const loose = [];
  const own = [];
  let listening = false;
  for (const key of KEYS) {
    await focusGame(page);
    const before = await reports(page);
    const moved = await moves(page, () => page.keyboard.press(key, { delay: 50 }));
    const after = await reports(page);
    listening = after.some((seen) => seen.listening);
    const reached = after.find((seen, index) => (seen.arrived[key] ?? 0) > (before[index]?.arrived[key] ?? 0));
    const press = reached?.presses[key];
    // A key that went elsewhere scrolled whatever it went to, which says nothing about the game.
    if (!reached) lost.push(key);
    else if (moved) (press?.prevented ? own : scrolling).push(key);
    else if (!press?.prevented && !press?.field) loose.push(key);
  }
  const problems = [];
  if (lost.length) {
    problems.push(
      `${some(lost)} never reached the game, so the player cannot use them. Keep keyboard focus inside the game.`,
    );
  }
  if (listening && scrolling.length) {
    problems.push(
      `${some(scrolling)} scroll the game or the page around it, moving it under the player. ` +
        'Call preventDefault() on keydown for these keys.',
    );
  }
  if (problems.length) return report('fail', problems.join(' '));
  if (!listening) {
    const also = scrolling.length ? ` ${some(scrolling)} scroll while it has focus.` : '';
    return report(
      'warn',
      `The game listens for no keys, which is fine if it is mouse-only.${also} ` +
        'Otherwise listen for keydown on window or document.',
    );
  }
  const doubts = [];
  if (own.length) {
    doubts.push(
      `${some(own)}: stopped with preventDefault(), yet something still scrolled, so the game scrolls itself ` +
        'on these keys. Check that this is meant.',
    );
  }
  if (loose.length) {
    doubts.push(
      `Not stopped with preventDefault(): ${some(loose)}. Nothing scrolled here, but these keys may scroll the ` +
        'page in some browsers. Call preventDefault() on keydown for them.',
    );
  }
  if (doubts.length) return report('warn', doubts.join(' '));
  const once = state.focused === false ? 'Once the game has focus, ' : '';
  return report(
    'ok',
    `${once}Space and the arrow keys reach the game and scrolled nothing: ` +
      'each was stopped with preventDefault() or typed into a form field.',
  );
}

export async function wheel(state) {
  const { page } = state;
  const report = (level, text) => [{ level, id: 'wheel', text }];
  const held = await leaveModes(page);
  if (held) return report('skip', held);
  for (const delta of [WHEEL_PIXELS, -WHEEL_PIXELS]) {
    const turn = async () => {
      const box = await page.locator('#game').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, delta);
    };
    if (await moves(page, turn)) {
      return report(
        'warn',
        'The mouse wheel over the game scrolls the game or the page around it. ' +
          'If the game uses the wheel, call preventDefault() in a wheel listener with { passive: false }.',
      );
    }
  }
  return report('ok', 'The mouse wheel over the game scrolled nothing.');
}
