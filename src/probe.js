/** An init script that watches the game from inside, and the reading of what it saw. */
import { frames, gameFrame } from './frame.js';

/**
 * Runs in each frame before the page's own scripts. It only watches: keys that arrive and whether they
 * were prevented, whether anything listens for them, closed shadow roots, and how a Unity load goes.
 */
export function probeScript() {
  const events = ['keydown', 'keyup', 'keypress'];
  const original = EventTarget.prototype.addEventListener;
  // What the game found when it started: the density, and its first size, which a frame may not have yet.
  // Chrome may still be setting a new frame up while this script runs, so the look is taken when the
  // page's first script is about to.
  const start = {};
  const look = () => {
    start.density ??= devicePixelRatio;
    if (!start.sized && innerWidth && innerHeight) {
      start.sized = { width: innerWidth, height: innerHeight, density: devicePixelRatio };
    }
  };
  const first = new MutationObserver(() => {
    if (!document.querySelector('script')) return;
    first.disconnect();
    look();
  });
  first.observe(document, { childList: true, subtree: true });
  original.call(window, 'resize', look, true);
  original.call(document, 'DOMContentLoaded', look, true);
  original.call(window, 'load', look, true);
  const arrived = Object.create(null);
  let listening = false;
  // The last press of each key. Whether it was prevented is read later, when dispatch is over.
  const pressed = Object.create(null);
  // First to listen, and capturing, so that the game cannot keep a key from it.
  original.call(
    window,
    'keydown',
    (event) => {
      arrived[event.code] = (arrived[event.code] ?? 0) + 1;
      const field = /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(event.composedPath()[0]?.tagName);
      if (event.isTrusted) pressed[event.code] = { down: event, field };
    },
    true,
  );
  original.call(
    window,
    'keypress',
    (event) => {
      if (event.isTrusted && pressed[event.code]) pressed[event.code].press = event;
    },
    true,
  );
  EventTarget.prototype.addEventListener = new Proxy(original, {
    apply(target, self, args) {
      const onPage = self === undefined || self === null || self === window || self instanceof Node;
      if (onPage && events.includes(args[0])) listening = true;
      return Reflect.apply(target, self, args);
    },
  });

  const closed = [];
  Element.prototype.attachShadow = new Proxy(Element.prototype.attachShadow, {
    apply(target, self, args) {
      const root = Reflect.apply(target, self, args);
      if (args[0]?.mode === 'closed') closed.push(root);
      return root;
    },
  });
  /** The largest area of anything in a closed shadow root, which cannot be measured from outside. */
  const hidden = () => {
    const areas = closed.flatMap((root) =>
      [...root.querySelectorAll('*')].map((element) => {
        const { width, height } = element.getBoundingClientRect();
        return width * height;
      }),
    );
    return Math.max(0, ...areas);
  };

  let unity;
  let unityError;
  const wrappers = new WeakSet();
  /** Unity's loader defines createUnityInstance; this stands between it and the page, changing nothing. */
  const watchUnity = () => {
    const real = window.createUnityInstance;
    if (typeof real !== 'function' || wrappers.has(real)) return;
    const done = (instance) => {
      unity = 'done';
      return instance;
    };
    const failed = (error) => {
      unity = 'failed';
      unityError = String(error?.message ?? error);
      throw error;
    };
    const wrapper = function (...args) {
      unity = 'loading';
      let result;
      try {
        result = real.apply(this, args);
      } catch (error) {
        failed(error);
      }
      return typeof result?.then === 'function' ? result.then(done, failed) : done(result);
    };
    wrappers.add(wrapper);
    window.createUnityInstance = wrapper;
  };
  // A script's load is heard here, capturing, before its own onload runs.
  original.call(document, 'load', watchUnity, true);

  const handled = (target) => events.some((type) => typeof target?.[`on${type}`] === 'function');
  Object.defineProperty(window, '__webcheck', {
    value: () => ({
      start,
      arrived,
      presses: Object.fromEntries(
        Object.entries(pressed).map(([code, { down, press, field }]) => [
          code,
          { prevented: down.defaultPrevented || Boolean(press?.defaultPrevented), field },
        ]),
      ),
      hidden: hidden(),
      listening: listening || [window, document, ...document.querySelectorAll('*')].some(handled),
      unity,
      unityError,
    }),
  });
}

/** The probe's report from the game's frame and every frame inside it. */
export async function reports(page) {
  const game = gameFrame(page);
  if (!game) return [];
  const all = await Promise.all(
    frames(game).map((frame) => frame.evaluate(() => window.__webcheck?.()).catch(() => undefined)),
  );
  return all.filter(Boolean);
}

/** @returns {Promise<{state?: 'loading'|'done'|'failed', error?: string}>} */
export async function unityLoad(page) {
  const all = await reports(page);
  const found = ['failed', 'loading', 'done'].find((state) => all.some((report) => report.unity === state));
  return { state: found, error: all.find((report) => report.unityError)?.unityError };
}
