import { setTimeout as sleep } from 'node:timers/promises';
import { boot } from './boot.js';
import { within } from './browser.js';
import { cut } from './findings.js';
import { gameFrame, leaveModes } from './frame.js';
import { probeScript, reports, unityLoad } from './probe.js';
import { newRecord, watch } from './watch.js';

const FULLSCREEN = { width: 1920, height: 1080 };
const PHONE = { width: 844, height: 390 };
const PHONE_DENSITY = 3;
const TOLERANCE = 0.02;
// Less than this left is too little to load the game again.
const PHONE_NEEDS_MS = 8000;

/**
 * Runs in a frame of the game: its largest canvas and the box of all its content, open shadow roots
 * included.
 */
function measure() {
  const area = (rect) => rect.width * rect.height;
  const elements = [];
  const walk = (root) => {
    for (const element of root.querySelectorAll('*')) {
      elements.push(element);
      if (element.shadowRoot) walk(element.shadowRoot);
    }
  };
  walk(document);
  const rects = (list) =>
    list
      .map((element) => element.getBoundingClientRect())
      .filter(area)
      .map(({ left, top, width, height }) => ({ left, top, width, height }));
  const canvas = rects(elements.filter((element) => element.tagName === 'CANVAS')).sort((a, b) => area(b) - area(a))[0];
  const text = document.createRange();
  text.selectNodeContents(document.body);
  const all = [
    ...rects(elements.filter((element) => element !== document.body && element !== document.documentElement)),
    ...[text.getBoundingClientRect()].filter(area),
  ];
  const left = Math.min(...all.map((rect) => rect.left));
  const top = Math.min(...all.map((rect) => rect.top));
  const width = Math.max(...all.map((rect) => rect.left + rect.width)) - left;
  const height = Math.max(...all.map((rect) => rect.top + rect.height)) - top;
  const { scrollWidth, scrollHeight } = document.documentElement;
  return {
    window: [innerWidth, innerHeight],
    scroll: [scrollWidth, scrollHeight],
    canvas,
    content: all.length ? { left, top, width, height } : undefined,
    hidden: window.__webcheck?.().hidden ?? 0,
  };
}

/** Where the inside of a frame's element is in its parent, and how much it shows there. */
async function position(frame) {
  const element = await frame.frameElement();
  return element.evaluate((iframe) => {
    const { left, top, width, height } = iframe.getBoundingClientRect();
    return { x: left + iframe.clientLeft, y: top + iframe.clientTop, area: width * height };
  });
}

/**
 * The game in the coordinates of its own frame: the largest canvas in it or in any frame inside, else
 * its content, which is the inner frame's where one takes up most of its parent. `problem` says why
 * that cannot be trusted.
 */
async function measureGame(page) {
  const game = gameFrame(page);
  const area = (rect) => (rect ? rect.width * rect.height : 0);
  const moved = (rect, x, y) => rect && { ...rect, left: rect.left + x, top: rect.top + y };
  let largest;
  let hidden = 0;
  let unread = false;
  async function visit(frame, x, y) {
    const found = await frame.evaluate(measure);
    if (area(found.canvas) > area(largest)) largest = moved(found.canvas, x, y);
    hidden = Math.max(hidden, found.hidden);
    let { content } = found;
    for (const child of frame.childFrames()) {
      let inner;
      let most = false;
      try {
        const at = await position(child);
        if (!at.area) continue;
        most = at.area >= (found.window[0] * found.window[1]) / 2;
        if (child.url().startsWith('chrome-error:')) unread = true;
        else inner = moved((await visit(child, x + at.x, y + at.y)).content, at.x, at.y);
      } catch {
        unread = true;
      }
      if (most) content = inner;
    }
    return { ...found, content };
  }
  const { window, scroll, content } = await visit(game, 0, 0);
  const box = largest ?? content;
  let problem;
  if (hidden > area(largest)) problem = 'part of it is in a closed shadow root';
  else if (unread && !largest) problem = 'a frame inside it could not be read';
  else if (!area(box)) problem = 'it has no size to measure';
  return { window, scroll, box, problem };
}

