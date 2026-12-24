import { aboutShared, cut, HINTS, stoppedForShared } from './findings.js';

/** @typedef {import('./serve.js').Site} Site */

export const LOG_LINES = 200;

/** What the page did, filled in by watch(). */
export function newRecord(site) {
  return {
    gameOrigin: new URL(site.gameUrl).origin,
    ownHosts: new Set([new URL(site.pageUrl).host, new URL(site.gameUrl).host]),
    open: new Set(),
    busyAt: Date.now(),
    log: [],
    pageErrors: new Map(),
    consoleErrors: new Map(),
    insecure: new Set(),
    external: new Set(),
    hints: new Set(),
    /** The error that shows that the game stopped for want of SharedArrayBuffer. */
    needsShared: undefined,
    crashed: false,
    /** Set before the tool closes the page: its processes end then too, and that is no crash. */
    closing: false,
    /** Called when the page crashes. */
    onCrash: undefined,
  };
}

/** Records the page's requests and messages, and keeps dialogs and pop-ups out of the way. */
export function watch(context, page, seen) {
  const log = (type, text) => {
    if (seen.log.length < LOG_LINES) seen.log.push(cut(`[${type}] ${text}`));
    if (type !== 'error' && type !== 'warning' && type !== 'pageerror' && type !== 'dialog') return;
    for (const hint of HINTS) if (hint.pattern.test(text)) seen.hints.add(hint);
    // A warning is not enough: Chrome warns of this to games that work.
    if ((type !== 'error' && type !== 'pageerror') || !aboutShared(text)) return;
    seen.hints.add(HINTS.find((hint) => hint.id === 'hint-shared-array-buffer'));
    if (stoppedForShared(text, type === 'pageerror')) seen.needsShared ??= text;
  };
  const count = (map, text) => {
    const key = cut(text, 200);
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  const elsewhere = (address) => {
    let url;
    try {
      url = new URL(address);
    } catch {
      return undefined;
    }
    if (!/^(https?|wss?):$/.test(url.protocol) || seen.ownHosts.has(url.host)) return undefined;
    return url;
  };
  const noteHost = (address) => {
    const url = elsewhere(address);
    if (url) (/^(http|ws):$/.test(url.protocol) ? seen.insecure : seen.external).add(url.host);
  };
  // Chrome's own lines for what is already reported by path or by host.
  const alreadyReported = (text, url) => {
    const socket = /^WebSocket connection to '([^']+)' failed/.exec(text);
    if (socket) return Boolean(elsewhere(socket[1]));
    if (!text.startsWith('Failed to load resource')) return false;
    return Boolean(elsewhere(url)) || (url.startsWith(seen.gameOrigin) && /status of (403|500)\b/.test(text));
  };
  const settled = (request) => {
    if (seen.open.delete(request)) seen.busyAt = Date.now();
  };

  const crashed = () => {
    if (seen.crashed) return;
    seen.crashed = true;
    seen.onCrash?.();
  };
  // Also when only the process of the game's frame dies.
  page.on('crash', crashed);
  // Chrome calls it a crash only for some of the ways a process can end. For the others it only detaches,
  // which Playwright passes on to nobody, so that is listened for here.
  const listen = async (target) => {
    try {
      const session = await context.newCDPSession(target);
      session.on('Inspector.detached', ({ reason }) => reason === 'Render process gone.' && !seen.closing && crashed());
    } catch {
      // A frame in its parent's process has no session of its own, and one can be gone already.
    }
  };
  listen(page);
  page.on('framenavigated', (frame) => frame !== page.mainFrame() && listen(frame));
  page.on('request', (request) => {
    noteHost(request.url());
    if (!/^https?:/.test(request.url())) return;
    seen.open.add(request);
    seen.busyAt = Date.now();
  });
  page.on('requestfinished', settled);
  page.on('requestfailed', settled);
  page.on('websocket', (socket) => noteHost(socket.url()));
  page.on('console', (message) => {
    const type = message.type();
    log(type, message.text());
    if (type !== 'error') return;
    if (!alreadyReported(message.text(), message.location().url)) count(seen.consoleErrors, message.text());
  });
  page.on('pageerror', (error) => {
    const text = `${error.name}: ${error.message}`;
    log('pageerror', text);
    count(seen.pageErrors, text);
  });
  page.on('dialog', (dialog) => {
    log('dialog', dialog.message());
    dialog.dismiss().catch(() => {});
  });
  context.on('page', (popup) => popup.close().catch(() => {}));
}

/** Adds what another load of the same game showed, counting nothing it shares with the first twice. */
export function addNew(seen, other) {
  for (const name of ['pageErrors', 'consoleErrors']) {
    for (const [text, times] of other[name]) if (!seen[name].has(text)) seen[name].set(text, times);
  }
  for (const name of ['insecure', 'external', 'hints']) {
    for (const item of other[name]) seen[name].add(item);
  }
}
