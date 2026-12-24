import { readFile } from 'node:fs/promises';

/**
 * On Linux a renderer that crashed is kept alive while the system writes its core dump, which for Chrome
 * can take minutes. Until it has ended Chrome says nothing, and calls into the page hang. Running out of
 * memory crashes this way. So the renderers of this browser are asked about until one is dumping.
 * @param {import('playwright-core').Browser} browser
 * @param {() => void} onCrash called once
 * @returns {() => void} stops the watching
 */
export function watchDumps(browser, onCrash, { platform = process.platform, read = readFile, everyMs = 500 } = {}) {
  if (platform !== 'linux') return () => {};
  let timer;
  let stopped = false;
  let session;
  const dumping = async ({ type, id }) =>
    type === 'renderer' && /^CoreDumping:\s*1/m.test(await read(`/proc/${id}/status`, 'utf8').catch(() => ''));
  const look = async () => {
    try {
      session ??= await browser.newBrowserCDPSession();
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      if ((await Promise.all(processInfo.map(dumping))).includes(true)) {
        if (!stopped) onCrash();
        return;
      }
    } catch {
      // The browser is closing, or gave no answer this time.
    }
    if (!stopped) timer = setTimeout(look, everyMs);
  };
  look();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