const isPhone = (screen) =>
  screen?.density === PHONE_DENSITY &&
  Math.abs(screen.width - PHONE.width) <= 1 &&
  Math.abs(screen.height - PHONE.height) <= 1;

const startedAsPhone = (start) => start?.density === PHONE_DENSITY && isPhone(start.sized);

/** The game frame's screen as it is now; undefined when it does not say in time. */
const screenNow = (page, ms) =>
  within(
    gameFrame(page).evaluate(() => ({ width: innerWidth, height: innerHeight, density: devicePixelRatio })),
    ms,
  ).catch(() => undefined);

/** What the game found when it started, waiting at most ms for it to have a size. */
async function startOf(page, ms) {
  const until = Date.now() + ms;
  let start;
  while (!(start = (await reports(page))[0]?.start)?.sized && Date.now() < until) await sleep(50);
  return start;
}

/**
 * Under load, a game frame can start before Chrome has applied the phone's screen to it, and a game
 * that reads it once would keep the wrong one. Such a frame is loaded again, but only once the screen
 * is there: a load before that starts as wrong as the first.
 * @returns {Promise<string|undefined>} why the game cannot be judged, when it still started wrong
 */
async function startAsPhone(page, ms) {
  const until = Date.now() + ms;
  let start = await startOf(page, ms);
  for (let load = 0; load < 2; load++) {
    if (startedAsPhone(start)) return;
    let there;
    while (!(there = isPhone(await screenNow(page, Math.max(1, until - Date.now())))) && Date.now() < until) {
      await sleep(50);
    }
    if (!there) break;
    const game = gameFrame(page);
    await Promise.all([
      page.waitForEvent('framenavigated', { predicate: (frame) => frame === game, timeout: ms }),
      page.evaluate(() => {
        const iframe = document.getElementById('game');
        iframe.src += '';
      }),
    ]);
    start = await startOf(page, Math.max(0, until - Date.now()));
  }
  if (startedAsPhone(start)) return;
  const saw = start?.sized ? `${size(start.sized)} at density ${start.density}` : 'no size';
  return (
    `Chrome did not give the game an ${size(PHONE)} screen at density ${PHONE_DENSITY} when it started ` +
    `(it saw ${saw}), so it was not checked.`
  );
}

/** Measures until two looks in a row agree, for a game that resizes a moment late. */
async function settled(page) {
  let last;
  let same = 0;
  for (let look = 0; look < 12 && same < 2; look++) {
    await sleep(200);
    const now = await measureGame(page);
    same = JSON.stringify(now) === JSON.stringify(last) ? same + 1 : 0;
    last = now;
  }
  return last;
}

const size = ({ width, height }) => `${Math.round(width)}x${Math.round(height)}`;

/** True when the box touches both edges of one direction and is inside and centred in both. */
function fills({ window: [width, height], box }) {
  const inside = (start, length, room) =>
    length <= room * (1 + TOLERANCE) && Math.abs(start + length / 2 - room / 2) <= room * TOLERANCE;
  return (
    inside(box.left, box.width, width) &&
    inside(box.top, box.height, height) &&
    (box.width >= width * (1 - TOLERANCE) || box.height >= height * (1 - TOLERANCE))
  );
}

