import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate as settled } from 'node:timers/promises';
import { newRecord, watch } from '../src/watch.js';

// Chrome ends this way for a process whose exit it does not count as a crash. No test can bring that
// about on every system, so the browser is stood in for.
test('a page or frame whose process is gone without a crash event has crashed', async () => {
  for (const of of ['page', 'frame']) {
    const page = Object.assign(new EventEmitter(), { mainFrame: () => page });
    const frame = {};
    const sessions = new Map();
    const context = Object.assign(new EventEmitter(), {
      newCDPSession: async (target) => sessions.set(target, new EventEmitter()).get(target),
    });
    const seen = newRecord({ pageUrl: 'http://localhost/', gameUrl: 'http://127.0.0.1/' });
    let told = 0;
    seen.onCrash = () => told++;
    watch(context, page, seen);
    page.emit('framenavigated', frame);
    await settled();
    const session = sessions.get(of === 'page' ? page : frame);
    session.emit('Inspector.detached', { reason: 'target_closed' });
    assert.equal(seen.crashed, false, of);
    session.emit('Inspector.detached', { reason: 'Render process gone.' });
    assert.equal(seen.crashed, true, of);
    assert.equal(told, 1, of);
    // The processes of a page the tool closes end too.
    seen.crashed = false;
    seen.closing = true;
    session.emit('Inspector.detached', { reason: 'Render process gone.' });
    assert.equal(seen.crashed, false, of);
  }
});
