import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSite } from '../src/run.js';
import { parseSteps } from '../src/steps.js';
import { assertGreen, finding, playFiles, size } from './support/play.js';

/** A canvas over the whole window with two squares on it. */
const canvas = `
  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = 960; canvas.height = 540;
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%';
  const pen = canvas.getContext('2d');
  pen.fillStyle = 'red'; pen.fillRect(0, 0, 400, 300);
  pen.fillStyle = 'blue'; pen.fillRect(400, 200, 300, 300);`;

const play = (script, options) =>
  playFiles(
    { 'index.html': `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden"><script>${script}</script>` },
    options,
  );

const LATER = ['focus', 'keys', 'wheel', 'fullscreen', 'mobile'];
const allSkipped = (result, why) => {
  for (const id of LATER) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, why, id);
  }
};

test('steps are checked before anything runs', async () => {
  assert.deepEqual(parseSteps(undefined), []);
  const long = 'x'.repeat(40);
  const good = [{ click: [0, 539] }, { key: 'Space' }, { key: 'Shift+a' }, { wait: 10_000 }, { shot: 'menu_1-b' }];
  assert.deepEqual(parseSteps([...good, { shot: long }, { shot: 'console' }], size).length, 7);
  for (const bad of [
    { click: [5000, 1] },
    { click: [1] },
    { jump: 1 },
    { key: 'Spacebar' },
    { wait: 10_001 },
    { shot: '../x' },
    { shot: 'start' },
    { shot: 'Mobile' },
    { shot: `${long}x` },
    { shot: 'con' },
    { shot: 'NUL' },
    { shot: 'prn' },
    { shot: 'Aux' },
    { shot: 'com1' },
    { shot: 'LPT9' },
    { key: 'a', wait: 1 },
    null,
  ]) {
    assert.throws(() => parseSteps([bad], size), /step 1\b/i, JSON.stringify(bad));
  }
  assert.throws(() => parseSteps([{ shot: 'a' }, { shot: 'A' }], size), /step 2\b/i);
  assert.throws(() => parseSteps(Array(51).fill({ wait: 1 }), size), /50/);
  assert.throws(() => parseSteps({}, size), /array/);
  await assert.rejects(runSite({}, { steps: [{ jump: 1 }], outDir: 'unused' }), /step 1\b/i);
});

test('steps click and press their way past a menu', async () => {
  const result = await play(
    `${canvas}
    let clicked = false;
    canvas.addEventListener('click', (e) => (clicked ||= Math.hypot(e.offsetX - 100, e.offsetY - 100) < 10));
    addEventListener('keydown', (e) => {
      if (clicked && e.key === 'g') { pen.fillStyle = 'lime'; pen.fillRect(0, 0, 960, 540); }
    });`,
    { steps: [{ click: [100, 100] }, { key: 'g' }, { wait: 100 }, { shot: 'playing' }] },
  );
  assert.equal(finding(result, 'steps').level, 'ok');
  assert.match(finding(result, 'steps').text, /4/);
  await assertGreen(result, 'playing');
});

test('steps that outlast the time say how many ran', async () => {
  const result = await play(canvas, { steps: [{ wait: 10_000 }, { wait: 1 }], timeoutMs: 8000 });
  assert.equal(finding(result, 'steps').level, 'skip');
  assert.match(finding(result, 'steps').text, /Ran 0 of 2/);
});

test('a game that drew nothing is not played', async () => {
  const result = await play("document.body.style.background = 'black'", { mobile: true, timeoutMs: 12_000 });
  allSkipped(result, /nothing was drawn/);
});

test('a game that never loaded is not played', async () => {
  const result = await play('while (true) {}', { mobile: true, timeoutMs: 10_000 });
  assert.equal(finding(result, 'boot').level, 'skip');
  allSkipped(result, /Not run.*stopped responding/);
});

test('a Chrome that did not start in time leaves every check listed as skipped', async () => {
  const result = await play(canvas, { mobile: true, timeoutMs: 1, steps: [{ wait: 1 }] });
  assert.deepEqual(
    result.findings.map((f) => `${f.level}:${f.id}`),
    ['boot', 'steps', ...LATER].map((id) => `skip:${id}`),
  );
});

test('too little time for the phone is a skip', async () => {
  const result = await play(canvas, { mobile: true, timeoutMs: 14_000 });
  assert.equal(finding(result, 'mobile').level, 'skip');
  assert.match(finding(result, 'mobile').text, /too little time/);
});
