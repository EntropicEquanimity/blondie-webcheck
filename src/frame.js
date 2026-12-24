/** The outer page's handling of the game frame. */
import { setTimeout as sleep } from 'node:timers/promises';

/** Clicks at a point of the game, in its own pixels; in the middle when none is given. */
export async function clickGame(page, x, y) {
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  const box = await page.locator('#game').boundingBox();
  await page.mouse.click(box.x + (x ?? box.width / 2), box.y + (y ?? box.height / 2), { delay: 50 });
}

/** Gives the game keyboard focus, unless it has it: what it has focused inside is then left alone. */
export function focusGame(page) {
  return page.evaluate(() => {
    const game = document.getElementById('game');
    if (document.activeElement !== game) game.focus();
  });
}

/** The game's frame; undefined on a page without one. */
export const gameFrame = (page) => page.mainFrame().childFrames()[0];

/** A frame and every frame inside it. */
export const frames = (frame) => [frame, ...frame.childFrames().flatMap(frames)];

/**
 * Leaves the fullscreen or pointer lock that a click may have put the game in.
 * @returns {Promise<string|undefined>} why nothing can be checked, when it stays in one
 */
export async function leaveModes(page) {
  const all = frames(page.mainFrame());
  const each = (fn) => Promise.all(all.map((frame) => frame.evaluate(fn).catch(() => null)));
  const held = async () =>
    (
      await each(() => (document.pointerLockElement ? 'pointer lock' : document.fullscreenElement ? 'fullscreen' : null))
    ).find(Boolean);
  if (!(await held())) return;
  await each(async () => {
    if (document.pointerLockElement) document.exitPointerLock();
    if (document.fullscreenElement) await document.exitFullscreen();
  });
  let mode;
  for (let look = 0; look < 10 && (mode = await held()); look++) await sleep(50);
  return mode && `Not run: the game took ${mode} on a click and did not leave it when asked.`;
}
