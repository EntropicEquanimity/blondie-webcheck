import { setTimeout as sleep } from 'node:timers/promises';
import { OutOfTime, within } from './browser.js';
import { cut } from './findings.js';
import { clickGame, focusGame } from './frame.js';

/** @typedef {{click: [number, number]} | {key: string} | {wait: number} | {shot: string}} Step */

const MAX_STEPS = 50;
// Windows takes these for devices, whatever the extension.
const DEVICES = /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])$/i;
const MAX_WAIT_MS = 10_000;
// For the game to draw what a click or key did.
const REACT_MS = 200;
// The pictures the run takes by itself.
const OWN_SHOTS = ['start', 'fullscreen', 'mobile'];
// Playwright's names: one printable character or a named key, with modifiers in front.
const KEY =
  /^(?:(?:Shift|Control|Alt|Meta|ControlOrMeta)\+)*(?:[ -~]|Key[A-Z]|Digit\d|Numpad\d|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|(?:Shift|Control|Alt|Meta)(?:Left|Right)?|Space|Enter|Escape|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|CapsLock)$/;

/**
 * @param {unknown} value
 * @param {{width: number, height: number}} [size] the game's, which clicks must be inside
 * @returns {Step[]}
 */
export function parseSteps(value, { width, height } = { width: 960, height: 540 }) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Steps must be an array.');
  if (value.length > MAX_STEPS) throw new Error(`Step ${MAX_STEPS + 1}: at most ${MAX_STEPS} steps are allowed.`);
  const names = new Set(OWN_SHOTS);
  const inside = (number, size) => Number.isFinite(number) && number >= 0 && number < size;
  const checks = {
    click: (at) => {
      const fits = Array.isArray(at) && at.length === 2 && inside(at[0], width) && inside(at[1], height);
      return fits ? undefined : `click must be [x, y] inside the ${width}x${height} game`;
    },
    key: (key) =>
      typeof key === 'string' && KEY.test(key) ? undefined : 'key must be a key name such as "Space" or "a"',
    wait: (ms) =>
      Number.isFinite(ms) && ms >= 0 && ms <= MAX_WAIT_MS ? undefined : `wait must be 0 to ${MAX_WAIT_MS} ms`,
    shot: (name) => {
      if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(name)) {
        return 'a shot name takes up to 40 letters, digits, - and _';
      }
      if (DEVICES.test(name)) return `"${name}" cannot be a file name on Windows`;
      // File names differ by more than case on Windows and macOS.
      if (names.has(name.toLowerCase())) return `the shot name "${name}" is already taken`;
      names.add(name.toLowerCase());
    },
  };
  return value.map((step, index) => {
    const kinds = Object.keys(Object(step));
    const problem =
      kinds.length === 1 && Object.hasOwn(checks, kinds[0])
        ? checks[kinds[0]](step[kinds[0]])
        : 'give exactly one of click, key, wait or shot';
    if (problem) throw new Error(`Step ${index + 1}: ${problem}.`);
    return step;
  });
}

/** Plays the steps, and says how many ran. */
export async function steps(state) {
  const { page } = state;
  let ran = 0;
  const act = async (step) => {
    if (step.shot !== undefined) return state.shot(step.shot);
    if (step.wait !== undefined) return sleep(step.wait, undefined, { signal: state.closed });
    if (step.click) await clickGame(page, ...step.click);
    else {
      await focusGame(page);
      await page.keyboard.press(step.key, { delay: 50 });
    }
    await sleep(REACT_MS);
  };
  const finding = (level, why) => {
    const count = `${ran} of ${state.steps.length} steps`;
    return [{ level, id: 'steps', text: `Ran ${count}${why}` }];
  };
  try {
    for (const step of state.steps) {
      // A little short of the phase's own limit, so that the count is still reported.
      await within(act(step), Math.max(1, state.left() - 100));
      ran++;
    }
  } catch (error) {
    const late = error instanceof OutOfTime || error.name === 'TimeoutError';
    const why = late
      ? ' before the time ran out. Raise the timeout or use fewer steps.'
      : `, then this tool could not go on: ${cut(error.message.split('\n')[0])}`;
    return finding('skip', why);
  }
  return finding('ok', '.');
}