export async function fullscreen(state) {
  const { page } = state;
  const resize = async (to) => {
    await page.setViewportSize(to);
    await page.evaluate(({ width, height }) => Object.assign(document.getElementById('game'), { width, height }), to);
  };
  const report = (level, text) => [{ level, id: 'fullscreen', text }];
  const held = await leaveModes(page);
  if (held) return report('skip', held);
  await resize(FULLSCREEN);
  let found;
  try {
    found = await settled(page);
    await state.shot('fullscreen');
  } finally {
    await resize({ width: state.width, height: state.height });
  }
  if (found.problem) return report('skip', `At ${size(FULLSCREEN)} the game was not measured: ${found.problem}.`);
  if (fills(found)) return report('ok', `The game fills the screen at ${size(FULLSCREEN)}.`);
  return report(
    'warn',
    `At fullscreen size (${size(FULLSCREEN)}) the game is ${size(found.box)}, so it does not fill the screen ` +
      'or is cut off. Size it to the window, and again on the resize event.',
  );
}

export async function mobile(state) {
  const report = (level, text) => [{ level, id: 'mobile', text }];
  if (state.left() < PHONE_NEEDS_MS) {
    return report('skip', 'Not run: too little time was left to load the game on a phone. Raise the timeout.');
  }
  // Nothing needs the first load any more, and a second game beside it loads far more slowly.
  state.seen.closing = true;
  await within(state.page.close(), 2000).catch(() => {});
  const context = await state.browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    deviceScaleFactor: PHONE_DENSITY,
    isMobile: true,
    acceptDownloads: false,
  });
  const seen = newRecord(state.site);
  try {
    await context.addInitScript(probeScript);
    const page = await context.newPage();
    // Kept apart, so that what the first load already reported is not counted twice.
    state.more.push(seen);
    seen.onCrash = state.onCrash;
    watch(context, page, seen);
    const screen = `an ${size(PHONE)} phone screen`;
    try {
      // Emulating density, headless Chrome divides a frame from another site by it, though not the page
      // round it. So the frame is asked for that much larger, and the game gets the phone's size.
      const address =
        `${state.site.pageUrl}?w=${PHONE.width * PHONE_DENSITY}&h=${PHONE.height * PHONE_DENSITY}`;
      await page.goto(address, { waitUntil: 'commit', timeout: Math.max(1, state.left()) });
    } catch (error) {
      if (error.name === 'TimeoutError') throw error;
      const why = cut(error.message.split('\n')[0], 100);
      return report('warn', `The game did not load on ${screen} (${why}). Check how it starts on phones.`);
    }
    // The last phase, so the game may have all the time there is.
    const limit = state.deadline - 1500;
    const wrong = await startAsPhone(page, Math.min(8000, state.left()));
    if (wrong) return report('skip', wrong);
    const screenOnly = { x: 0, y: 0, ...PHONE };
    const frameImage = (format, ms) => state.frameImage(format, ms, page, screenOnly);
    const loaded = await boot({ page, seen, frameImage }, limit, state.deadline - 500);
    const unity = await unityLoad(page);
    if (unity.state === 'failed') return report('warn', `On ${screen}: ${loaded.text}`);
    if (loaded.level === 'skip' || unity.state === 'loading') return report('skip', `On ${screen}: ${loaded.text}`);
    await state.shot('mobile', page, screenOnly);
    if (loaded.id === 'blank') {
      return report(
        'warn',
        `On ${screen} nothing is drawn, so phone players see an empty frame. ` +
          'Check the game for errors on touch devices, or do not mark it mobile friendly.',
      );
    }
    const { box, scroll, problem } = await measureGame(page);
    if (problem) return report('skip', `On ${screen} the game was not measured: ${problem}.`);
    const width = Math.max(scroll[0], box.width, box.left + box.width);
    const height = Math.max(scroll[1], box.height, box.top + box.height);
    if (width > PHONE.width * (1 + TOLERANCE) || height > PHONE.height * (1 + TOLERANCE)) {
      return report(
        'warn',
        `On ${screen} the game is ${size({ width, height })}, so part of it is off screen. ` +
          'Scale it down to fit the window.',
      );
    }
    return report('ok', `The game fits ${screen}.`);
  } finally {
    seen.closing = true;
    await within(context.close(), 2000).catch(() => {});
  }
}
