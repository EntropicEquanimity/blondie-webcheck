import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { watchDumps } from '../src/dumps.js';

/** A browser with these processes, and what Linux says of each, stood in for so that this runs anywhere. */
async function crashes(processInfo, dumping, platform = 'linux') {
  const browser = { newBrowserCDPSession: async () => ({ send: async () => ({ processInfo }) }) };
  const read = async (path) => {
    const id = Number(/^\/proc\/(\d+)\/status$/.exec(path)[1]);
    return `Name:\tchrome\nCoreDumping:\t${dumping.includes(id) ? 1 : 0}\nThreads:\t12\n`;
  };
  let told = 0;
  const stop = watchDumps(browser, () => told++, { platform, read, everyMs: 5 });
  await sleep(100);
  stop();
  return told;
}

const processes = [{ type: 'browser', id: 1 }, { type: 'renderer', id: 2 }, { type: 'GPU', id: 3 }];

test('a renderer that is writing a core dump has crashed, and is told of once', async () => {
  assert.equal(await crashes(processes, [2]), 1);
});

test('running renderers, other processes that dump, and other systems are no crash', async () => {
  assert.equal(await crashes(processes, []), 0);
  assert.equal(await crashes(processes, [1, 3]), 0);
  assert.equal(await crashes(processes, [2], 'win32'), 0);
});
